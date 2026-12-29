// Claude 인증 실패 → 로그인 복구 → 새 세션 재실행 E2E. Claude는 scripts/fake-claude.js (유료 호출 없음), 원격은 로컬 bare 저장소.
// FAKE_CLAUDE_AUTH_FILE로 로그인 상태를 바꾼다 (logged-out / expired / 없음=로그인됨).
// 사용: npm run e2e:retry
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDoctor } from '../src/core/doctor.js';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';
import { CLAUDE_LOGIN_REQUIRED, type RunEventMessage, type RunOutcome, type VerifyEventMessage } from '../src/shared/types.js';

const projectRoot = path.resolve(__dirname, '../../..');
// 자동 테스트: 실제(유료) Claude를 쓰지 않는다. fake 설정이 빠지면 실제 Claude로 넘어가지 않고 실패한다.
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = path.join(projectRoot, 'scripts', 'fake-claude.js');
const WP = 'WP-T3ST';
const CT = 'CT-001';
const results: { name: string; ok: boolean; detail?: string }[] = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-retry-'));
const authFile = path.join(tmp, 'auth.txt');
const promptLog = path.join(tmp, 'prompts.ndjson');
process.env.FAKE_CLAUDE_AUTH_FILE = authFile;
process.env.FAKE_CLAUDE_PROMPT_LOG = promptLog;

function check(name: string, ok: boolean, detail?: string) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
async function expectError(name: string, fn: () => Promise<unknown>, pattern: RegExp) {
  try {
    await fn();
    check(name, false, '오류가 나지 않았어요');
  } catch (e) {
    const m = (e as Error).message;
    check(name, pattern.test(m), m.split('\n')[0].slice(0, 170));
  }
}
const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const setAuth = (mode: 'logged-out' | 'expired' | 'ok') => (mode === 'ok' ? fs.rmSync(authFile, { force: true }) : fs.writeFileSync(authFile, mode));
const waitRun = (svc: WorkflowService) =>
  new Promise<RunOutcome>((resolve) => {
    const on = (m: RunEventMessage) => {
      if (m.event.type === 'done') {
        svc.off('run-event', on);
        resolve(m.event.outcome);
      }
    };
    svc.on('run-event', on);
  });
const waitVerify = (svc: WorkflowService) =>
  new Promise<void>((resolve) => {
    const on = (m: VerifyEventMessage) => {
      if (m.event.type === 'done') {
        svc.off('verify-event', on);
        resolve();
      }
    };
    svc.on('verify-event', on);
  });
const LOGIN = new RegExp(CLAUDE_LOGIN_REQUIRED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const prompts = () =>
  fs.existsSync(promptLog) ? fs.readFileSync(promptLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; prompt: string }) : [];

async function main() {
  const repo = path.join(projectRoot, '.sandbox', 'retry-repo');
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  const storeDir = path.join(tmp, 'store');
  const svc = new WorkflowService(new LocalStore(storeDir));
  await svc.openRepo(repo);
  await svc.startPackage(WP);
  await svc.push(WP);
  const task = async () => (await svc.snapshot()).packages[0].tasks.find((t) => t.id === CT)!;

  // ── 1. 미로그인: 실행 전에 막고 세션 기록을 만들지 않는다 ──
  setAuth('logged-out');
  const doc = await runDoctor(repo);
  const login = doc.find((c) => c.name === 'Claude 로그인');
  check('환경 점검: 미로그인 → Claude 로그인 실패 + 로그인 동작 안내', login?.status === 'fail' && login.action?.action.kind === 'login', login?.detail);
  await expectError('미로그인 → CT 실행 차단 (서비스)', () => svc.start(WP, CT), LOGIN);
  check('미로그인 차단 시 SessionRecord 없음', !svc.store.getSession(repo, WP, CT));
  let t = await task();
  check('미로그인 차단 후에도 CT는 다음 작업(Claude 실행 가능) 상태', t.state === 'next' && !t.session, t.state);
  check('미로그인 차단 시 Claude 실행(프롬프트 전달) 없음', prompts().length === 0);

  // ── 2. 이미 실패 기록이 남은 경우 (예: auth status는 통과했지만 실행 중 인증 오류) ──
  setAuth('expired');
  let run = waitRun(svc);
  await svc.start(WP, CT);
  const failed = await run;
  const firstRec = svc.store.getSession(repo, WP, CT)!;
  t = await task();
  check('인증 오류로 실행 실패 → review + 실패 기록', failed === 'error' && t.state === 'review' && t.session?.lastOutcome === 'error' && t.session.runs === 1, `${failed} ${t.state}`);
  check('실패 기록 + 깨끗한 작업 트리 → [새 세션으로 다시 실행] 가능', !!t.session?.retry && t.session.retry.blockers.length === 0, JSON.stringify(t.session?.retry));
  const firstLog = svc.store.logFile(WP, CT, firstRec.sessionId);
  check('실패 세션 로그 파일 생성', fs.existsSync(firstLog));
  await expectError('기록이 있으면 [Claude 실행](start)으로 덮어쓰지 않음', () => svc.start(WP, CT), /이전 실행 기록이 있어요/);

  // ── 3. 미로그인 상태에서 재실행·수정 요청 차단 (기록 변화 없음) ──
  setAuth('logged-out');
  await expectError('미로그인 → 새 세션 재실행 차단', () => svc.restart(WP, CT, firstRec.sessionId), LOGIN);
  await expectError('미로그인 → 수정 요청 차단', () => svc.revise(WP, CT, { text: '다시', attachFailureLog: false, allowPaths: ['docs/README.md'] }), LOGIN);
  const afterBlocked = svc.store.getSession(repo, WP, CT)!;
  check(
    '미로그인 차단 시 세션·허용 경로·보관 기록 그대로',
    afterBlocked.sessionId === firstRec.sessionId && (afterBlocked.extraAllow ?? []).length === 0 && svc.store.archivedSessions(repo, WP, CT).length === 0,
  );

  // ── 4. 로그인 복구 후에도 조건이 맞지 않으면 재실행 차단 (UI와 같은 조건을 서비스에서 검사) ──
  setAuth('ok');
  await expectError('화면에서 본 세션과 다르면 거부', () => svc.restart(WP, CT, 'not-the-session'), /실행 기록이 바뀌었어요/);
  fs.writeFileSync(path.join(repo, 'scratch.txt'), 'x');
  t = await task();
  check('작업 트리가 깨끗하지 않으면 재실행 불가 표시', !!t.session?.retry?.blockers.some((b) => /작업 트리/.test(b)), t.session?.retry?.blockers[0]);
  await expectError('작업 트리가 깨끗하지 않으면 재실행 차단 (서비스)', () => svc.restart(WP, CT, firstRec.sessionId), /커밋하지 않은 변경|작업 트리/);
  fs.rmSync(path.join(repo, 'scratch.txt'));
  g(repo, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
  t = await task();
  check('HEAD가 바뀌면 재실행 불가 표시', !!t.session?.retry?.blockers.some((b) => /HEAD/.test(b)), t.session?.retry?.blockers[0]);
  await expectError('HEAD가 바뀌면 재실행 차단 (서비스)', () => svc.restart(WP, CT, firstRec.sessionId), /HEAD가 바뀌었어요/);
  g(repo, 'reset', '-q', '--soft', 'HEAD~1');
  check('테스트 정리: HEAD 원래대로', g(repo, 'rev-parse', 'HEAD') === firstRec.startHead);
  g(repo, 'switch', '-q', '-c', 'tmp/other');
  await expectError('브랜치가 다르면 재실행 차단 (서비스)', () => svc.restart(WP, CT, firstRec.sessionId), /브랜치/);
  g(repo, 'switch', '-q', firstRec.branch);
  check('차단된 시도 후에도 보관 기록 없음', svc.store.archivedSessions(repo, WP, CT).length === 0 && svc.store.getSession(repo, WP, CT)?.sessionId === firstRec.sessionId);

  // ── 5. 로그인 복구 → 새 세션으로 다시 실행 ──
  fs.writeFileSync(promptLog, '');
  run = waitRun(svc);
  const vw = waitVerify(svc);
  await svc.restart(WP, CT, firstRec.sessionId);
  const ok = await run;
  await vw;
  const newRec = svc.store.getSession(repo, WP, CT)!;
  const archived = svc.store.archivedSessions(repo, WP, CT);
  t = await task();
  check('새 세션 재실행 성공 → review, 재실행 버튼 없음', ok === 'success' && t.state === 'review' && t.session?.lastOutcome === 'success' && !t.session.retry, `${ok} ${t.state}`);
  check('새 세션 id로 실행 (이전 세션과 다름, 같은 브랜치·HEAD)', newRec.sessionId !== firstRec.sessionId && newRec.branch === firstRec.branch && newRec.startHead === firstRec.startHead && newRec.runs === 1);
  const p = prompts();
  check('재실행은 resume이 아니라 새 세션 + 처음 작업 프롬프트', p.length === 1 && p[0].args.includes('--session-id') && !p[0].args.includes('--resume') && p[0].prompt.includes(`# 작업 ${CT}`));
  check(
    '이전 세션은 archivedSessions에 보관 (실패 결과·실행 횟수 유지)',
    archived.length === 1 && archived[0].sessionId === firstRec.sessionId && archived[0].lastOutcome === 'error' && archived[0].runs === 1 && /retry/.test(archived[0].reason),
    JSON.stringify(archived[0]),
  );
  check('화면 정보: 보관된 이전 세션 수 1', t.session?.archived === 1);
  check('이전 세션 로그 파일은 지우지 않음', fs.existsSync(firstLog) && /Invalid API key/.test(fs.readFileSync(firstLog, 'utf8')));
  check('새 세션 로그 파일 별도 생성', fs.existsSync(svc.store.logFile(WP, CT, newRec.sessionId)));
  check('새 세션 실행 결과가 작업 트리에 반영', fs.existsSync(path.join(repo, 'src', 'strings.ts')));
  await expectError('마지막 실행이 성공이면 새 세션 재실행 거부', () => svc.restart(WP, CT, newRec.sessionId), /성공했어요/);

  // ── 6. CT가 완료(Commit)되면 실패 기록이 남아 있어도 재실행 거부 ──
  const msg = path.join(tmp, 'msg.txt');
  fs.writeFileSync(msg, `${CT}: 뺄셈 함수와 문자열 유틸 추가\n\nWorkflow-Package: ${WP}\nWorkflow-Task: ${CT}\n`);
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-F', msg);
  svc.store.setSession(repo, WP, CT, { ...newRec, startHead: g(repo, 'rev-parse', 'HEAD'), lastOutcome: 'error' });
  t = await task();
  check('완료 CT는 재실행 표시 없음', t.state === 'done' && !t.session?.retry, t.state);
  await expectError('완료 CT는 새 세션 재실행 차단 (서비스)', () => svc.restart(WP, CT, newRec.sessionId), /이미 Commit됐어요/);

  const failedCount = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failedCount}/${results.length} 통과`);
  process.exit(failedCount ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
