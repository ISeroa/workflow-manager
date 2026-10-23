// 최신 base 반영(Rebase) E2E. Claude 없이 trailer Commit을 직접 만들고, 두 번째 클론으로 원격 변경을 흉내 낸다.
// 사용: npm run e2e:rebase
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';

const projectRoot = path.resolve(__dirname, '../../..');
// 자동 테스트: 실제(유료) Claude를 쓰지 않는다. fake 설정이 빠지면 실제 Claude로 넘어가지 않고 실패한다.
process.env.WF_TEST = '1';
// 유료 Claude를 부르지 않도록 대체 Claude를 쓴다 (실행 시작·중단만 확인한다).
process.env.WF_CLAUDE_EXE ??= path.join(projectRoot, 'scripts', 'fake-claude.js');
const repo = path.join(projectRoot, '.sandbox', 'rebase-repo');
const origin = `${repo}.origin.git`;
const other = path.join(projectRoot, '.sandbox', 'rebase-other');
const WP = 'WP-T3ST';
const BRANCH = 'feat/wp-t3st-math-utils';
const results: { name: string; ok: boolean; detail?: string }[] = [];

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
    check(name, pattern.test(m), m.split('\n')[0].slice(0, 150));
  }
}
const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const write = (cwd: string, rel: string, text: string) => fs.writeFileSync(path.join(cwd, rel), text, 'utf8');
const commitCt = (ct: string, title: string) => {
  const msg = path.join(os.tmpdir(), `wf-msg-${ct}.txt`);
  fs.writeFileSync(msg, `${ct}: ${title}\n\nWorkflow-Package: ${WP}\nWorkflow-Task: ${ct}\n`);
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-F', msg);
};
const otherPush = (rel: string, text: string, message: string, ref = 'main') => {
  g(other, 'fetch', '-q', 'origin');
  g(other, 'checkout', '-q', '-B', `tmp-${Date.now()}`, `origin/${ref}`);
  write(other, rel, text);
  g(other, 'add', '-A');
  g(other, 'commit', '-qm', message);
  g(other, 'push', '-q', 'origin', `HEAD:refs/heads/${ref}`);
};

async function main() {
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  fs.rmSync(other, { recursive: true, force: true });
  g(path.dirname(other), 'clone', '-q', origin, other);
  g(other, 'config', 'user.name', 'teammate');
  g(other, 'config', 'user.email', 'teammate@example.invalid');
  g(other, 'config', 'core.autocrlf', 'false');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-rebase-'));
  const store = new LocalStore(path.join(tmp, 'store'));
  let svc = new WorkflowService(store);
  await svc.openRepo(repo);
  await svc.startPackage(WP);
  // CT-001 완료 Commit (sub 추가)
  write(repo, 'src/math.ts', 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
  write(repo, 'src/strings.ts', 'export function shout(s: string) {\n  return s.toUpperCase() + "!";\n}\n');
  commitCt('CT-001', '뺄셈 함수와 문자열 유틸 추가');
  await svc.push(WP);
  const ct1Before = (await svc.snapshot()).packages[0].tasks[0].hash!;
  // CT-002 진행 중이던 세션·검증 기록 (Rebase 후 보관·무효화 대상)
  store.setSession(repo, WP, 'CT-002', { sessionId: 'old-session', branch: BRANCH, startHead: g(repo, 'rev-parse', 'HEAD'), runs: 1 });
  store.setVerify(repo, WP, 'CT-001', { fingerprint: 'x', results: [], at: new Date().toISOString(), logFile: 'old.log' });

  // ── 시작 조건 ──
  write(repo, 'scratch.txt', 'dirty');
  let plan = await svc.rebasePlan(WP);
  check('dirty 상태 차단', plan.blockers.some((b) => b.includes('작업 트리')), plan.blockers.join(' / '));
  fs.rmSync(path.join(repo, 'scratch.txt'));
  plan = await svc.rebasePlan(WP);
  check('base가 최신이면 할 일 없음으로 차단', plan.blockers.some((b) => b.includes('이미 최신')), plan.blockers.join(' / '));

  // ── 정상 Rebase ──
  otherPush('docs/README.md', '# 테스트 저장소\n\n팀원이 추가한 문단.\n', 'docs: 팀원 변경');
  plan = await svc.rebasePlan(WP);
  check('Fetch 후 계획: base 뒤처짐 1, 재작성 대상 표시', plan.blockers.length === 0 && plan.behind === 1 && plan.rewrite.length === 2, `${plan.blockers.join(' / ')} behind=${plan.behind} rewrite=${plan.rewrite.map((c) => c.subject).join(', ')}`);
  check('base는 WP 설정에서 (origin/main)', plan.baseRef === 'origin/main');
  check('이미 Push한 브랜치 경고', plan.warnings.some((w) => w.includes('이미 Push')));
  await expectError('계획 이후 HEAD가 바뀌면 거부', () => svc.rebaseStart(WP, { headHash: 'deadbeef', baseHash: plan.baseHash }), /HEAD가 바뀌었/);
  let r = await svc.rebaseStart(WP, { headHash: plan.headHash, baseHash: plan.baseHash });
  check('Rebase 완료', r.status === 'done', r.message);
  let snap = await svc.snapshot();
  const ct1After = snap.packages[0].tasks[0];
  check('trailer 기반 CT-001 완료 유지 + 새 해시', ct1After.state === 'done' && !!ct1After.hash && ct1After.hash !== ct1Before, `${ct1Before.slice(0, 7)} → ${ct1After.hash?.slice(0, 7)}`);
  check('base 변경이 반영됨', fs.readFileSync(path.join(repo, 'docs/README.md'), 'utf8').includes('팀원이 추가한'));
  check('기존 검증 결과 무효화', !store.getVerify(repo, WP, 'CT-001') && (r.clearedVerify ?? 0) >= 1);
  check('이전 HEAD 세션은 이어서 실행하지 않음 (보관)', !store.getSession(repo, WP, 'CT-002') && r.archivedSessions === 1);
  check('다음 CT는 새 세션으로 시작할 상태', snap.packages[0].tasks[1].state === 'next' && !snap.packages[0].tasks[1].session);
  await expectError('보관된 이전 세션으로 수정 요청(resume) 불가', () => svc.revise(WP, 'CT-002', { text: '이어서', attachFailureLog: false, allowPaths: [] }), /세션이 없어요/);
  const archived = JSON.parse(fs.readFileSync(path.join(tmp, 'store', 'state.json'), 'utf8'));
  const arch = Object.values(archived.repos as Record<string, { archivedSessions?: { sessionId: string; reason: string }[] }>).flatMap((x) => x.archivedSessions ?? []);
  check('이전 세션 기록은 보관으로 남음', arch.some((a) => a.sessionId === 'old-session' && a.reason.startsWith('rebase')), arch.map((a) => a.sessionId).join(', '));
  check('원격과 이력이 갈라짐 표시', snap.remote?.rewriteNeeded === true);
  await expectError('Rebase 후 자동 Push 없음 + 일반 Push 거부', () => svc.push(WP), /이력 덮어쓰기/);
  await expectError('이력 덮어쓰기 전 다음 CT 실행 차단', () => svc.start(WP, 'CT-002'), /이력/);

  // ── 이력 덮어쓰기 Push ──
  let pp = await svc.pushPlan(WP);
  check('Push 계획: rewrite + 확인한 원격 해시', pp.mode === 'rewrite' && !!pp.remoteHash && pp.replaced.length === 2, `${pp.mode} ${pp.remoteHash?.slice(0, 7)} replaced=${pp.replaced.length}`);
  await expectError('개인 작업 브랜치 확인 없이는 이력 덮어쓰기 거부', () => svc.pushRewrite(WP, pp.remoteHash!, false), /개인 작업 브랜치/);
  check('확인 없이 거부된 뒤 원격은 그대로', g(repo, 'ls-remote', '--heads', 'origin', BRANCH).split(/\s+/)[0] === pp.remoteHash);
  await expectError('확인 해시와 다르면 거부', () => svc.pushRewrite(WP, '0'.repeat(40), true), /원격이 바뀌었/);
  // 확인한 뒤 다른 곳에서 원격 작업 브랜치가 바뀐 경우 → force-with-lease가 거부해야 한다
  const checked = pp.remoteHash!;
  otherPush('docs/extra.md', 'x\n', 'chore: 다른 곳에서 Push', BRANCH);
  const remoteNow = g(repo, 'ls-remote', '--heads', 'origin', BRANCH).split(/\s+/)[0];
  await expectError('원격 변경 시 force-with-lease 실패', () => svc.pushLease(repo, 'origin', BRANCH, checked), /거부/);
  check('lease 실패 시 원격은 그대로', g(repo, 'ls-remote', '--heads', 'origin', BRANCH).split(/\s+/)[0] === remoteNow);
  pp = await svc.pushPlan(WP);
  check('다른 사람 Commit이 생긴 브랜치는 공유 브랜치로 보고 차단', pp.mode === 'blocked' && pp.reasons.some((x) => x.includes('다른 사람')), pp.reasons[0]);
  // 원격을 확인했던 상태로 되돌린다 (테스트 정리)
  g(other, 'push', '-q', '-f', 'origin', `${checked}:refs/heads/${BRANCH}`);
  pp = await svc.pushPlan(WP);
  await svc.pushRewrite(WP, pp.remoteHash!, true);
  snap = await svc.snapshot();
  check('이력 덮어쓰기 Push 후 원격 = 로컬', g(repo, 'ls-remote', '--heads', 'origin', BRANCH).split(/\s+/)[0] === g(repo, 'rev-parse', 'HEAD') && !snap.remote?.rewriteNeeded);
  // 다음 실행은 보관된 세션을 resume하지 않고 새 세션을 만든다 (대체 Claude를 시작하고 바로 중단)
  const started = new Promise<{ sessionId: string; resume: boolean }>((resolve) => {
    const on = (m: { event: { type: string; sessionId?: string; resume?: boolean } }) => {
      if (m.event.type === 'started') resolve({ sessionId: m.event.sessionId!, resume: !!m.event.resume });
    };
    svc.on('run-event', on);
  });
  const ended = new Promise<void>((resolve) => svc.on('run-event', (m: { event: { type: string } }) => m.event.type === 'done' && resolve()));
  await svc.start(WP, 'CT-002');
  const st = await started;
  svc.cancel();
  await ended;
  check('Rebase 후 다음 실행은 새 세션 (resume 아님)', !st.resume && st.sessionId !== 'old-session', `${st.sessionId.slice(0, 8)} resume=${st.resume}`);
  // 중단된 실행이 남긴 변경과 세션을 정리한다 (테스트 정리)
  g(repo, 'checkout', '--', '.');
  g(repo, 'clean', '-fdq', '--', 'src', 'docs');
  store.deleteSession(repo, WP, 'CT-002');

  // ── 원격 작업 브랜치에 타인 Commit이 있으면 Rebase 자체를 차단 ──
  otherPush('docs/README.md', '# 테스트 저장소\n\n팀원이 추가한 문단.\n\n두 번째.\n', 'docs: 팀원 변경 2');
  otherPush('docs/other.md', 'y\n', 'docs: 팀원이 작업 브랜치에 Push', BRANCH);
  plan = await svc.rebasePlan(WP);
  check('원격 작업 브랜치 분기 시 차단', plan.blockers.some((b) => b.includes('덮어쓸 수 있어')), plan.blockers.join(' / '));
  g(other, 'push', '-q', '-f', 'origin', `${g(repo, 'rev-parse', 'HEAD')}:refs/heads/${BRANCH}`);

  // ── 충돌 → 계속 ──
  otherPush('src/math.ts', 'export function add(a: number, b: number) {\n  return b + a; // base 쪽 변경\n}\n', 'refactor: add 순서 변경');
  // 우리 쪽도 같은 줄을 바꾼 CT-002 Commit
  write(repo, 'src/math.ts', fs.readFileSync(path.join(repo, 'src/math.ts'), 'utf8').replace('  return a + b;', '  return a + b; // 작업 브랜치 변경'));
  commitCt('CT-002', 'add 주석');
  await svc.push(WP);
  plan = await svc.rebasePlan(WP);
  r = await svc.rebaseStart(WP, { headHash: plan.headHash, baseHash: plan.baseHash });
  check('충돌 시 충돌 파일과 상태 표시', r.status === 'conflict' && r.state?.conflicts.includes('src/math.ts') === true, r.message);
  await expectError('충돌 중 CT 실행 차단', () => svc.start(WP, 'CT-002'), /Rebase가 진행 중/);
  await expectError('충돌 중 Push 차단', () => svc.push(WP), /Rebase가 진행 중/);
  await expectError('충돌 중 통합 검증 차단', () => svc.verify(WP, 'PR'), /Rebase가 진행 중/);
  await expectError('해결 전 [계속] 거부', () => svc.rebaseContinue(), /해결되지 않은/);
  // 앱 재시작: 새 서비스 인스턴스가 실제 Git 상태로 충돌 화면을 복원
  svc = new WorkflowService(new LocalStore(path.join(tmp, 'store')));
  snap = await svc.openRepo(repo);
  check('재시작 후 Rebase 충돌 상태 복원', snap.gitOp?.kind === 'rebase' && snap.gitOp.branch === BRANCH && snap.gitOp.conflicts.includes('src/math.ts'), JSON.stringify(snap.gitOp));
  write(repo, 'src/math.ts', 'export function add(a: number, b: number) {\n  return b + a; // 작업 브랜치 변경\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
  g(repo, 'add', 'src/math.ts');
  const t0 = Date.now();
  r = await svc.rebaseContinue();
  check('해결·스테이징 후 [계속] 완료 (편집기 대기 없음)', r.status === 'done' && Date.now() - t0 < 30_000, `${r.message} (${Date.now() - t0}ms)`);
  snap = await svc.snapshot();
  check('충돌 해결 후에도 trailer로 CT-001·CT-002 완료', snap.packages[0].tasks.every((t) => t.state === 'done'), snap.packages[0].tasks.map((t) => `${t.id}:${t.state}`).join(' '));
  check('Rebase 작업 종료', !snap.gitOp);
  pp = await svc.pushPlan(WP);
  await svc.pushRewrite(WP, pp.remoteHash!, true);

  // ── 충돌 → 취소 ──
  otherPush('src/math.ts', 'export function add(a: number, b: number) {\n  return a + b + 0; // 또 다른 base 변경\n}\n', 'refactor: add 다시 변경');
  plan = await svc.rebasePlan(WP);
  const before = plan.headHash;
  r = await svc.rebaseStart(WP, { headHash: plan.headHash, baseHash: plan.baseHash });
  check('두 번째 충돌 발생', r.status === 'conflict');
  r = await svc.rebaseAbort();
  snap = await svc.snapshot();
  check('[Rebase 취소] 후 원래 HEAD로 복귀', r.status === 'aborted' && g(repo, 'rev-parse', 'HEAD') === before && !snap.gitOp && snap.branch === BRANCH, r.message);

  // ── 다른 Git 작업 진행 중 / 보호 브랜치 ──
  const conflictCommit = g(repo, 'rev-parse', 'origin/main');
  try {
    g(repo, 'cherry-pick', conflictCommit);
  } catch {
    /* 충돌로 멈추는 것이 정상 */
  }
  plan = await svc.rebasePlan(WP);
  check('cherry-pick 진행 중이면 차단', plan.blockers.some((b) => b.includes('cherry-pick')), plan.blockers[0]);
  await expectError('cherry-pick 진행 중 CT 실행 차단', () => svc.start(WP, 'CT-002'), /cherry-pick/);
  g(repo, 'cherry-pick', '--abort');
  // 작업 브랜치 내용을 가진 master 브랜치 (보호 브랜치 이름)
  g(repo, 'switch', '-q', '-c', 'master');
  plan = await svc.rebasePlan(WP);
  check('보호 브랜치(master)에서는 실행 불가', plan.blockers.some((b) => b.includes('보호 브랜치')), plan.blockers.join(' / '));
  g(repo, 'switch', '-q', BRANCH);
  g(repo, 'branch', '-q', '-D', 'master');

  // ── rebase --apply(외부에서 시작) → 빈 Commit 멈춤, git am 감지 ──
  const repo2 = path.join(projectRoot, '.sandbox', 'rebase-repo2');
  const other2 = path.join(projectRoot, '.sandbox', 'rebase-other2');
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo2, '--force'], { stdio: 'ignore' });
  fs.rmSync(other2, { recursive: true, force: true });
  g(path.dirname(other2), 'clone', '-q', `${repo2}.origin.git`, other2);
  g(other2, 'config', 'user.email', 'teammate@example.invalid');
  g(other2, 'config', 'user.name', 'teammate');
  const svc2 = new WorkflowService(new LocalStore(path.join(tmp, 'store2')));
  await svc2.openRepo(repo2);
  await svc2.startPackage(WP);
  write(repo2, 'docs/note.md', 'ours\n');
  g(repo2, 'add', '-A');
  g(repo2, 'commit', '-qm', 'docs: note 추가');
  write(other2, 'docs/note.md', 'theirs\n');
  g(other2, 'add', '-A');
  g(other2, 'commit', '-qm', 'docs: base note');
  g(other2, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  g(repo2, 'fetch', '-q', 'origin');
  const head2 = g(repo2, 'rev-parse', 'HEAD');
  try {
    execFileSync('git', ['rebase', '--apply', 'origin/main'], { cwd: repo2, stdio: 'ignore', env: { ...process.env, GIT_EDITOR: 'true' } });
  } catch {
    /* 충돌로 멈추는 것이 정상 */
  }
  let s2 = await svc2.snapshot();
  check('rebase-apply 진행 감지 (backend=apply)', s2.gitOp?.kind === 'rebase' && s2.gitOp.backend === 'apply' && s2.gitOp.conflicts.includes('docs/note.md'), JSON.stringify(s2.gitOp));
  await expectError('rebase-apply 중 CT 실행 차단', () => svc2.start(WP, 'CT-001'), /Rebase가 진행 중/);
  // 해결 결과가 base와 같아 빈 Commit이 되도록 스테이징
  write(repo2, 'docs/note.md', 'theirs\n');
  g(repo2, 'add', 'docs/note.md');
  s2 = await svc2.snapshot();
  check('빈 Commit 멈춤 감지 + 외부 처리 안내', s2.gitOp?.emptyStop === true && /git rebase --skip/.test(s2.gitOp.guide ?? ''), s2.gitOp?.guide?.slice(0, 80));
  await expectError('빈 Commit에서 [계속]은 자동 skip하지 않고 거부', () => svc2.rebaseContinue(), /자동으로 건너뛰지 않아요/);
  check('자동 skip 없음 (여전히 Rebase 중)', (await svc2.snapshot()).gitOp?.kind === 'rebase');
  await expectError('빈 Commit 멈춤 중 Push 차단', () => svc2.push(WP), /빈 Commit/);
  const ab = await svc2.rebaseAbort();
  check('빈 Commit 멈춤에서 [Rebase 취소] 경로', ab.status === 'aborted' && g(repo2, 'rev-parse', 'HEAD') === head2 && !(await svc2.snapshot()).gitOp);
  // git am: rebase-apply를 쓰지만 앱에서 지원하지 않는 작업
  const patchDir = path.join(tmp, 'patches');
  g(repo2, 'format-patch', '-q', '-1', 'origin/main', '-o', patchDir);
  try {
    execFileSync('git', ['am', '-q', ...fs.readdirSync(patchDir).map((x) => path.join(patchDir, x))], { cwd: repo2, stdio: 'ignore' });
  } catch {
    /* 충돌로 멈추는 것이 정상 */
  }
  s2 = await svc2.snapshot();
  check('git am(rebase-apply/applying)을 별도 작업으로 감지', s2.gitOp?.kind === 'am' && /git am --abort/.test(s2.gitOp.guide ?? ''), JSON.stringify({ kind: s2.gitOp?.kind }));
  await expectError('git am 중 CT 실행 차단 + 안내', () => svc2.start(WP, 'CT-001'), /git am --continue/);
  await expectError('git am은 앱의 [계속] 미지원 안내', () => svc2.rebaseContinue(), /지원하지 않아요/);
  await expectError('git am은 앱의 [Rebase 취소] 미지원 안내', () => svc2.rebaseAbort(), /지원하지 않아요/);
  const p2 = await svc2.rebasePlan(WP);
  check('git am 중 Rebase 계획 차단', p2.blockers.some((b) => b.includes('git am')), p2.blockers[0]);
  g(repo2, 'am', '--abort');
  check('git am --abort 후 정상', !(await svc2.snapshot()).gitOp);

  // ── 같은 패치가 base에 먼저 들어가 Rebase가 CT Commit을 생략하는 경우 (회귀) ──
  const repo3 = path.join(projectRoot, '.sandbox', 'rebase-repo3');
  const other3 = path.join(projectRoot, '.sandbox', 'rebase-other3');
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo3, '--force'], { stdio: 'ignore' });
  fs.rmSync(other3, { recursive: true, force: true });
  g(path.dirname(other3), 'clone', '-q', `${repo3}.origin.git`, other3);
  g(other3, 'config', 'user.email', 'teammate@example.invalid');
  g(other3, 'config', 'user.name', 'teammate');
  g(other3, 'config', 'core.autocrlf', 'false');
  const store3 = new LocalStore(path.join(tmp, 'store3'));
  const svc3 = new WorkflowService(store3);
  await svc3.openRepo(repo3);
  await svc3.startPackage(WP);
  const ct3 = (ct: string, title: string, rel: string, text: string) => {
    write(repo3, rel, text);
    const msg = path.join(tmp, `msg3-${ct}.txt`);
    fs.writeFileSync(msg, `${ct}: ${title}\n\nWorkflow-Package: ${WP}\nWorkflow-Task: ${ct}\n`);
    g(repo3, 'add', '-A');
    g(repo3, 'commit', '-q', '-F', msg);
    return g(repo3, 'rev-parse', 'HEAD');
  };
  const ct1Hash = ct3('CT-001', '뺄셈 함수 추가', 'src/math.ts', 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
  await svc3.push(WP);
  // 팀원이 같은 Commit을 main에 cherry-pick (-x: 메시지에 원본 해시 줄이 붙어도 trailer는 유지된다)
  g(other3, 'fetch', '-q', 'origin');
  g(other3, 'checkout', '-q', '-B', 'pick', 'origin/main');
  g(other3, 'cherry-pick', '-x', ct1Hash);
  g(other3, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const picked = g(other3, 'rev-parse', 'HEAD');
  let p3 = await svc3.rebasePlan(WP);
  check(
    '[생략] 계획: base에 같은 변경이 있는 CT Commit을 CT id와 함께 경고',
    p3.blockers.length === 0 && p3.warnings.some((w) => w.startsWith('CT-001') && w.includes(ct1Hash.slice(0, 7)) && w.includes('생략') && w.includes('이미 base에 포함됨')),
    p3.warnings.find((w) => w.includes('생략')) ?? p3.blockers.join(' / '),
  );
  let s3 = await svc3.snapshot();
  check('[생략] Rebase 전에는 작업 브랜치 Commit으로 완료', s3.packages[0].tasks[0].state === 'done' && s3.packages[0].tasks[0].hash === ct1Hash && !s3.packages[0].tasks[0].inBase);
  let r3 = await svc3.rebaseStart(WP, { headHash: p3.headHash, baseHash: p3.baseHash });
  // 작업 브랜치에는 startPackage의 계획 Commit만 남고 CT-001 Commit은 생략된다.
  check(
    '[생략] Rebase 완료 + 작업 브랜치에서 CT-001 Commit이 빠짐',
    r3.status === 'done' &&
      g(repo3, 'merge-base', 'HEAD', 'origin/main') === picked && g(repo3, 'log', '--format=%s', `${picked}..HEAD`).split('\n').every((s) => !s.startsWith('CT-001')),
    r3.message,
  );
  s3 = await svc3.snapshot();
  let [t1, t2] = s3.packages[0].tasks;
  check(
    '[생략] CT-001은 base의 trailer Commit으로 완료 유지 + base 포함 표시',
    t1.state === 'done' && t1.inBase === true && t1.hash === picked && t1.pushed === undefined,
    `${t1.state} inBase=${t1.inBase} hash=${t1.hash?.slice(0, 7)} (base ${picked.slice(0, 7)})`,
  );
  check('[생략] CT-002는 pending이 아니라 next', t2.state === 'next', t2.state);

  // trailer 없이 같은 변경만 base에 들어간 경우: 근거가 없으므로 완료로 단정하지 않고 경고한다.
  await svc3.pushRewrite(WP, (await svc3.pushPlan(WP)).remoteHash!, true);
  const ct2Hash = ct3('CT-002', '문자열 유틸 추가', 'src/strings.ts', 'export function shout(s: string) {\n  return s.toUpperCase() + "!";\n}\n');
  await svc3.push(WP);
  g(other3, 'fetch', '-q', 'origin');
  g(other3, 'checkout', '-q', '-B', 'pick2', 'origin/main');
  g(other3, 'cherry-pick', '-n', ct2Hash);
  g(other3, 'commit', '-qm', 'strings 유틸 수동 반영');
  g(other3, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  p3 = await svc3.rebasePlan(WP);
  check(
    '[확인 필요] trailer 없는 base 변경: 생략 + 확인 필요·실행 차단 경고',
    p3.warnings.some((w) => w.startsWith('CT-002') && w.includes('생략') && w.includes("'확인 필요'")),
    p3.warnings.find((w) => w.includes('생략')),
  );
  r3 = await svc3.rebaseStart(WP, { headHash: p3.headHash, baseHash: p3.baseHash });
  s3 = await svc3.snapshot();
  [t1, t2] = s3.packages[0].tasks;
  check(
    '[확인 필요] trailer 근거가 없으면 완료·next로 두지 않고 확인 필요로 표시',
    r3.status === 'done' && t1.state === 'done' && t2.state === 'unverified' && t2.lost?.hash === ct2Hash && !t2.hash,
    `${t1.id}:${t1.state} ${t2.id}:${t2.state} lost=${t2.lost?.hash.slice(0, 7)}`,
  );
  const LOST_RE = /확인 필요 상태예요: Rebase 후 완료 기록을 찾지 못함/;
  await expectError('[확인 필요] 해당 CT 실행 차단', () => svc3.start(WP, 'CT-002'), LOST_RE);
  // 앱 재시작: 새 서비스 인스턴스가 저장된 Rebase 기록으로 같은 판단을 한다
  const svc3b = new WorkflowService(new LocalStore(path.join(tmp, 'store3')));
  s3 = await svc3b.openRepo(repo3);
  check('[확인 필요] 앱 재시작 후에도 유지', s3.packages[0].tasks[1].state === 'unverified', s3.packages[0].tasks[1].state);
  await expectError('[확인 필요] 재시작 후에도 실행 차단', () => svc3b.start(WP, 'CT-002'), LOST_RE);
  p3 = await svc3b.rebasePlan(WP);
  check('[확인 필요] 기록을 덮어쓰지 않게 새 Rebase 차단', p3.blockers.some((b) => b.includes('완료 기록을 찾지 못한 CT')), p3.blockers.join(' / '));
  // 복구: 화면에 안내하는 명령 그대로 trailer만 담은 빈 Commit
  g(repo3, 'commit', '-q', '--allow-empty', '-m', 'CT-002: 문자열 유틸 추가 (base 반영 확인)', '--trailer', `Workflow-Package: ${WP}`, '--trailer', 'Workflow-Task: CT-002');
  s3 = await svc3b.snapshot();
  t2 = s3.packages[0].tasks[1];
  check('[확인 필요] 빈 trailer Commit으로 복구하면 완료', t2.state === 'done' && !t2.inBase && !t2.lost && t2.hash === g(repo3, 'rev-parse', 'HEAD'), `${t2.state} ${t2.hash?.slice(0, 7)}`);
  p3 = await svc3b.rebasePlan(WP);
  check('[확인 필요] 복구 후 Rebase 차단 해제', !p3.blockers.some((b) => b.includes('완료 기록을 찾지 못한 CT')), p3.blockers.join(' / '));

  // ── Squash Merge로 base에 들어간 경우: 어떤 trailer가 남는지 가정하지 않고 실제 메시지를 파싱해 확인한다 ──
  // 작업 브랜치에는 계획 Commit + CT-001만 있고, CT-002는 아직 실행 전이다.
  const squashCase = async (n: number, label: string, message: (commits: string[]) => string | null) => {
    const r = path.join(projectRoot, '.sandbox', `rebase-squash${n}`);
    const o = `${r}-other`;
    execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), r, '--force'], { stdio: 'ignore' });
    fs.rmSync(o, { recursive: true, force: true });
    g(path.dirname(o), 'clone', '-q', `${r}.origin.git`, o);
    for (const [k, v] of [['user.email', 'teammate@example.invalid'], ['user.name', 'teammate'], ['core.autocrlf', 'false']]) g(o, 'config', k, v);
    const sv = new WorkflowService(new LocalStore(path.join(tmp, `store-sq${n}`)));
    await sv.openRepo(r);
    await sv.startPackage(WP);
    write(r, 'src/math.ts', 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
    const mf = path.join(tmp, `msg-sq${n}.txt`);
    fs.writeFileSync(mf, `CT-001: 뺄셈 함수 추가\n\nWorkflow-Package: ${WP}\nWorkflow-Task: CT-001\n`);
    g(r, 'add', '-A');
    g(r, 'commit', '-q', '-F', mf);
    const ct1 = g(r, 'rev-parse', 'HEAD');
    await sv.push(WP);
    g(o, 'fetch', '-q', 'origin');
    g(o, 'checkout', '-q', '-B', 'sq', 'origin/main');
    const commits = g(o, 'log', '--reverse', '--format=%B%x1e', `origin/main..origin/${BRANCH}`).split('\x1e').map((x) => x.trim()).filter(Boolean);
    g(o, 'merge', '-q', '--squash', `origin/${BRANCH}`);
    const msg = message(commits);
    if (msg === null) g(o, 'commit', '-q', '--no-edit');
    else {
      fs.writeFileSync(path.join(tmp, `sqmsg${n}.txt`), msg);
      g(o, 'commit', '-q', '--cleanup=verbatim', '-F', path.join(tmp, `sqmsg${n}.txt`));
    }
    g(o, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    const squash = g(o, 'rev-parse', 'HEAD');
    // 실제 Squash 메시지에서 Git이 파싱한 trailer
    const parsed = g(o, 'log', '-1', '--format=%(trailers:key=Workflow-Package,valueonly,separator=%x2C)|%(trailers:key=Workflow-Task,valueonly,separator=%x2C)', squash);
    const [pWp, pCt] = parsed.split('|').map((x) => x.trim());
    const kept = pWp === WP && pCt === 'CT-001';
    const plan = await sv.rebasePlan(WP);
    const res = await sv.rebaseStart(WP, { headHash: plan.headHash, baseHash: plan.baseHash });
    const [a, b] = (await sv.snapshot()).packages[0].tasks;
    const tag = `[Squash ${label}]`;
    console.log(`      ${tag} 파싱 결과 Workflow-Package="${pWp}" Workflow-Task="${pCt}" → ${kept ? 'CT-001 근거 있음' : 'CT-001 근거 없음'}`);
    if (kept) {
      check(`${tag} 파싱된 trailer와 일치 → CT-001 base 포함 완료, CT-002 next`, res.status === 'done' && a.state === 'done' && a.inBase === true && a.hash === squash && b.state === 'next', `${a.state} ${b.state}`);
    } else {
      check(`${tag} trailer가 파싱되지 않음 → CT-001 확인 필요`, res.status === 'done' && a.state === 'unverified' && a.lost?.hash === ct1 && b.state === 'pending', `${res.status} ${a.state} ${b.state}`);
      await expectError(`${tag} CT-001 재실행 차단`, () => sv.start(WP, 'CT-001'), LOST_RE);
      await expectError(`${tag} CT-001을 건너뛰는 CT-002 실행 차단`, () => sv.start(WP, 'CT-002'), /앞선 작업 CT-001가 확인 필요 상태예요/);
    }
    return { label, parsed, kept };
  };
  const githubBody = (commits: string[]) => `Math utils (#1)\n\n${commits.map((m) => `* ${m}`).join('\n\n')}\n`;
  const squashResults = [
    await squashCase(1, 'git merge --squash 기본 메시지', () => null),
    await squashCase(2, 'GitHub 형식 재구성: 제목 + "* 커밋 메시지" 목록', githubBody),
    await squashCase(3, 'GitHub 형식 재구성 + Co-authored-by', (c) => `${githubBody(c)}\n---------\n\nCo-authored-by: teammate <teammate@example.invalid>\n`),
  ];
  console.log(`      Squash 파싱 요약: ${squashResults.map((x) => `${x.label}=${x.kept ? '유지' : '없음'}`).join(' / ')}`);

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 통과`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
