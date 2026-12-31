// 한도 초기화 후 자동 재개 E2E. Claude는 scripts/fake-claude.js (유료 호출 없음), 원격은 로컬 bare 저장소.
// FAKE_CLAUDE_LIMIT_FILE로 공식 SDKRateLimitEvent 형식의 한도 거절을 흉내 낸다. 앱 재실행은 같은 저장 폴더로 서비스를 새로 만들어 재현한다.
// 사용: npm run e2e:resume
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetTimeMs } from '../src/core/claude.js';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';
import type { RunEventMessage, VerifyEventMessage } from '../src/shared/types.js';
import { check, expectError, part, runParts, sleep, until } from './e2e-parts.js';

const projectRoot = path.resolve(__dirname, '../../..');
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = path.join(projectRoot, 'scripts', 'fake-claude.js');
process.env.WF_RESUME_MARGIN_MS = '0';
process.env.WF_RESUME_RETRY_MS = '300';
const WP = 'WP-T3ST';
const CT = 'CT-001';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-resume-'));
const f = (n: string) => path.join(tmp, n);
const limitFile = (process.env.FAKE_CLAUDE_LIMIT_FILE = f('limit.json'));
const brokenFile = (process.env.FAKE_CLAUDE_BROKEN_FILE = f('broken'));
const authFile = (process.env.FAKE_CLAUDE_AUTH_FILE = f('auth.txt'));
const holdFile = (process.env.FAKE_CLAUDE_HOLD_FILE = f('hold'));
const promptLog = (process.env.FAKE_CLAUDE_PROMPT_LOG = f('prompts.ndjson'));

const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const prompts = () =>
  fs.existsSync(promptLog) ? fs.readFileSync(promptLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; prompt: string }) : [];
const setLimit = (o: unknown) => fs.writeFileSync(limitFile, JSON.stringify(o));
const inSec = (sec: number) => Math.floor(Date.now() / 1000) + sec;
const rejected = (sec: number, more = {}) => ({ resetIn: sec, info: { status: 'rejected', rateLimitType: 'five_hour', ...more }, error: 'rate_limit', status: 429 });

let seq = 0;
let lastSvc: WorkflowService | undefined;
interface Ctx {
  repo: string;
  storeDir: string;
  svc: WorkflowService;
  runs: RunEventMessage[];
  verifies: VerifyEventMessage[];
  rec: () => ReturnType<LocalStore['getSession']>;
  done: () => number;
}
function attach(repo: string, storeDir: string): Ctx {
  const svc = new WorkflowService(new LocalStore(storeDir));
  lastSvc = svc;
  const c: Ctx = { repo, storeDir, svc, runs: [], verifies: [], rec: () => svc.store.getSession(repo, WP, CT), done: () => c.runs.filter((m) => m.event.type === 'done').length };
  svc.on('run-event', (m) => c.runs.push(m));
  svc.on('verify-event', (m) => c.verifies.push(m));
  return c;
}
async function fresh(): Promise<Ctx> {
  // 앞 시나리오의 자동 검증이 끝나기 전에 저장소를 다시 만들지 않는다.
  const prev = lastSvc as unknown as { busy(): string | null } | undefined;
  if (prev) await until(() => !prev.busy(), 30_000);
  for (const x of [limitFile, brokenFile, authFile, holdFile, promptLog]) fs.rmSync(x, { force: true });
  const repo = path.join(projectRoot, '.sandbox', `resume-repo-${part}`);
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  const c = attach(repo, f(`store-${++seq}`));
  await c.svc.openRepo(repo);
  await c.svc.startPackage(WP);
  await c.svc.push(WP);
  return c;
}
/** 앱을 끄고 다시 켠 것처럼 같은 저장 폴더로 새 서비스를 만든다. */
function relaunch(c: Ctx): Ctx {
  c.svc.dispose();
  return attach(c.repo, c.storeDir);
}
async function runLimited(c: Ctx, limit: unknown, opts = { autoResume: true }) {
  setLimit(limit);
  const n = c.done();
  await c.svc.start(WP, CT, opts);
  await until(() => c.done() > n);
  await until(() => !!c.rec()?.wait || !!c.rec()?.resumeNote, opts.autoResume ? 5000 : 300);
}
const task = async (c: Ctx) => (await c.svc.snapshot()).packages[0].tasks.find((t) => t.id === CT)!;
const math = (c: Ctx) => fs.readFileSync(path.join(c.repo, 'src', 'math.ts'), 'utf8');
const verified = (c: Ctx) => until(() => c.verifies.some((m) => m.event.type === 'done'));

const parts: Record<string, () => Promise<void>> = {};
let c: Ctx;
let n = 0;
let t: Awaited<ReturnType<typeof task>>;
let ch: Awaited<ReturnType<WorkflowService['changes']>>;
let p: ReturnType<typeof prompts>;

parts.flow = async () => {
  check('resetsAt: 초·밀리초 모두 ms로, 잘못된 값은 없음', resetTimeMs(1792636200) === 1792636200000 && resetTimeMs(1792636200000) === 1792636200000 && [0, -1, NaN, '1', null, undefined].every((v) => resetTimeMs(v) === undefined));

  // ── 1. 부분 수정 + 한도 → 앱 재실행 → 같은 세션으로 한 번만 → 검증 결과 ──
  c = await fresh();
  await runLimited(c, rejected(4));
  const w = c.rec()!.wait!;
  t = await task(c);
  check('한도 거절 → 예약 저장 (저장소·WP·CT·세션·브랜치·HEAD·지문·계약)', !!w && w.wp === WP && w.ct === CT && w.sessionId === c.rec()!.sessionId && w.branch === g(c.repo, 'branch', '--show-current') && w.head === g(c.repo, 'rev-parse', 'HEAD') && !!w.fingerprint && !!w.contract && !!w.repo);
  check('화면 정보: review 상태 + 재개 예정 시각', t.state === 'review' && t.session?.resume?.id === w.id && t.session.resume.resumeAt >= t.session.resume.resetsAt, JSON.stringify(t.session?.resume));
  check('부분 수정이 남아 있고 아직 다시 실행하지 않음', math(c).includes('부분 수정') && prompts().length === 1);
  c.svc.dispose();
  await until(() => Date.now() > w.resumeAt + 200);
  await sleep(300);
  check('앱이 닫혀 있는 동안에는 실행하지 않음', prompts().length === 1);
  c = relaunch(c);
  await c.svc.openRepo(c.repo);
  // 타이머·예약 복구·절전 복귀가 겹쳐도 한 번만 실행한다.
  await Promise.all([c.svc.checkResume(), c.svc.checkResume(), c.svc.openRepo(c.repo).catch(() => {}), c.svc.checkResume()]);
  check('앱 재실행 후 자동으로 이어 실행', await until(() => c.done() === 1));
  check('검증 자동 실행', await verified(c));
  p = prompts();
  check('Claude는 총 두 번: 최초 1 + 재개 1', p.length === 2, String(p.length));
  check('같은 세션 ID로 --resume', p[1]?.args[p[1].args.indexOf('--resume') + 1] === w.sessionId && !p[1].args.includes('--session-id') && p[1].prompt.includes('작업 재개: CT-001'));
  t = await task(c);
  ch = await c.svc.changes(WP, CT);
  check('마지막 상태는 검토 대기 + 검증 통과, Commit 없음', t.state === 'review' && t.session?.lastOutcome === 'success' && !t.session.resume && !t.session.resumeNote && ch.verify.passed && ch.verify.fresh && g(c.repo, 'rev-parse', 'HEAD') === w.head);
  check('사람이 확인할 항목은 자동으로 처리하지 않음', ch.verify.items.some((i) => i.kind === 'manual'));
  const turns = (await c.svc.conversation(WP, CT)).flatMap((s) => s.turns);
  check('작업 대화에 같은 세션의 자동 재개로 남음', turns.length === 2 && turns[1].request?.auto === true, JSON.stringify(turns.map((x) => x.request)));
  await c.svc.checkResume();
  await sleep(300);
  check('끝난 예약은 다시 실행하지 않음', prompts().length === 2);

};

parts.again = async () => {
  // ── 2. 재개 뒤 빌드 실패 + 다시 한도 ──
  c = await fresh();
  fs.writeFileSync(brokenFile, '');
  await runLimited(c, rejected(2));
  setLimit(rejected(3));
  const first = c.rec()!.wait!.id;
  check('재개 중 다시 한도 → 새 예약', await until(() => !!c.rec()?.wait && c.rec()!.wait!.id !== first));
  check('두 번째 예약도 실행', await until(() => c.done() === 3));
  await verified(c);
  ch = await c.svc.changes(WP, CT);
  check('빌드 실패: 실패 결과와 로그 표시, 통과 아님', !ch.verify.passed && ch.verify.fresh && ch.verify.results?.[0].outcome === 'failed' && /sub\(5, 3\)/.test(ch.verify.results[0].tail) && fs.existsSync(ch.verify.logFile!));
  fs.rmSync(brokenFile);
  await c.svc.revise(WP, CT, { text: '', attachFailureLog: true, allowPaths: [] });
  await until(() => c.done() === 4);
  await until(() => c.verifies.filter((m) => m.event.type === 'done').length === 2);
  check('실패 로그 첨부 추가 작업 → 통과 (기존 흐름)', (await c.svc.changes(WP, CT)).verify.passed);

};

parts.verify = async () => {
  // ── 3. 검증 시작 실패 ──
  c = await fresh();
  // 검증 로그 폴더를 만들 수 없는 상황 (같은 이름의 파일이 있음)
  const realLog = c.svc.store.verifyLogFile.bind(c.svc.store);
  c.svc.store.verifyLogFile = () => {
    fs.writeFileSync(f('blocked'), '');
    return path.join(f('blocked'), 'verify.log');
  };
  await c.svc.start(WP, CT);
  await until(() => !!c.rec()?.verifyNote);
  ch = await c.svc.changes(WP, CT);
  check('검증 시작 실패 이유를 검토 화면에 표시', /검증을 시작하지 못했어요/.test(ch.verify.note ?? '') && !ch.verify.passed, ch.verify.note);
  c.svc.store.verifyLogFile = realLog;
  await c.svc.verify(WP, CT);
  await verified(c);
  ch = await c.svc.changes(WP, CT);
  check('다시 검증하면 이유가 사라지고 통과', !ch.verify.note && ch.verify.passed);

  // ── 4. 검증 도중 코드 변경 ──
  const runVerify = c.svc.verify(WP, CT);
  c.verifies.length = 0;
  await runVerify;
  fs.appendFileSync(path.join(c.repo, 'src', 'math.ts'), '// 검증 중 변경\n');
  await verified(c);
  ch = await c.svc.changes(WP, CT);
  check('검증 도중 바뀌면 통과로 인정하지 않음', !ch.verify.passed && !ch.verify.fresh && /파일이 바뀌어/.test(ch.verify.note ?? ''), ch.verify.note);
  c.svc.dispose();

};

parts.reasons = async () => {
  // ── 5. 예약하지 않는 이유 ──
  const reasons: [string, unknown, RegExp][] = [
    ['초기화 시각 누락', { ...rejected(9), resetIn: undefined }, /초기화 시각을 받지 못했어요/],
    ['지난 초기화 시각', { ...rejected(-7200) }, /초기화 시각이 올바르지 않아요/],
    ['크레딧 필요', rejected(9, { errorCode: 'credits_required' }), /크레딧이 필요해요/],
    ['로그인 오류', { ...rejected(9), error: 'authentication_failed', status: 401 }, /로그인 문제/],
    ['일반 오류 (allowed_warning)', { info: { status: 'allowed_warning', resetsAt: inSec(9) }, error: 'server_error', status: 500 }, /한도가 아닌 오류/],
    ['일반 오류 (allowed)', { info: { status: 'allowed', resetsAt: inSec(9) }, status: 500 }, /한도가 아닌 오류/],
    ['거절과 무관한 오류', { ...rejected(9), error: 'invalid_request', status: 400 }, /한도가 아닌 오류/],
  ];
  c = await fresh();
  for (const [i, [name, limit, re]] of reasons.entries()) {
    setLimit(limit);
    const n = c.done();
    if (i === 0) await c.svc.start(WP, CT, { autoResume: true });
    else {
      g(c.repo, 'checkout', '-q', '--', 'src/math.ts');
      await c.svc.restart(WP, CT, c.rec()!.sessionId, { autoResume: true });
    }
    await until(() => c.done() > n);
    await until(() => !!c.rec()?.resumeNote, 3000);
    check(`${name} → 예약 없음 + 이유`, !c.rec()?.wait && re.test(c.rec()?.resumeNote ?? '') && math(c).includes('부분 수정'), c.rec()?.resumeNote);
  }
  // 거절 이벤트가 왔어도 작업이 이어져 성공하면 한도 중단이 아니다.
  g(c.repo, 'checkout', '-q', '--', 'src/math.ts');
  setLimit({ info: { status: 'rejected', resetsAt: inSec(9) }, ok: true });
  n = c.done();
  await c.svc.restart(WP, CT, c.rec()!.sessionId, { autoResume: true });
  await until(() => c.done() > n);
  await verified(c);
  check('거절 이벤트 뒤 성공하면 예약하지 않음', c.rec()?.lastOutcome === 'success' && !c.rec()?.wait && !c.rec()?.resumeNote);

};

parts.stops = async () => {
  // 타임아웃
  c = await fresh();
  const yaml = path.join(c.repo, '.workflow', 'project.yaml');
  fs.writeFileSync(yaml, fs.readFileSync(yaml, 'utf8').replace('timeout_minutes: 10', 'timeout_minutes: 0.03'));
  await c.svc.commitPlan(WP);
  await c.svc.push(WP);
  await runLimited(c, { ...rejected(9), hang: true });
  check('타임아웃 → 예약 없음 + 이유', c.rec()?.lastOutcome === 'timeout' && !c.rec()?.wait && /제한 시간/.test(c.rec()?.resumeNote ?? ''), c.rec()?.resumeNote);
  // 사용자가 중단하면 예약하지 않는다.
  c = await fresh();
  setLimit({ ...rejected(9), hang: true });
  await c.svc.start(WP, CT, { autoResume: true });
  await until(() => prompts().length === 1);
  await sleep(200);
  c.svc.cancel();
  await until(() => c.done() === 1);
  await sleep(200);
  check('직접 중단 → 예약·이유 없음', c.rec()?.lastOutcome === 'cancelled' && !c.rec()?.wait && !c.rec()?.resumeNote);

  // ── 6. 취소 ──
  c = await fresh();
  await runLimited(c, rejected(3));
  await expectError('화면에서 본 예약과 다르면 취소 거부', () => c.svc.cancelResume(WP, CT, 'x'), /예약이 없어요/);
  const at = c.rec()!.wait!.resumeAt;
  c.svc.cancelResume(WP, CT, c.rec()!.wait!.id);
  await until(() => Date.now() > at + 1500);
  check('예약 취소 → 실행 없음, 수정·세션·이유 유지', prompts().length === 1 && math(c).includes('부분 수정') && !!c.rec() && /취소했어요/.test(c.rec()!.resumeNote ?? ''));

};

const changed = (group: number) => async () => {
  // ── 7. 대기 중 상태가 바뀌면 이어가지 않는다 ──
  const changes: [string, (x: Ctx) => void, RegExp][] = [
    ['작업 트리 변경', (x) => fs.appendFileSync(path.join(x.repo, 'src', 'math.ts'), '// 사용자 수정\n'), /작업 트리의 파일이 바뀌었어요/],
    ['HEAD 변경', (x) => g(x.repo, 'commit', '-q', '--allow-empty', '-m', 'other'), /HEAD가 바뀌었어요/],
    ['브랜치 변경', (x) => g(x.repo, 'switch', '-q', '-c', 'tmp/other'), /브랜치/],
    ['CT 계약 변경', (x) => fs.appendFileSync(path.join(x.repo, '.workflow/changes/WP-T3ST/tasks/CT-001.yaml'), '# x\n'), /작업 트리의 파일이 바뀌었어요/],
    [
      '실행 설정 변경',
      (x) => fs.writeFileSync(path.join(x.repo, '.workflow/project.yaml'), fs.readFileSync(path.join(x.repo, '.workflow/project.yaml'), 'utf8').replace('max_turns: 30', 'max_turns: 5')),
      /CT 정의나 실행 설정이 바뀌었어요/,
    ],
    ['진행 중인 Git 작업', (x) => fs.writeFileSync(path.join(x.repo, '.git', 'MERGE_HEAD'), `${g(x.repo, 'rev-parse', 'HEAD')}\n`), /merge/i],
    ['로그아웃', () => fs.writeFileSync(authFile, 'logged-out'), /로그인/],
  ];
  for (const [name, change, re] of changes.filter((_, i) => i % 4 === group)) {
    c = await fresh();
    await runLimited(c, rejected(2));
    const had = !!c.rec()?.wait;
    c.svc.dispose();
    change(c);
    const before = math(c);
    c = relaunch(c);
    await c.svc.openRepo(c.repo);
    await until(() => !!c.rec()?.resumeNote);
    check(`대기 중 ${name} → 실행 안 함 + 이유 + 수정 보존`, had && prompts().length === 1 && !c.rec()?.wait && re.test(c.rec()?.resumeNote ?? '') && math(c) === before, c.rec()?.resumeNote);
    c.svc.dispose();
  }

};

for (const i of [0, 1, 2, 3]) parts[`changed${i}`] = changed(i);

parts.session = async () => {
  // ── 8. 세션 복구 실패 ──
  c = await fresh();
  await runLimited(c, rejected(2));
  setLimit({ text: `No conversation found with session ID: ${c.rec()!.sessionId}`, noFiles: true });
  await until(() => c.done() === 2);
  await until(() => !!c.rec()?.resumeNote);
  check('세션 복구 실패 → 이유 + 부분 수정·로그 보존', /세션을 찾지 못했어요/.test(c.rec()?.resumeNote ?? '') && math(c).includes('부분 수정') && fs.existsSync(c.svc.store.logFile(WP, CT, c.rec()!.sessionId)), c.rec()?.resumeNote);

};

parts.race = async () => {
  // ── 9. 수동 실행과 자동 재개 경합 ──
  c = await fresh();
  await runLimited(c, rejected(2));
  fs.writeFileSync(holdFile, '');
  await c.svc.revise(WP, CT, { text: '직접 이어감', attachFailureLog: false, allowPaths: [] });
  await sleep(3000);
  await c.svc.checkResume();
  check('추가 작업으로 넘겨받으면 예약 종료 (시각이 지나도 자동 실행 없음)', prompts().length === 2 && !c.rec()?.wait && !c.rec()?.autoResume);
  fs.rmSync(holdFile);
  await until(() => c.done() === 2);
  await sleep(1200);
  check('수동 실행이 끝난 뒤에도 자동 실행 없음', prompts().length === 2);

};

parts.race2 = async () => {
  c = await fresh();
  await runLimited(c, rejected(2));
  // 타이머만 멈춰 두고 시각이 지난 뒤 직접 동시에 부른다 (종료한 서비스는 재개하지 않으므로 dispose는 쓰지 않는다).
  clearTimeout((c.svc as unknown as { resumeTimer: NodeJS.Timeout }).resumeTimer);
  await until(() => Date.now() > c.rec()!.wait!.resumeAt);
  const race = await Promise.allSettled([c.svc.checkResume(), c.svc.revise(WP, CT, { text: '동시에', attachFailureLog: false, allowPaths: [] }), c.svc.checkResume()]);
  await until(() => c.done() === 2);
  await sleep(1500);
  check('자동 재개와 추가 작업이 동시에 와도 한 번만 실행', prompts().length === 2, race.map((r) => r.status).join(','));

  // 같은 로컬 상태를 읽은 두 앱 프로세스
  c = await fresh();
  await runLimited(c, rejected(2));
  c.svc.dispose();
  const a = attach(c.repo, c.storeDir);
  const b = attach(c.repo, c.storeDir);
  await until(() => Date.now() > c.rec()!.wait!.resumeAt);
  await Promise.all([a.svc.openRepo(c.repo), b.svc.openRepo(c.repo)]);
  await until(() => a.done() + b.done() === 1);
  await sleep(1500);
  check('앱 두 개가 같은 예약을 봐도 한 번만 실행', prompts().length === 2 && a.done() + b.done() === 1);
  a.svc.dispose();
  b.svc.dispose();

};

parts.cancel2 = async () => {
  // 취소한 예약은 같은 상태를 읽어 둔 다른 앱 창에서도 실행하지 않는다.
  c = await fresh();
  await runLimited(c, rejected(4));
  const w = c.rec()!.wait!;
  c.svc.dispose();
  const a = attach(c.repo, c.storeDir);
  const b = attach(c.repo, c.storeDir);
  await a.svc.openRepo(c.repo);
  await b.svc.openRepo(c.repo);
  a.svc.cancelResume(WP, CT, w.id);
  await until(() => Date.now() > w.resumeAt);
  // 타이머가 이미 확인하는 중이면 checkResume은 바로 돌아오므로, 확인이 끝날 때까지 기다린다.
  await b.svc.checkResume();
  await until(() => (b.svc as unknown as { takenWaits: Set<string> }).takenWaits.has(w.id) || prompts().length > 1);
  await sleep(500);
  check('한 창에서 취소하면 다른 창도 실행하지 않음', prompts().length === 1 && !a.rec()?.wait && /다른 앱 창/.test((await task(b)).session?.resumeNote ?? ''));
  await expectError('다른 창이 처리한 예약은 취소할 수 없음', () => b.svc.cancelResume(WP, CT, w.id), /예약이 없어요/);
  a.svc.dispose();
  b.svc.dispose();
};

parts.orphan = async () => {
  const claim = (x: Ctx, id: string, text: string) => {
    fs.mkdirSync(path.join(x.storeDir, 'claims'), { recursive: true });
    fs.writeFileSync(path.join(x.storeDir, 'claims', id), text);
  };
  // 권한만 가져오고 예약 해제를 저장하기 전에 앱이 꺼짐
  c = await fresh();
  await runLimited(c, rejected(2));
  c.svc.dispose();
  claim(c, c.rec()!.wait!.id, '');
  await sleep(50);
  c = relaunch(c);
  await c.svc.openRepo(c.repo);
  check('권한만 남기고 꺼졌으면 다시 켰을 때 이어 실행', (await until(() => c.done() === 1)) && prompts().length === 2);
  await verified(c);
  c.svc.dispose();

  // 이미 처리했는데 기록에만 남은 예약
  c = await fresh();
  await runLimited(c, rejected(2));
  c.svc.dispose();
  claim(c, c.rec()!.wait!.id, 'done');
  await sleep(50);
  c = relaunch(c);
  await c.svc.openRepo(c.repo);
  await until(() => !!c.rec()?.resumeNote);
  check('이미 처리한 예약은 자동으로 다시 실행하지 않음', prompts().length === 1 && !c.rec()?.wait && /이미 처리한/.test(c.rec()?.resumeNote ?? ''), c.rec()?.resumeNote);
  await c.svc.revise(WP, CT, { text: '직접 이어감', attachFailureLog: false, allowPaths: [] });
  check('추가 작업은 막히지 않음', (await until(() => c.done() === 1)) && prompts().length === 2);
  c.svc.dispose();
};

parts.retry = async () => {
  // 로그인 상태를 잠시 읽지 못함
  c = await fresh();
  await runLimited(c, rejected(2));
  fs.writeFileSync(authFile, 'broken');
  await until(() => !!c.rec()?.wait?.retries);
  t = await task(c);
  check('일시적인 확인 실패 → 예약을 유지하고 이유와 새 시각 표시', !!t.session?.resume && /잠시 뒤 다시/.test(t.session.resumeNote ?? '') && prompts().length === 1, t.session?.resumeNote);
  fs.rmSync(authFile);
  check('다시 확인되면 한 번만 이어 실행', (await until(() => c.done() === 2)) && prompts().length === 2 && !c.rec()?.resumeNote);
  await verified(c);
  c.svc.dispose();
};

parts.retry2 = async () => {
  c = await fresh();
  await runLimited(c, rejected(1));
  fs.writeFileSync(authFile, 'broken');
  await until(() => !c.rec()?.wait, 40_000);
  check('계속 실패하면 정해진 횟수 뒤 예약 종료 + 이유', !c.rec()?.wait && /자동으로 이어가지 않았어요/.test(c.rec()?.resumeNote ?? '') && prompts().length === 1, c.rec()?.resumeNote);
  c.svc.dispose();
};

parts.clock = async () => {
  // PC 시계가 빨라 초기화 전에 재개한 상황: 같은 초기화 시각으로 다시 거절된다.
  c = await fresh();
  await runLimited(c, rejected(1));
  const first = c.rec()!.wait!.id;
  setLimit(rejected(-20));
  check('방금 지난 초기화 시각으로 거절 → 다시 예약', await until(() => !!c.rec()?.wait && c.rec()!.wait!.id !== first && c.rec()!.earlyResumes === 1));
  check('한도가 풀리면 이어서 끝냄', (await until(() => c.done() === 3)) && c.rec()?.lastOutcome === 'success' && prompts().length === 3);
  await verified(c);
  c.svc.dispose();
  c = await fresh();
  setLimit(rejected(-20));
  const again = setInterval(() => !fs.existsSync(limitFile) && setLimit(rejected(-20)), 20);
  await c.svc.start(WP, CT, { autoResume: true });
  await until(() => !!c.rec()?.resumeNote, 40_000);
  clearInterval(again);
  check('계속 거절되면 횟수를 제한하고 이유 표시', c.done() === 6 && !c.rec()?.wait && /PC 시계/.test(c.rec()?.resumeNote ?? ''), `${c.done()}회 ${c.rec()?.resumeNote}`);
  c.svc.dispose();
};

parts.quit = async () => {
  c = await fresh();
  await runLimited(c, rejected(2));
  // 종료하면서 PIE 정리를 기다리는 동안 재개 시각이 지난다.
  let settle!: () => void;
  const inner = c.svc as unknown as { pieRun?: object };
  inner.pieRun = { root: c.repo, id: 'x', abort: new AbortController(), done: new Promise<void>((r) => (settle = r)) };
  const quitting = c.svc.prepareQuit();
  await until(() => Date.now() > c.rec()!.wait!.resumeAt + 1500);
  await c.svc.checkResume();
  check('종료 중에는 예약을 이어 실행하지 않고 남겨 둠', prompts().length === 1 && !!c.rec()?.wait);
  inner.pieRun = undefined;
  settle();
  await quitting;
  c = relaunch(c);
  await c.svc.openRepo(c.repo);
  check('다시 켜면 남은 예약을 이어 실행', (await until(() => c.done() === 1)) && prompts().length === 2);
  c.svc.dispose();
};

parts.off = async () => {
  // ── 10. 옵션을 끈 기존 흐름 ──
  c = await fresh();
  await runLimited(c, rejected(2), { autoResume: false });
  t = await task(c);
  check('옵션 꺼짐: 한도에 걸려도 예약·이유 없음, 기존 실패 기록', !c.rec()?.wait && !t.session?.resume && !t.session?.resumeNote && t.session?.lastOutcome === 'error' && !!t.session.retry);
  await sleep(2500);
  check('옵션 꺼짐: 시각이 지나도 실행 없음', prompts().length === 1);
  g(c.repo, 'checkout', '-q', '--', 'src/math.ts');
  n = c.done();
  await c.svc.restart(WP, CT, c.rec()!.sessionId);
  await until(() => c.done() > n);
  await verified(c);
  check('옵션 꺼짐: 새 세션 재실행 → 자동 검증 통과', (await c.svc.changes(WP, CT)).verify.passed && !c.rec()?.autoResume);
  p = prompts();
  check('새 세션 재실행은 --session-id', p[1].args.includes('--session-id'));

  c.svc.dispose();
};

runParts(__filename, parts);
