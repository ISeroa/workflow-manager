// Stacked WP E2E. 선행(설계) PR 브랜치 위에서 후속 WP를 시작하고, 선행 PR이 Merge/Squash로 병합되면
// 구현 Commit만 최종 대상(main)으로 옮기는지 확인한다. Claude는 쓰지 않고 trailer Commit을 직접 만든다.
// 사용: npm run e2e:stack
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';
import { loadWorkflow } from '../src/core/workflow.js';

const projectRoot = path.resolve(__dirname, '../../..');
// 자동 테스트: 실제(유료) Claude를 쓰지 않는다. fake 설정이 빠지면 실제 Claude로 넘어가지 않고 실패한다.
process.env.WF_TEST = '1';
const WP = 'WP-T3ST';
const BRANCH = 'feat/wp-t3st-math-utils';
const PARENT = 'design/wp-t3st';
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
    check(name, pattern.test(m), m.split('\n')[0].slice(0, 160));
  }
}
const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const write = (cwd: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), text, 'utf8');
};
const MATH = 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-stack-'));
// 선행 PR 확인은 대체 gh로 한다 (실제 GitHub 없음). 유료 Claude도 쓰지 않는다.
const ghState = path.join(tmp, 'fake-gh.json');
process.env.WF_GH_EXE = path.join(projectRoot, 'scripts', 'fake-gh.js');
process.env.FAKE_GH_STATE = ghState;
process.env.WF_GH_REPO = 'test/repo';
process.env.WF_CLAUDE_EXE ??= path.join(projectRoot, 'scripts', 'fake-claude.js');
type FakePr = { number: number; url: string; state: string; isDraft: boolean; title: string; head: string; base: string; body: string; mergedAt?: string };
const readGh = () => JSON.parse(fs.readFileSync(ghState, 'utf8')) as { prs: FakePr[]; calls: string[][]; fail?: string };
const editGh = (fn: (st: ReturnType<typeof readGh>) => void) => {
  const st = readGh();
  fn(st);
  fs.writeFileSync(ghState, JSON.stringify(st, null, 2));
};
const parentPr = (n = 1, over: Partial<FakePr> = {}): FakePr => ({ number: n, url: `https://github.example/test/repo/pull/${n}`, state: 'OPEN', isDraft: false, title: '설계', head: PARENT, base: 'main', body: '', ...over });
const mergePr = (n = 1) => editGh((st) => Object.assign(st.prs.find((x) => x.number === n)!, { state: 'MERGED', mergedAt: '2026-10-21T02:00:00Z' }));

/** 테스트 저장소 + 팀원 클론. 선행(설계) PR 브랜치에 WP 계획과 설계 문서를 Commit하고 Push한다. */
async function setup(name: string, prs: FakePr[] = [parentPr()]) {
  fs.writeFileSync(ghState, JSON.stringify({ prs, calls: [] }));
  const repo = path.join(projectRoot, '.sandbox', `stack-${name}`);
  const other = `${repo}-other`;
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  fs.rmSync(other, { recursive: true, force: true });
  g(path.dirname(other), 'clone', '-q', `${repo}.origin.git`, other);
  for (const [k, v] of [['user.email', 'teammate@example.invalid'], ['user.name', 'teammate'], ['core.autocrlf', 'false']]) g(other, 'config', k, v);
  g(repo, 'switch', '-q', '-c', PARENT);
  write(repo, 'docs/design.md', '# 설계\n\n뺄셈 함수를 추가한다.\n');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-qm', 'design: WP-T3ST 설계와 계획');
  g(repo, 'push', '-q', '-u', 'origin', PARENT);
  const designCommit = g(repo, 'rev-parse', 'HEAD');
  const store = path.join(tmp, `store-${name}`);
  const svc = new WorkflowService(new LocalStore(store));
  await svc.openRepo(repo);
  return { repo, other, svc, store, designCommit };
}
const commitCt = (repo: string, ct: string, title: string) => {
  const msg = path.join(tmp, `msg-${ct}-${Date.now()}.txt`);
  fs.writeFileSync(msg, `${ct}: ${title}\n\nWorkflow-Package: ${WP}\nWorkflow-Task: ${ct}\n`);
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-F', msg);
  return g(repo, 'rev-parse', 'HEAD');
};
const otherCommit = (other: string, ref: string, rel: string, text: string, message: string) => {
  g(other, 'fetch', '-q', 'origin');
  g(other, 'checkout', '-q', '-B', `tmp-${Date.now()}`, `origin/${ref}`);
  write(other, rel, text);
  g(other, 'add', '-A');
  g(other, 'commit', '-qm', message);
  g(other, 'push', '-q', 'origin', `HEAD:refs/heads/${ref}`);
  return g(other, 'rev-parse', 'HEAD');
};
const remoteHead = (repo: string, ref: string) => g(repo, 'ls-remote', '--heads', 'origin', ref).split(/\s+/)[0] ?? '';
const subjectsSince = (repo: string, base: string) => g(repo, 'log', '--reverse', '--format=%s', `${base}..HEAD`).split('\n').filter(Boolean);

async function mergeCommitCase() {
  console.log('\n── Merge Commit으로 선행 PR 병합 ──');
  const { repo, other, svc, store, designCommit } = await setup('merge');

  // ── Start Stacked 확인 ──
  let sp = await svc.stackStartPlan(WP);
  check('선행 브랜치 후보: 선행 PR 브랜치 포함, 대상(main) 제외', sp.candidates.includes(PARENT) && !sp.candidates.includes('main'), sp.candidates.join(', '));
  sp = await svc.stackStartPlan(WP, 'main');
  check('대상·보호 브랜치는 임시 기반으로 못 고름', sp.blockers.some((b) => b.includes('임시 기반으로 쓸 수 없어요')), sp.blockers.join(' / '));
  write(repo, 'scratch.txt', 'dirty');
  sp = await svc.stackStartPlan(WP, PARENT);
  check('작업 트리가 깨끗하지 않으면 차단', sp.blockers.some((b) => b.includes('작업 트리')), sp.blockers.join(' / '));
  fs.rmSync(path.join(repo, 'scratch.txt'));
  sp = await svc.stackStartPlan(WP, PARENT);
  check(
    'Stack Anchor = 선행 브랜치 현재 해시, 선행 PR Commit 표시',
    sp.blockers.length === 0 && sp.anchor === designCommit && sp.parentRef === `origin/${PARENT}` && sp.parentCommits.length === 1 && sp.target === 'main',
    `${sp.blockers.join(' / ')} anchor=${sp.anchor?.slice(0, 7)} ref=${sp.parentRef} commits=${sp.parentCommits.length}`,
  );
  await expectError('확인한 이후 선행 브랜치가 바뀌면 거부', () => svc.startStacked(WP, PARENT, 'deadbeef'), /바뀌었어요/);
  const st = await svc.startStacked(WP, PARENT, sp.anchor!);
  check('Start Stacked: 선행 브랜치에서 작업 브랜치 생성', g(repo, 'branch', '--show-current') === BRANCH && g(repo, 'rev-parse', 'HEAD') === designCommit, st.message);
  let upstream = '';
  try {
    upstream = g(repo, 'config', `branch.${BRANCH}.merge`);
  } catch {
    /* 없음이 정상 */
  }
  check('작업 브랜치 upstream을 선행 브랜치로 잡지 않음', upstream === '', upstream);
  let snap = await svc.snapshot();
  let sv = snap.packages[0].stack;
  check(
    'Stacked 기록: 대상·임시 기반·Stack Anchor·상태',
    sv?.state === 'stacked' && sv.target === 'main' && sv.parent === PARENT && sv.anchor === designCommit && sv.commits === 0,
    JSON.stringify({ state: sv?.state, target: sv?.target, parent: sv?.parent, anchor: sv?.anchor.slice(0, 7) }),
  );
  const rp = await svc.rebasePlan(WP);
  check('Stacked 중 [최신 base 반영] 차단 (선행 Commit 섞임 방지)', rp.blockers.some((b) => b.includes('Stacked WP')), rp.blockers[0]);
  await expectError('Stacked 중 일반 Rebase 실행 차단', () => svc.rebaseStart(WP, { headHash: rp.headHash, baseHash: rp.baseHash }), /Stacked WP/);
  let tp = await svc.rebasePlan(WP, 'target');
  check('선행 PR 미병합(OPEN)이면 Rebase onto Target 차단', tp.blockers.some((b) => b.includes('Merge를 확인하지 못해') && b.includes('열려 있어요')), tp.blockers.join(' / '));
  const pr = await svc.prView(WP);
  check('Stacked 중 PR 생성 차단', pr.blockers.some((b) => b.includes('Stacked 상태')), pr.blockers[0]);

  // ── 구현 Commit은 작업 브랜치에만 ──
  write(repo, 'src/math.ts', MATH);
  const ct1 = commitCt(repo, 'CT-001', '뺄셈 함수 추가');
  await svc.push(WP);
  check('선행 PR 브랜치(원격)에 구현 Commit이 섞이지 않음', remoteHead(repo, PARENT) === designCommit && g(repo, 'rev-parse', PARENT) === designCommit);
  snap = await svc.snapshot();
  check('구현 Commit 수 = Stack Anchor 이후 1', snap.packages[0].stack?.commits === 1 && snap.packages[0].tasks[0].state === 'done');

  // ── Stack Anchor가 조상이 아니면 (앱 밖에서 브랜치 변경) ──
  const keep = g(repo, 'rev-parse', 'HEAD');
  // 앱 밖에서 이력을 바꾼 경우: Stack Anchor Commit 자체를 고쳐 쓴다 (WP 계획 파일은 남는다)
  g(repo, 'reset', '-q', '--hard', designCommit);
  g(repo, 'commit', '-q', '--amend', '-m', 'design: 앱 밖에서 수정');
  snap = await svc.snapshot();
  check('Stack Anchor가 조상이 아니면 broken 표시', snap.packages[0].stack?.state === 'broken', snap.packages[0].stack?.reason);
  const bp = await svc.rebasePlan(WP, 'parent');
  check('broken이면 Rebase 계획 차단', bp.blockers.some((b) => b.includes('조상이 아니에요')), bp.blockers[0]);
  g(repo, 'reset', '-q', '--hard', keep);

  // ── Update from Parent ──
  const design2 = otherCommit(other, PARENT, 'docs/design.md', '# 설계\n\n뺄셈 함수를 추가한다.\n\n리뷰 반영.\n', 'design: 리뷰 반영');
  await svc.fetch();
  snap = await svc.snapshot();
  check('선행 브랜치 갱신 감지 (parent-updated)', snap.packages[0].stack?.state === 'parent-updated' && snap.packages[0].stack.parentHash === design2);
  let pp = await svc.rebasePlan(WP, 'parent');
  check(
    'Update from Parent 계획: 구현 Commit만, Stack Anchor·백업 안내',
    pp.blockers.length === 0 && pp.rewrite.length === 1 && pp.rewrite[0].hash === ct1 && pp.upstream === designCommit && pp.baseHash === design2 && pp.warnings.some((w) => w.includes('wf-backup/')),
    `${pp.blockers.join(' / ')} rewrite=${pp.rewrite.map((c) => c.subject).join(', ')}`,
  );
  await expectError('계획과 Stack Anchor가 다르면 거부', () => svc.rebaseStart(WP, { headHash: pp.headHash, baseHash: pp.baseHash, upstream: 'deadbeef' }, 'parent'), /바뀌었어요/);
  let r = await svc.rebaseStart(WP, { headHash: pp.headHash, baseHash: pp.baseHash, upstream: pp.upstream }, 'parent');
  const recAfter = JSON.parse(fs.readFileSync(path.join(store, 'state.json'), 'utf8'));
  const stackRec = Object.values(recAfter.repos as Record<string, { stacks?: Record<string, { anchor: string; backups: string[] }> }>)[0].stacks![WP];
  check('Update from Parent 완료: Stack Anchor 갱신', r.status === 'done' && stackRec.anchor === design2 && g(repo, 'rev-parse', 'HEAD~1') === design2, r.message);
  check('실행 전 백업 브랜치 생성 (이전 HEAD)', !!r.backup && g(repo, 'rev-parse', r.backup!) === keep, r.backup);
  snap = await svc.snapshot();
  check('갱신 후 CT-001 완료 유지 + stacked', snap.packages[0].tasks[0].state === 'done' && snap.packages[0].stack?.state === 'stacked');
  // 재시작: 기록 유지
  const svcB = new WorkflowService(new LocalStore(store));
  snap = await svcB.openRepo(repo);
  check('앱 재시작 후 임시 기반·Stack Anchor 기억', snap.packages[0].stack?.parent === PARENT && snap.packages[0].stack.anchor === design2);
  let push = await svcB.pushPlan(WP);
  await svcB.pushRewrite(WP, push.remoteHash!, true);
  check('작업 브랜치 이력 덮어쓰기는 lease Push로 (선행 브랜치는 그대로)', remoteHead(repo, BRANCH) === g(repo, 'rev-parse', 'HEAD') && remoteHead(repo, PARENT) === design2);

  // ── 선행 PR을 Merge Commit으로 병합 ──
  g(other, 'fetch', '-q', 'origin');
  g(other, 'checkout', '-q', '-B', 'm', 'origin/main');
  g(other, 'merge', '-q', '--no-ff', '-m', `Merge pull request #1 from ${PARENT}`, `origin/${PARENT}`);
  g(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  await svcB.fetch();
  snap = await svcB.snapshot();
  check('트리 일치만으로는 Ready 아님 (선행 변경 포함)', snap.packages[0].stack?.state === 'included', `${snap.packages[0].stack?.state} ${snap.packages[0].stack?.reason}`);
  tp = await svcB.rebasePlan(WP, 'target');
  check('트리 일치 + PR OPEN이면 이동 차단', tp.blockers.some((b) => b.includes('열려 있어요') && b.includes('대신하지 않아요')), tp.blockers.join(' / '));
  mergePr(1);
  await svcB.checkPrs();
  snap = await svcB.snapshot();
  check('선행 PR MERGED 확인 → Ready to Rebase', snap.packages[0].stack?.state === 'ready' && /PR #1 MERGED/.test(snap.packages[0].stack.reason ?? ''), snap.packages[0].stack?.reason);
  tp = await svcB.rebasePlan(WP, 'target');
  check(
    'Rebase onto Target 계획: 구현 Commit 목록만 표시',
    tp.blockers.length === 0 && tp.rewrite.length === 1 && tp.rewrite[0].subject.startsWith('CT-001') && tp.baseRef === 'origin/main' && tp.warnings.some((w) => w.includes('--onto origin/main')),
    `${tp.blockers.join(' / ')} ${tp.rewrite.map((c) => c.subject).join(', ')}`,
  );
  r = await svcB.rebaseStart(WP, { headHash: tp.headHash, baseHash: tp.baseHash, upstream: tp.upstream }, 'target');
  check('Rebase onto Target 완료', r.status === 'done' && !!r.backup, r.message);
  check('origin/main 위에는 구현 Commit만', JSON.stringify(subjectsSince(repo, 'origin/main')) === JSON.stringify(['CT-001: 뺄셈 함수 추가']) && g(repo, 'rev-parse', 'HEAD~1') === g(repo, 'rev-parse', 'origin/main'), subjectsSince(repo, 'origin/main').join(' | '));
  snap = await svcB.snapshot();
  check('Stacked 종료(rebased) + CT-001 완료', snap.packages[0].stack?.state === 'rebased' && snap.packages[0].tasks[0].state === 'done' && snap.packages[0].stack.backups.length === 2);
  check('종료 후 [최신 base 반영] 차단 해제', !(await svcB.rebasePlan(WP)).blockers.some((b) => b.includes('Stacked')));
  check('종료 후 PR Stacked 차단 해제', !(await svcB.prView(WP)).blockers.some((b) => b.includes('Stacked')));
  push = await svcB.pushPlan(WP);
  await svcB.pushRewrite(WP, push.remoteHash!, true);
  check('최종 Push 후 원격 작업 브랜치 = 로컬, 선행 브랜치 그대로', remoteHead(repo, BRANCH) === g(repo, 'rev-parse', 'HEAD') && remoteHead(repo, PARENT) === design2);

  // ── ID 규칙 ──
  const wfDir = path.join(repo, '.workflow', 'changes');
  write(repo, '.workflow/changes/WP-T3ST-dup/package.yaml', `id: ${WP}\ntitle: 복제\nbranch: feat/other\n`);
  write(repo, '.workflow/changes/WP-T4ST/package.yaml', `id: WP-T4ST\ntitle: 다른 WP\nbranch: ${BRANCH}\n`);
  fs.copyFileSync(path.join(wfDir, 'WP-T3ST', 'tasks', 'CT-001.yaml'), path.join(wfDir, 'WP-T4ST', 'CT-001.tmp'));
  fs.mkdirSync(path.join(wfDir, 'WP-T4ST', 'tasks'));
  fs.renameSync(path.join(wfDir, 'WP-T4ST', 'CT-001.tmp'), path.join(wfDir, 'WP-T4ST', 'tasks', 'CT-001.yaml'));
  const errs = loadWorkflow(repo).errors;
  check('WP id 중복 검사', errs.some((e) => e.includes(`WP id '${WP}'`)), errs.join(' / '));
  check('작업 브랜치 중복 검사', errs.some((e) => e.includes(`작업 브랜치 '${BRANCH}'`)));
  check('CT id는 WP 안에서만 유일하면 됨 (다른 WP의 CT-001 허용)', !errs.some((e) => e.includes('CT-001')));
  fs.rmSync(path.join(wfDir, 'WP-T3ST-dup'), { recursive: true });
  fs.rmSync(path.join(wfDir, 'WP-T4ST'), { recursive: true });
}

async function squashCase() {
  console.log('\n── Squash로 선행 PR 병합 + 충돌 ──');
  const { repo, other, svc, designCommit } = await setup('squash');
  const sp = await svc.stackStartPlan(WP, PARENT);
  await svc.startStacked(WP, PARENT, sp.anchor!);
  write(repo, 'src/math.ts', MATH);
  commitCt(repo, 'CT-001', '뺄셈 함수 추가');
  await svc.push(WP);

  // 팀원: 선행 PR을 Squash Merge하고 원격 브랜치 삭제, main에 다른 변경도 추가
  g(other, 'fetch', '-q', 'origin');
  g(other, 'checkout', '-q', '-B', 'sq', 'origin/main');
  g(other, 'merge', '-q', '--squash', `origin/${PARENT}`);
  g(other, 'commit', '-qm', 'WP-T3ST 설계 (#1)');
  g(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main', `:refs/heads/${PARENT}`);
  otherCommit(other, 'main', 'docs/other.md', '팀원 변경\n', 'docs: 다른 변경');
  await svc.fetch();
  let snap = await svc.snapshot();
  check('Squash: 트리 일치는 "선행 변경 포함"으로만 표시', snap.packages[0].stack?.state === 'included' && /Squash/.test(snap.packages[0].stack.reason ?? ''), snap.packages[0].stack?.reason);
  check('시작할 때 선행 PR 번호를 저장', snap.packages[0].stack?.parentPr?.number === 1);
  mergePr(1);
  await svc.checkPrs();
  snap = await svc.snapshot();
  check('선행 브랜치가 지워져도 저장한 PR 번호로 MERGED 확인 → Ready', snap.packages[0].stack?.state === 'ready' && readGh().calls.some((c) => c[1] === 'view' && c[2] === '1'), snap.packages[0].stack?.reason);
  check('원격 선행 브랜치가 지워져도 Stack Anchor로 판단', snap.packages[0].stack?.parentRef === PARENT, snap.packages[0].stack?.parentRef);

  // main에서 같은 줄을 바꿔 충돌을 만든다
  const MUL = '\nexport function mul(a: number, b: number) {\n  return a * b;\n}\n';
  otherCommit(other, 'main', 'src/math.ts', `${MATH.split('\n\n')[0]}\n${MUL}`, 'feat: mul');
  let tp = await svc.rebasePlan(WP, 'target');
  check('Squash 후 계획: 구현 Commit 1개만', tp.blockers.length === 0 && tp.rewrite.length === 1, `${tp.blockers.join(' / ')} ${tp.rewrite.map((c) => c.subject)}`);
  const before = tp.headHash;
  let r = await svc.rebaseStart(WP, { headHash: tp.headHash, baseHash: tp.baseHash, upstream: tp.upstream }, 'target');
  snap = await svc.snapshot();
  check('충돌 시 멈춤 (자동 해결 없음) + Rebase Conflict 표시', r.status === 'conflict' && snap.packages[0].stack?.state === 'conflict' && snap.gitOp?.conflicts.includes('src/math.ts') === true, r.message);
  await expectError('충돌 중 CT 실행 차단', () => svc.start(WP, 'CT-002'), /Rebase가 진행 중/);
  r = await svc.rebaseAbort();
  snap = await svc.snapshot();
  check('[Rebase 취소] 후 원래 HEAD + Stacked 유지(ready)', r.status === 'aborted' && g(repo, 'rev-parse', 'HEAD') === before && snap.packages[0].stack?.state === 'ready' && snap.packages[0].stack.anchor === designCommit);

  tp = await svc.rebasePlan(WP, 'target');
  r = await svc.rebaseStart(WP, { headHash: tp.headHash, baseHash: tp.baseHash, upstream: tp.upstream }, 'target');
  // 재시작 후에도 충돌 상태 복원
  const svcB = new WorkflowService(new LocalStore(path.join(tmp, 'store-squash')));
  snap = await svcB.openRepo(repo);
  check('재시작 후 Rebase Conflict 복원', snap.packages[0].stack?.state === 'conflict');
  write(repo, 'src/math.ts', `${MATH}${MUL}`);
  g(repo, 'add', 'src/math.ts');
  r = await svcB.rebaseContinue();
  check('해결 후 [계속] 완료', r.status === 'done', r.message);
  check('Squash 후에도 origin/main 위에는 구현 Commit만', JSON.stringify(subjectsSince(repo, 'origin/main')) === JSON.stringify(['CT-001: 뺄셈 함수 추가']), subjectsSince(repo, 'origin/main').join(' | '));
  check('선행 브랜치의 원래 Commit은 이력에 없음 (Squash 결과만)', (() => {
    try {
      g(repo, 'merge-base', '--is-ancestor', designCommit, 'HEAD');
      return false;
    } catch {
      return true;
    }
  })());
  snap = await svcB.snapshot();
  check('Squash 경로도 Stacked 종료 + CT-001 완료', snap.packages[0].stack?.state === 'rebased' && snap.packages[0].tasks[0].state === 'done');
  check('설계 문서·구현이 모두 반영', fs.readFileSync(path.join(repo, 'docs/design.md'), 'utf8').includes('설계') && fs.readFileSync(path.join(repo, 'src/math.ts'), 'utf8').includes('sub('));
}

/** 팀원이 선행 PR을 Merge Commit으로 main에 합친다. */
const mergeParentIntoMain = (other: string) => {
  g(other, 'fetch', '-q', 'origin');
  g(other, 'checkout', '-q', '-B', `m-${Date.now()}`, 'origin/main');
  g(other, 'merge', '-q', '--no-ff', '-m', `Merge pull request #1 from ${PARENT}`, `origin/${PARENT}`);
  g(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
};
/** 같은 변경을 trailer 없이 다른 브랜치에 넣는다 (팀원이 손으로 옮긴 것처럼). 코드는 같아도 완료 근거는 아니다. */
const portWithoutTrailer = (other: string, ref: string, hash: string, message: string) => {
  g(other, 'fetch', '-q', 'origin');
  g(other, 'checkout', '-q', '-B', `port-${Date.now()}`, `origin/${ref}`);
  g(other, 'cherry-pick', '-n', hash);
  g(other, 'commit', '-qm', message);
  g(other, 'push', '-q', 'origin', `HEAD:refs/heads/${ref}`);
};

async function parentPrCases() {
  console.log('\n── 선행 PR Merge 근거 (트리 일치와 구분) ──');
  const { repo, other, svc, store } = await setup('prcheck');
  const sp = await svc.stackStartPlan(WP, PARENT);
  await svc.startStacked(WP, PARENT, sp.anchor!);
  write(repo, 'src/math.ts', MATH);
  commitCt(repo, 'CT-001', '뺄셈 함수 추가');
  mergeParentIntoMain(other); // 이후 모든 경우에 트리는 일치한다
  const blocked = async (name: string, arrange: () => void, re: RegExp) => {
    arrange();
    const tp = await svc.rebasePlan(WP, 'target');
    check(name, tp.blockers.some((b) => re.test(b)), tp.blockers.join(' / '));
  };
  await blocked('관계없는 PR(다른 head)이면 차단', () => editGh((st) => (st.prs[0] = parentPr(1, { head: 'feature/other', state: 'MERGED' }))), /브랜치\(feature\/other\)가 선행 브랜치/);
  await blocked('base가 최종 대상과 다르면 차단', () => editGh((st) => (st.prs[0] = parentPr(1, { base: 'develop', state: 'MERGED' }))), /base\(develop\)/);
  await blocked('Draft PR이면 차단', () => editGh((st) => (st.prs[0] = parentPr(1, { isDraft: true }))), /열려 있어요 \(Draft\)/);
  await blocked('병합 없이 닫힌 PR이면 차단', () => editGh((st) => (st.prs[0] = parentPr(1, { state: 'CLOSED' }))), /병합 없이 닫혔어요/);
  editGh((st) => (st.prs[0] = parentPr(1, { state: 'MERGED' })));
  let tp = await svc.rebasePlan(WP, 'target');
  check('MERGED + 선행 브랜치·base 일치일 때만 허용', tp.blockers.length === 0 && tp.warnings.some((w) => w.includes('PR #1 MERGED')), tp.blockers.join(' / '));
  await blocked('인증 실패면 차단', () => editGh((st) => (st.fail = 'HTTP 401: Bad credentials (https://api.github.com/graphql)')), /401/);
  await blocked('네트워크 실패면 차단', () => editGh((st) => (st.fail = 'error connecting to api.github.com')), /error connecting/);
  const st = JSON.parse(fs.readFileSync(path.join(store, 'state.json'), 'utf8'));
  const pp = (Object.values(st.repos)[0] as { stacks: Record<string, { parentPr: { state: string; error?: string } }> }).stacks[WP].parentPr;
  check('실패해도 이전 확인 기록(MERGED)은 유지 + 오류는 별도', pp.state === 'MERGED' && /error connecting/.test(pp.error ?? ''), JSON.stringify(pp));
  editGh((s) => delete s.fail);
  process.env.WF_GH_REPO = 'other/repo';
  tp = await svc.rebasePlan(WP, 'target');
  check('연결한 PR의 저장소와 지금 원격 저장소가 다르면 차단', tp.blockers.some((b) => /저장소인데 지금 원격은 other\/repo/.test(b)), tp.blockers.join(' / '));
  process.env.WF_GH_REPO = 'test/repo';

  // 선행 PR 번호를 아직 연결하지 못한 경우: 검색 결과가 0개·여러 개면 자동으로 고르지 않는다
  const s2 = await setup('prsearch', []);
  const sp2 = await s2.svc.stackStartPlan(WP, PARENT);
  await s2.svc.startStacked(WP, PARENT, sp2.anchor!);
  write(s2.repo, 'src/math.ts', MATH);
  commitCt(s2.repo, 'CT-001', '뺄셈 함수 추가');
  mergeParentIntoMain(s2.other);
  tp = await s2.svc.rebasePlan(WP, 'target');
  check('선행 PR을 찾지 못하면 트리가 일치해도 차단', tp.blockers.some((b) => /PR을 찾지 못했어요/.test(b) && /대신하지 않아요/.test(b)), tp.blockers.join(' / '));
  editGh((s) => (s.prs = [parentPr(4, { state: 'MERGED' }), parentPr(5, { state: 'MERGED' })]));
  tp = await s2.svc.rebasePlan(WP, 'target');
  check('선행 PR 후보가 여러 개면 자동으로 고르지 않음', tp.blockers.some((b) => /2개\(#4, #5\)/.test(b)), tp.blockers.join(' / '));
  editGh((s) => (s.prs = [parentPr(4, { state: 'MERGED', base: 'develop' }), parentPr(5, { state: 'MERGED' })]));
  tp = await s2.svc.rebasePlan(WP, 'target');
  check('base가 최종 대상인 PR이 하나면 그 번호로 연결·허용', tp.blockers.length === 0 && tp.warnings.some((w) => w.includes('PR #5 MERGED')), tp.blockers.join(' / '));
}

async function lostCases() {
  console.log('\n── Stacked Rebase의 완료 기록 보호 (중복 변경으로 CT Commit 생략) ──');
  const LOST = /확인 필요 상태예요: Rebase 후 완료 기록을 찾지 못함/;
  const README_CT2 = '# 테스트 저장소\n\n- sub(3, 1)\n';
  /** Stacked 시작 + CT-001(sub 추가) Commit + Push. withCt2면 README를 바꾸는 CT-002도 Commit한다. */
  const prep = async (name: string, withCt2 = false) => {
    const s = await setup(name);
    const sp = await s.svc.stackStartPlan(WP, PARENT);
    await s.svc.startStacked(WP, PARENT, sp.anchor!);
    write(s.repo, 'src/math.ts', MATH);
    const ct1 = commitCt(s.repo, 'CT-001', '뺄셈 함수 추가');
    if (withCt2) {
      write(s.repo, 'docs/README.md', README_CT2);
      commitCt(s.repo, 'CT-002', 'README에 사용법 추가');
    }
    await s.svc.push(WP);
    return { ...s, ct1 };
  };
  const stateOf = async (svc: WorkflowService) => (await svc.snapshot()).packages[0].tasks.map((t) => `${t.id}:${t.state}`).join(' ');
  /** 선행 PR 병합 + CT-001과 같은 변경(trailer 없음)을 main에 + (충돌용) README 같은 줄 변경 → 선행 PR MERGED */
  const arrangeTarget = async (s: Awaited<ReturnType<typeof prep>>, conflict: boolean) => {
    mergeParentIntoMain(s.other);
    portWithoutTrailer(s.other, 'main', s.ct1, 'sub 함수 반영 (손으로 옮김)');
    if (conflict) otherCommit(s.other, 'main', 'docs/README.md', '# 테스트 저장소\n\n팀원이 쓴 문단.\n', 'docs: 팀원 변경');
    mergePr(1);
    await s.svc.fetch();
  };

  // ── Update from Parent ──
  {
    const s = await prep('lost-parent');
    portWithoutTrailer(s.other, PARENT, s.ct1, 'design: 뺄셈 함수도 함께 (손으로 옮김)');
    await s.svc.fetch();
    const pp = await s.svc.rebasePlan(WP, 'parent');
    check('[Update from Parent] 생략될 CT-001을 확인 필요로 경고', pp.warnings.some((w) => w.startsWith('CT-001') && w.includes('생략') && w.includes("'확인 필요'")), pp.warnings.find((w) => w.includes('생략')));
    const r = await s.svc.rebaseStart(WP, { headHash: pp.headHash, baseHash: pp.baseHash, upstream: pp.upstream }, 'parent');
    const snap = await s.svc.snapshot();
    const t1 = snap.packages[0].tasks[0];
    check('[Update from Parent] 근거가 사라진 CT-001 → 확인 필요', r.status === 'done' && t1.state === 'unverified' && t1.lost?.hash === s.ct1, await stateOf(s.svc));
    await expectError('[Update from Parent] 해당 CT 실행 차단', () => s.svc.start(WP, 'CT-001'), LOST);
    await expectError('[Update from Parent] 후속 CT 실행 차단', () => s.svc.start(WP, 'CT-002'), /앞선 작업 CT-001가 확인 필요/);
    await expectError('[Update from Parent] 후속 CT 수정 요청 차단', () => s.svc.revise(WP, 'CT-002', { text: 'x', attachFailureLog: false, allowPaths: [] }), /앞선 작업 CT-001가 확인 필요/);
    await expectError('[Update from Parent] 해당 CT Commit 차단', () => s.svc.commit(WP, 'CT-001', { reviewed: '', subject: '', approveOutOfScope: false, approveProtected: false, ackBinary: false, manualChecked: [] }), LOST);
    const svcB = new WorkflowService(new LocalStore(s.store));
    await svcB.openRepo(s.repo);
    check('[Update from Parent] 앱 재시작 후에도 확인 필요 유지', (await stateOf(svcB)).startsWith('CT-001:unverified'));
    check('[Update from Parent] 확인 필요가 남아 있으면 다음 Stacked Rebase 차단', (await svcB.rebasePlan(WP, 'parent')).blockers.some((b) => b.includes('완료 기록을 찾지 못한 CT')));
  }

  // ── Rebase onto Target ──
  {
    const s = await prep('lost-target');
    await arrangeTarget(s, false);
    const tp = await s.svc.rebasePlan(WP, 'target');
    check('[Rebase onto Target] 생략될 CT-001을 확인 필요로 경고', tp.blockers.length === 0 && tp.warnings.some((w) => w.startsWith('CT-001') && w.includes("'확인 필요'")), tp.blockers.join(' / ') || tp.warnings.find((w) => w.includes('생략')));
    const r = await s.svc.rebaseStart(WP, { headHash: tp.headHash, baseHash: tp.baseHash, upstream: tp.upstream }, 'target');
    const snap = await s.svc.snapshot();
    check('[Rebase onto Target] CT-001 확인 필요 + Stacked 종료', r.status === 'done' && snap.packages[0].tasks[0].state === 'unverified' && snap.packages[0].stack?.state === 'rebased', await stateOf(s.svc));
    check('[Rebase onto Target] 미병합 WP이므로 PR Merge 완료 정책과 섞이지 않음', !snap.packages[0].merged && snap.packages[0].tasks[0].state !== 'merged');
    await expectError('[Rebase onto Target] 후속 CT 실행 차단', () => s.svc.start(WP, 'CT-002'), /앞선 작업 CT-001가 확인 필요/);
    const svcB = new WorkflowService(new LocalStore(s.store));
    await svcB.openRepo(s.repo);
    check('[Rebase onto Target] 앱 재시작 후에도 유지', (await stateOf(svcB)).startsWith('CT-001:unverified'));
  }

  // ── 충돌 후 [계속] ──
  {
    const s = await prep('lost-continue', true);
    await arrangeTarget(s, true);
    const tp = await s.svc.rebasePlan(WP, 'target');
    let r = await s.svc.rebaseStart(WP, { headHash: tp.headHash, baseHash: tp.baseHash, upstream: tp.upstream }, 'target');
    check('[충돌 후 계속] CT-002에서 충돌', r.status === 'conflict' && r.state?.conflicts.includes('docs/README.md') === true, r.message);
    write(s.repo, 'docs/README.md', '# 테스트 저장소\n\n팀원이 쓴 문단.\n\n- sub(3, 1)\n');
    g(s.repo, 'add', 'docs/README.md');
    r = await s.svc.rebaseContinue();
    check('[충돌 후 계속] 완료 후 CT-001 확인 필요, CT-002 커밋 완료', r.status === 'done' && (await stateOf(s.svc)) === 'CT-001:unverified CT-002:done', await stateOf(s.svc));
  }

  // ── 충돌 중 앱 재시작 후 [계속] ──
  {
    const s = await prep('lost-restart', true);
    await arrangeTarget(s, true);
    const tp = await s.svc.rebasePlan(WP, 'target');
    await s.svc.rebaseStart(WP, { headHash: tp.headHash, baseHash: tp.baseHash, upstream: tp.upstream }, 'target');
    const svcB = new WorkflowService(new LocalStore(s.store));
    const snap = await svcB.openRepo(s.repo);
    check('[재시작 후 계속] 재시작 후 Rebase Conflict 복원', snap.packages[0].stack?.state === 'conflict');
    write(s.repo, 'docs/README.md', '# 테스트 저장소\n\n팀원이 쓴 문단.\n\n- sub(3, 1)\n');
    g(s.repo, 'add', 'docs/README.md');
    const r = await svcB.rebaseContinue();
    check('[재시작 후 계속] CT-001 확인 필요 (재시작 전 기록 사용)', r.status === 'done' && (await stateOf(svcB)) === 'CT-001:unverified CT-002:done', await stateOf(svcB));
  }

  // ── 외부에서 Abort / Continue 한 뒤 앱 새로고침 ──
  {
    const s = await prep('lost-external', true);
    await arrangeTarget(s, true);
    let tp = await s.svc.rebasePlan(WP, 'target');
    const before = tp.headHash;
    await s.svc.rebaseStart(WP, { headHash: tp.headHash, baseHash: tp.baseHash, upstream: tp.upstream }, 'target');
    execFileSync('git', ['rebase', '--abort'], { cwd: s.repo, stdio: 'ignore' });
    let snap = await s.svc.snapshot();
    check(
      '[외부 Abort] 새로고침 후 원래 상태: 확인 필요 없음, Stacked 유지',
      g(s.repo, 'rev-parse', 'HEAD') === before && (await stateOf(s.svc)) === 'CT-001:done CT-002:done' && snap.packages[0].stack?.state === 'ready' && !snap.gitOp,
      `${await stateOf(s.svc)} ${snap.packages[0].stack?.state}`,
    );
    tp = await s.svc.rebasePlan(WP, 'target');
    await s.svc.rebaseStart(WP, { headHash: tp.headHash, baseHash: tp.baseHash, upstream: tp.upstream }, 'target');
    write(s.repo, 'docs/README.md', '# 테스트 저장소\n\n팀원이 쓴 문단.\n\n- sub(3, 1)\n');
    g(s.repo, 'add', 'docs/README.md');
    execFileSync('git', ['rebase', '--continue'], { cwd: s.repo, stdio: 'ignore', env: { ...process.env, GIT_EDITOR: 'true' } });
    const svcB = new WorkflowService(new LocalStore(s.store));
    snap = await svcB.openRepo(s.repo);
    check(
      '[외부 Continue] 새로고침 후 CT-001 확인 필요 + Stacked 종료 기록',
      (await stateOf(svcB)) === 'CT-001:unverified CT-002:done' && snap.packages[0].stack?.state === 'rebased',
      `${await stateOf(svcB)} ${snap.packages[0].stack?.state}`,
    );
    await expectError('[외부 Continue] 해당 CT 실행 차단', () => svcB.start(WP, 'CT-001'), LOST);
  }
}

async function main() {
  await mergeCommitCase();
  await squashCase();
  await parentPrCases();
  await lostCases();
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 통과`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
