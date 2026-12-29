// 추가 작업(같은 세션)·작업 대화 복원·외부 변경 동기화·Commit 안전장치 E2E. Claude는 scripts/fake-claude.js (유료 호출 없음), 원격은 로컬 bare 저장소.
// 사용: npm run e2e:followup
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';
import { REVIEW_CHANGED, type ChangesView, type CommitRequest, type RunEventMessage, type VerifyEventMessage } from '../src/shared/types.js';

const projectRoot = path.resolve(__dirname, '../../..');
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = path.join(projectRoot, 'scripts', 'fake-claude.js');
process.env.FAKE_CLAUDE_ECHO = '1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-followup-'));
const promptLog = path.join(tmp, 'prompts.ndjson');
const authFile = path.join(tmp, 'auth.txt');
process.env.FAKE_CLAUDE_PROMPT_LOG = promptLog;
process.env.FAKE_CLAUDE_AUTH_FILE = authFile;
const WP = 'WP-T3ST';
const CT = 'CT-001';
const MANUAL = '함수 이름이 작업 정의와 같다';

const results: boolean[] = [];
function check(name: string, ok: boolean, detail?: string) {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
async function expectError(name: string, fn: () => Promise<unknown>, pattern: RegExp | string) {
  const m = await fn().then(() => undefined, (e: Error) => e.message);
  check(name, m !== undefined && (typeof pattern === 'string' ? m === pattern : pattern.test(m)), m?.split('\n')[0].slice(0, 160) ?? '오류가 나지 않았어요');
}
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const prompts = () => fs.readFileSync(promptLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; prompt: string });
const once = <T extends { event: { type: string } }>(svc: WorkflowService, name: string) =>
  new Promise<T>((resolve) => {
    const on = (m: T) => m.event.type === 'done' && (svc.off(name, on), resolve(m));
    svc.on(name, on);
  });
/** 실행하고, 성공 후 자동으로 시작되는 검증까지 기다린다. */
async function run(svc: WorkflowService, fn: () => Promise<void>, verify = true) {
  const r = once<RunEventMessage>(svc, 'run-event');
  const v = verify ? once<VerifyEventMessage>(svc, 'verify-event') : undefined;
  await fn();
  await r;
  await v;
}
async function verify(svc: WorkflowService) {
  const v = once<VerifyEventMessage>(svc, 'verify-event');
  await svc.verify(WP, CT);
  await v;
}
function makeRepo(name: string) {
  const repo = path.join(projectRoot, '.sandbox', name);
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  return repo;
}

async function main() {
  const repo = makeRepo('followup-repo');
  const file = (rel: string) => path.join(repo, rel);
  const storeDir = path.join(tmp, 'store');
  let svc = new WorkflowService(new LocalStore(storeDir));
  await svc.openRepo(repo);
  await svc.startPackage(WP);
  await svc.push(WP);
  const ask = (text: string, extra: { attachFailureLog?: boolean; allowPaths?: string[] } = {}) => () => svc.revise(WP, CT, { text, attachFailureLog: false, allowPaths: [], ...extra });
  const session = () => svc.store.getSession(repo, WP, CT)!;
  const paths = (c: ChangesView) => c.files.map((f) => `${f.status[0].toUpperCase()} ${f.path}`).join(', ');

  // ── 대화형 추가 작업 ──
  check('실행 전에는 대화 없음', (await svc.conversation(WP, CT)).length === 0);
  await run(svc, () => svc.start(WP, CT));
  const sid = session().sessionId;
  await run(svc, ask('첫 번째 요청\nfake-append src/notes.ts // one'));
  await run(svc, ask('두 번째 요청\nfake-append src/notes.ts // two'));
  let ps = prompts();
  check('추가 작업 반복: 모두 같은 sessionId + --resume, 새 세션 없음', ps.length === 3 && ps[0].args.includes('--session-id') && ps.slice(1).every((p) => p.args[p.args.indexOf('--resume') + 1] === sid && !p.args.includes('--session-id')));
  let c = await svc.changes(WP, CT);
  check('최초 결과와 추가 작업 결과가 누적, 중간 Commit 없음', fs.readFileSync(file('src/notes.ts'), 'utf8') === '// one\n// two\n' && c.files.some((f) => f.path === 'src/math.ts') && c.head === session().startHead, paths(c));
  let conv = await svc.conversation(WP, CT);
  let turns = conv[0].turns;
  check(
    '요청과 응답이 순서대로, 짝이 맞게 표시',
    conv.length === 1 && conv[0].status === 'current' && turns.map((t) => t.kind).join() === 'start,followup,followup' && turns.map((t) => t.response).join('|') === '최초 작업을 마쳤어요.|처리: 첫 번째 요청|처리: 두 번째 요청' && turns[1].request?.text.startsWith('첫 번째 요청') === true && turns.every((t) => t.outcome === 'success' && !!t.endedAt),
    turns.map((t) => `${t.kind}:${t.response}`).join(' / '),
  );
  check('최초 실행은 사용자 메시지로 만들지 않고, 시스템·앱 프롬프트를 로그에 남기지 않음', !turns[0].request && !/## 수정 요청|# 작업 CT-001|워크플로 앱이 실행하는/.test(fs.readFileSync(svc.store.logFile(WP, CT, sid), 'utf8')));
  check('다른 CT 대화와 섞이지 않음', (await svc.conversation(WP, 'CT-002')).length === 0);
  check('state.json에 대화 내용을 저장하지 않음', !fs.readFileSync(path.join(storeDir, 'state.json'), 'utf8').includes('첫 번째 요청'));

  // 실행 중 표시와 중단, 중복 전송 차단
  process.env.FAKE_CLAUDE_SLOW_IF = '느린 요청';
  process.env.FAKE_CLAUDE_SLOW_MS = '30000';
  const cancelled = once<RunEventMessage>(svc, 'run-event');
  const [a, b] = await Promise.allSettled([ask('느린 요청')(), ask('느린 요청')()]);
  check('동시에 두 번 보내면 하나만 접수', a.status === 'fulfilled' && b.status === 'rejected');
  await expectError('실행 중 추가 요청 차단', ask('또'), /실행 중/);
  turns = (await svc.conversation(WP, CT))[0].turns;
  check('실행 중인 요청이 바로 대화에 표시', turns.length === 4 && turns[3].running === true && turns[3].request?.text === '느린 요청' && !turns[3].outcome);
  svc.cancel();
  await cancelled;
  turns = (await svc.conversation(WP, CT))[0].turns;
  check('중단 상태 구분, 없는 응답을 만들지 않음', turns[3].outcome === 'cancelled' && !turns[3].running && !turns[3].response && !!turns[3].message, turns[3].message);

  // 접수 실패: 기록·대화를 남기지 않음
  fs.writeFileSync(authFile, 'logged-out');
  await expectError('미로그인 → 접수 실패', ask('접수 안 됨'), /로그인/);
  fs.rmSync(authFile);
  check('접수되지 않은 요청은 대화에 남지 않음', (await svc.conversation(WP, CT))[0].turns.length === 4);

  // 실패 로그 첨부, 추가 경로
  const good = fs.readFileSync(file('src/math.ts'), 'utf8');
  fs.writeFileSync(file('src/math.ts'), good.replace('a - b', 'a + b'));
  await verify(svc);
  await run(svc, ask('', { attachFailureLog: true }));
  turns = (await svc.conversation(WP, CT))[0].turns;
  ps = prompts();
  check('검증 실패 로그 첨부 유지 (대화에는 검증 이름만)', turns[4].request?.attachedCheck === '동작 확인' && /sub\(5, 3\)/.test(ps.at(-1)!.prompt) && !turns[4].request.text);
  check('실패 로그 첨부로 고친 결과가 재검증 통과', (await svc.changes(WP, CT)).verify.passed);
  await run(svc, ask('docs/README.md 에도 추가'));
  await run(svc, ask('', { allowPaths: ['docs/README.md'] }));
  c = await svc.changes(WP, CT);
  turns = (await svc.conversation(WP, CT))[0].turns;
  check('추가 경로 승인 유지 + 대화에 표시', c.files.find((f) => f.path === 'docs/README.md')?.extraAllowed === true && turns.at(-1)?.request?.allowPaths.join() === 'docs/README.md');
  await expectError('보호 경로는 추가 허용 불가', ask('', { allowPaths: ['protected/config.ini'] }), /보호 경로/);

  // 브랜치·HEAD 변경 시 재개 차단
  const branch = git(repo, 'branch', '--show-current');
  git(repo, 'switch', '-q', '-c', 'tmp/other');
  await expectError('브랜치가 바뀌면 세션 재개 차단', ask('x'), /브랜치나 HEAD/);
  git(repo, 'switch', '-q', branch);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
  await expectError('HEAD가 바뀌면 세션 재개 차단', ask('x'), /브랜치나 HEAD/);
  git(repo, 'reset', '-q', '--soft', 'HEAD~1');

  // 재시작 복원
  const before = JSON.stringify(await svc.conversation(WP, CT));
  svc = new WorkflowService(new LocalStore(storeDir));
  await svc.openRepo(repo);
  check('앱 재시작 후 대화 복원', JSON.stringify(await svc.conversation(WP, CT)) === before);

  // ── 외부 변경 동기화 ──
  const claudeRuns = prompts().length;
  if (!(await svc.changes(WP, CT)).verify.passed) await verify(svc);
  c = await svc.changes(WP, CT);
  const again = await svc.changes(WP, CT);
  check('실제 변경이 없으면 지문·검증 결과 유지', c.fingerprint !== '' && again.fingerprint === c.fingerprint && c.verify.passed && again.verify.passed);
  const now = new Date(Date.now() + 5000);
  fs.utimesSync(file('src/math.ts'), now, now);
  git(repo, 'add', '-A');
  check('저장 시각이나 스테이징만 바뀌면 지문 유지', (await svc.changes(WP, CT)).fingerprint === c.fingerprint);
  git(repo, 'reset', '-q');

  fs.writeFileSync(file('src/extern.ts'), 'export const x = 1;\n');
  let n = await svc.changes(WP, CT);
  check('외부 파일 추가 감지 → 검증 무효', n.files.some((f) => f.path === 'src/extern.ts' && f.status === 'added') && n.fingerprint !== c.fingerprint && !n.verify.passed);
  const vOf = (v: ChangesView, p: string) => v.files.find((f) => f.path === p)?.version;
  fs.writeFileSync(file('src/extern.ts'), 'export const x = 2;\n');
  let m = await svc.changes(WP, CT);
  check('파일 수·크기가 같아도 내용 재수정 감지 + 최신 Diff', m.files.length === n.files.length && m.fingerprint !== n.fingerprint && vOf(m, 'src/extern.ts') !== vOf(n, 'src/extern.ts') && vOf(m, 'src/math.ts') === vOf(n, 'src/math.ts') && !!m.files.find((f) => f.path === 'src/extern.ts')?.diff.includes('+export const x = 2;'));

  fs.mkdirSync(file('src/Content'), { recursive: true });
  const asset = Buffer.alloc(3_000_000, 7);
  fs.writeFileSync(file('src/Content/BP_Player.uasset'), asset);
  n = await svc.changes(WP, CT);
  asset[2_999_999] = 8;
  fs.writeFileSync(file('src/Content/BP_Player.uasset'), asset);
  m = await svc.changes(WP, CT);
  check('바이너리 추가와 같은 크기의 재저장 감지', m.needsBinaryAck && vOf(n, 'src/Content/BP_Player.uasset') !== undefined && vOf(m, 'src/Content/BP_Player.uasset') !== vOf(n, 'src/Content/BP_Player.uasset') && m.fingerprint !== n.fingerprint);
  const realRead = fs.createReadStream;
  let reads = 0;
  (fs as { createReadStream: unknown }).createReadStream = (...x: Parameters<typeof realRead>) => (reads++, realRead(...x));
  await svc.changes(WP, CT);
  (fs as { createReadStream: unknown }).createReadStream = realRead;
  check('바뀌지 않은 파일은 다시 읽지 않음', reads === 0, `읽기 ${reads}회`);

  fs.rmSync(file('package.json'));
  git(repo, 'mv', 'docs/README.md', 'docs/GUIDE.md');
  m = await svc.changes(WP, CT);
  check('삭제와 이름 변경 반영', m.files.some((f) => f.path === 'package.json' && f.status === 'deleted') && m.files.some((f) => f.path === 'docs/GUIDE.md' && f.origPath === 'docs/README.md' && f.status === 'renamed'), paths(m));
  check('허용 범위 밖 변경은 기존 정책대로 표시', m.needsOutOfScopeApproval && m.files.find((f) => f.path === 'package.json')?.category === 'outOfScope');
  fs.appendFileSync(file('protected/config.ini'), 'X=1\n');
  check('보호 경로 변경은 기존 정책대로 표시', (await svc.changes(WP, CT)).protectedFiles.includes('protected/config.ini'));

  git(repo, 'mv', 'docs/GUIDE.md', 'docs/README.md');
  git(repo, 'checkout', '-q', 'HEAD', '--', 'package.json', 'protected/config.ini');
  fs.rmSync(file('src/Content'), { recursive: true });
  fs.rmSync(file('src/extern.ts'));
  m = await svc.changes(WP, CT);
  check('변경을 취소하면 목록에서 빠지고 이전 지문·검증 결과로 돌아옴', m.fingerprint === c.fingerprint && m.files.length === c.files.length && m.verify.passed, paths(m));
  // 스테이징한 뒤 작업 트리에서만 되돌린 파일
  fs.writeFileSync(file('src/staged.ts'), 'gone\n');
  const pj = fs.readFileSync(file('package.json'));
  fs.writeFileSync(file('package.json'), '{}\n');
  git(repo, 'add', 'src/staged.ts', 'package.json');
  fs.rmSync(file('src/staged.ts'));
  fs.writeFileSync(file('package.json'), pj);
  m = await svc.changes(WP, CT);
  check('스테이징 기록만 남은 취소 변경도 목록에서 제거', !m.files.some((f) => ['src/staged.ts', 'package.json'].includes(f.path)) && m.fingerprint === c.fingerprint, paths(m));
  check('외부 변경 동기화 중 Claude 호출 없음', prompts().length === claudeRuns);

  // ── Commit 안전장치 ──
  const req = (v: ChangesView): CommitRequest => ({ reviewed: v.fingerprint, subject: '', approveOutOfScope: true, approveProtected: true, ackBinary: true, manualChecked: [MANUAL] });
  const head = git(repo, 'rev-parse', 'HEAD');
  await expectError('검토한 버전 없이 Commit 거부', () => svc.commit(WP, CT, { ...req(m), reviewed: '' }), REVIEW_CHANGED);
  fs.appendFileSync(file('src/notes.ts'), '// late\n');
  await expectError('검토 이후 변경 → Commit 차단', () => svc.commit(WP, CT, req(m)), REVIEW_CHANGED);
  await verify(svc);
  await expectError('검증을 다시 통과해도 검토한 내용과 다르면 차단', () => svc.commit(WP, CT, req(m)), REVIEW_CHANGED);

  // 확인과 스테이징 사이에 바뀌는 경우
  m = await svc.changes(WP, CT);
  const inner = svc as unknown as { review: (w: string, c: string) => Promise<unknown> };
  const orig = inner.review.bind(svc);
  inner.review = async (w, x) => {
    const r = await orig(w, x);
    fs.appendFileSync(file('src/notes.ts'), '// race\n');
    return r;
  };
  await expectError('스테이징 직전에 바뀐 내용도 Commit되지 않음', () => svc.commit(WP, CT, req(m)), REVIEW_CHANGED);
  inner.review = orig;
  check('차단된 뒤 Commit 없음, 사용자 파일 그대로', git(repo, 'rev-parse', 'HEAD') === head && fs.readFileSync(file('src/notes.ts'), 'utf8').endsWith('// late\n// race\n'));

  await verify(svc);
  m = await svc.changes(WP, CT);
  const { hash } = await svc.commit(WP, CT, req(m));
  const committed = git(repo, 'show', '--name-only', '--no-renames', '--format=', hash).split('\n').sort().join();
  check('다시 검토하면 Commit되고, 검토한 파일만 그 내용으로 포함', committed === m.files.map((f) => f.path).sort().join() && git(repo, 'show', `${hash}:src/notes.ts`).endsWith('// race') && git(repo, 'status', '--porcelain') === '', committed);
  check('기존 Commit trailer와 CT 완료 판정 유지', git(repo, 'log', '-1', '--format=%(trailers:key=Workflow-Package,valueonly)%(trailers:key=Workflow-Task,valueonly)').replace(/\s+/g, ' ') === `${WP} ${CT}` && (await svc.snapshot()).packages[0].tasks[0].state === 'done');
  conv = await svc.conversation(WP, CT);
  check('Commit 뒤에도 대화를 볼 수 있음', conv.length === 1 && conv[0].status === 'closed' && conv[0].turns.length === turns.length);

  // ── 이력의 구분과 호환 ──
  const other = makeRepo('followup-other-repo');
  await svc.openRepo(other);
  check('같은 WP/CT id를 쓰는 다른 저장소의 대화가 섞이지 않음', (await svc.conversation(WP, CT)).length === 0);
  await svc.startPackage(WP);
  await svc.push(WP);
  // 요청을 기록하지 않던 이전 버전의 로그
  const oldId = '0ld00000-0000-0000-0000-000000000000';
  fs.writeFileSync(
    svc.store.logFile(WP, CT, oldId),
    ['# 2026-01-01T00:00:00.000Z start x-1', JSON.stringify({ type: 'result', is_error: false, result: '예전 응답', num_turns: 2 }), '# done success code=0', '# 2026-01-01T00:10:00.000Z resume x-1', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '하던 중' }] } }), ''].join('\n'),
  );
  check('이 저장소 것인지 알 수 없는 예전 로그는 표시하지 않음', (await svc.conversation(WP, CT)).length === 0);
  svc.store.setSession(other, WP, CT, { sessionId: oldId, branch: git(other, 'branch', '--show-current'), startHead: git(other, 'rev-parse', 'HEAD'), runs: 2, lastOutcome: 'error' });
  turns = (await svc.conversation(WP, CT))[0].turns;
  check('예전 로그 호환: 응답은 복원하고, 없는 요청은 만들지 않음', turns.length === 2 && turns[0].response === '예전 응답' && turns[1].kind === 'followup' && !turns[1].request && !turns[1].outcome && turns[1].partial === true && turns[1].response === '하던 중');
  await run(svc, () => svc.restart(WP, CT, oldId));
  conv = await svc.conversation(WP, CT);
  check('새 세션으로 재실행하면 이전 세션과 구분', conv.map((s) => s.status).join() === 'archived,current' && conv[1].turns.length === 1 && conv[1].turns[0].kind === 'start');

  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} 통과`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
