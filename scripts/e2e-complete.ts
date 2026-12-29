// 완료 작업 정리 E2E: CT 커밋 완료와 WP 완료(PR Merge 확인)를 구분하는지 확인한다.
// Claude는 쓰지 않고 trailer Commit을 직접 만든다. gh는 scripts/fake-gh.js (실제 GitHub 변경 없음).
// 사용: npm run e2e:complete
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickLinked } from '../src/core/prlink.js';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';
import { PACKAGE_SCOPE, type VerifyEventMessage } from '../src/shared/types.js';

const projectRoot = path.resolve(__dirname, '../../..');
// 자동 테스트: 실제(유료) Claude를 쓰지 않는다. fake 설정이 빠지면 실제 Claude로 넘어가지 않고 실패한다.
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE ??= path.join(projectRoot, 'scripts', 'fake-claude.js');
const WP = 'WP-T3ST';
const BRANCH = 'feat/wp-t3st-math-utils';
const MANUAL_PR = 'README 미리보기에서 예시가 보기 좋게 표시된다';
const results: { name: string; ok: boolean; detail?: string }[] = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-complete-'));
const ghState = path.join(tmp, 'fake-gh.json');
process.env.WF_GH_EXE = path.join(projectRoot, 'scripts', 'fake-gh.js');
process.env.FAKE_GH_STATE = ghState;
process.env.WF_GH_REPO = 'test/repo';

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
const write = (cwd: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), text, 'utf8');
};
const readGh = () => JSON.parse(fs.readFileSync(ghState, 'utf8')) as { prs: Record<string, unknown>[]; calls: string[][]; fail?: string };
const editGh = (fn: (s: ReturnType<typeof readGh>) => void) => {
  const s = readGh();
  fn(s);
  fs.writeFileSync(ghState, JSON.stringify(s, null, 2));
};
const commitCt = (repo: string, ct: string, title: string) => {
  const msg = path.join(tmp, `msg-${ct}-${Date.now()}.txt`);
  fs.writeFileSync(msg, `${ct}: ${title}\n\nWorkflow-Package: ${WP}\nWorkflow-Task: ${ct}\n`);
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-F', msg);
};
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

async function main() {
  fs.writeFileSync(ghState, JSON.stringify({ prs: [], calls: [] }));
  const repo = path.join(projectRoot, '.sandbox', 'complete-repo');
  const other = `${repo}-other`;
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  fs.rmSync(other, { recursive: true, force: true });
  g(path.dirname(other), 'clone', '-q', `${repo}.origin.git`, other);
  for (const [k, v] of [['user.email', 'teammate@example.invalid'], ['user.name', 'teammate'], ['core.autocrlf', 'false']]) g(other, 'config', k, v);
  const initCommit = g(repo, 'rev-parse', 'HEAD');
  const store = path.join(tmp, 'store');
  let svc = new WorkflowService(new LocalStore(store));
  await svc.openRepo(repo);
  await svc.startPackage(WP);

  // ── CT 커밋 완료 (trailer) ──
  write(repo, 'src/math.ts', 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
  write(repo, 'src/strings.ts', 'export function shout(s: string) {\n  return s.toUpperCase() + "!";\n}\n');
  commitCt(repo, 'CT-001', '뺄셈 함수와 문자열 유틸 추가');
  let snap = await svc.snapshot();
  let p = snap.packages[0];
  check('CT 순서는 파일 순서 그대로 (표시만 묶음)', p.tasks.map((t) => t.id).join(',') === 'CT-001,CT-002');
  check('CT-001 커밋 완료, CT-002 다음 작업', p.tasks[0].state === 'done' && p.tasks[1].state === 'next' && !p.merged);
  write(repo, 'docs/README.md', '# 테스트 저장소\n\n- add(1, 2)\n- sub(3, 1)\n- shout("hi")\n');
  commitCt(repo, 'CT-002', 'README에 사용법 추가');
  await svc.push(WP);
  snap = await svc.snapshot();
  p = snap.packages[0];
  check('CT 전체 커밋 완료·Push만으로는 WP 완료 아님', p.allDone && !p.merged && snap.completed.length === 0 && !p.pr);

  // ── PR 생성 (Draft) → Merge 대기 ──
  const vw = waitVerify(svc);
  await svc.verify(WP, PACKAGE_SCOPE);
  await vw;
  const pv = await svc.prView(WP);
  check('PR 준비 완료', pv.ready, pv.blockers.join(' / '));
  await svc.createPr(WP, { title: pv.title, body: pv.body, draft: true, manualChecked: [MANUAL_PR] });
  snap = await svc.snapshot();
  p = snap.packages[0];
  check('앱이 만든 PR은 번호로 연결 + Draft·Merge 대기', p.pr?.state === 'draft' && p.pr.number === 1 && !p.merged && snap.completed.length === 0, JSON.stringify(p.pr));
  editGh((s) => (s.prs[0].isDraft = false));
  let r = await svc.checkPrs();
  snap = await svc.snapshot();
  check('Draft 해제 → OPEN (Merge 대기)', r.errors === 0 && snap.packages[0].pr?.state === 'open' && !!snap.packages[0].pr?.checkedAt);
  const callsBefore = readGh().calls.length;
  const [a, b] = [svc.checkPrs(), svc.checkPrs()];
  check('동시 조회는 하나로 합침', a === b);
  await a;
  check('합친 조회는 gh를 한 번만 부름', readGh().calls.length - callsBefore === 1, `${readGh().calls.length - callsBefore}회`);

  // ── 조회 실패: 이전 기록 유지, 완료로 오판하지 않음 ──
  const checkedBefore = (await svc.snapshot()).packages[0].pr?.checkedAt;
  editGh((s) => (s.fail = 'error connecting to api.github.com'));
  r = await svc.checkPrs();
  snap = await svc.snapshot();
  p = snap.packages[0];
  check(
    '네트워크 실패: 이전 상태(OPEN)·확인 시각 유지 + 이번 실패 별도 표시',
    r.errors === 1 && p.pr?.state === 'open' && p.pr.checkedAt === checkedBefore && /api.github.com/.test(p.pr.error ?? '') && !p.merged,
    JSON.stringify({ state: p.pr?.state, error: p.pr?.error }),
  );
  editGh((s) => delete s.fail);

  // ── 병합 없이 닫힘 ──
  editGh((s) => {
    s.prs[0].state = 'CLOSED';
    s.prs[0].closedAt = '2026-10-21T01:00:00Z';
  });
  await svc.checkPrs();
  snap = await svc.snapshot();
  check('CLOSED 미병합: "병합 없이 닫힘", 완료 아님', snap.packages[0].pr?.state === 'closed' && !snap.packages[0].merged && snap.completed.length === 0 && !snap.packages[0].pr?.error);

  // ── Merge 확인 → WP 완료 ──
  // 팀원이 GitHub에서 Squash Merge한 것처럼: main에 Squash Commit(메시지에 trailer 없음), 작업 브랜치 삭제
  g(other, 'fetch', '-q', 'origin');
  g(other, 'checkout', '-q', '-B', 'sq', 'origin/main');
  g(other, 'merge', '-q', '--squash', `origin/${BRANCH}`);
  g(other, 'commit', '-qm', '수학 유틸 정리 (#1)');
  g(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main', `:refs/heads/${BRANCH}`);
  editGh((s) => {
    s.prs[0].state = 'MERGED';
    s.prs[0].mergedAt = '2026-10-21T02:00:00Z';
    s.prs[0].closedAt = '2026-10-21T02:00:00Z';
  });
  await svc.checkPrs();
  snap = await svc.snapshot();
  p = snap.packages[0];
  check('MERGED 확인 → WP 완료 + 완료 WP 목록', p.merged && p.pr?.state === 'merged' && snap.completed.length === 1 && snap.completed[0].pr.mergedAt === '2026-10-21T02:00:00Z');
  await expectError('완료 WP는 CT 실행 차단', () => svc.start(WP, 'CT-001'), /Merge돼 완료된 WP/);
  await expectError('완료 WP는 Commit 차단', () => svc.commit(WP, 'CT-001', { reviewed: '', subject: '', approveOutOfScope: false, approveProtected: false, ackBinary: false, manualChecked: [] }), /Merge돼 완료된 WP/);
  check('완료 WP는 Rebase 계획 차단', (await svc.rebasePlan(WP)).blockers.some((x) => x.includes('Merge돼 완료된 WP')));
  check('완료 WP는 PR 생성 차단', (await svc.prView(WP)).blockers.some((x) => x.includes('Merge돼 완료된 WP')));

  // main으로 옮기고 로컬 작업 브랜치도 지운다 → CT trailer는 어디에도 없다 (Squash)
  g(repo, 'switch', '-q', 'main');
  g(repo, 'pull', '-q', '--ff-only', 'origin', 'main');
  g(repo, 'branch', '-q', '-D', BRANCH);
  snap = await svc.snapshot();
  p = snap.packages[0];
  check(
    'Squash 후 trailer가 없어도 Merge된 WP의 CT는 next·pending이 아님',
    !!p && p.merged && p.tasks.every((t) => t.state === 'merged' || t.state === 'done'),
    p?.tasks.map((t) => `${t.id}:${t.state}`).join(' '),
  );
  await expectError('완료 WP는 작업 시작(브랜치 재생성) 차단', () => svc.startPackage(WP), /Merge돼 완료된 WP/);
  check('완료 WP는 Start Stacked 차단', (await svc.stackStartPlan(WP)).blockers.some((x) => x.includes('Merge돼 완료된 WP')));

  // Merge는 되돌릴 수 없어 다시 조회하지 않는다. 조회 실패가 나도 완료가 유지된다.
  editGh((s) => (s.fail = 'HTTP 401: Bad credentials'));
  await svc.checkPrs();
  snap = await svc.snapshot();
  check('인증 실패해도 Merge 확인 기록 유지', snap.packages[0].merged && snap.completed.length === 1 && !snap.completed[0].pr.error);
  editGh((s) => delete s.fail);

  // ── 재시작 후 복원 ──
  svc = new WorkflowService(new LocalStore(store));
  snap = await svc.openRepo(repo);
  check('재시작 후 PR 연결·확인 기록·완료 복원', snap.packages[0].merged && snap.completed[0]?.pr.number === 1 && !!snap.completed[0].pr.checkedAt);

  // ── 계획 파일이 없는 브랜치로 전환 ──
  g(repo, 'switch', '-q', '-c', 'old-work', initCommit);
  snap = await svc.snapshot();
  const c = snap.completed.find((x) => x.id === WP);
  check(
    '계획이 없는 브랜치에서도 완료 요약·PR 링크 유지 (CT 내용은 만들지 않음)',
    snap.packages.length === 0 && !!c && !c.inPlan && c.pr.url === 'https://github.example/test/repo/pull/1' && c.title === '수학 유틸 정리',
    JSON.stringify(c),
  );
  g(repo, 'switch', '-q', 'main');

  // ── 연결 규칙 (브랜치 이름만으로 연결하지 않음) ──
  const cand = (n: number, body: string, base = 'main') => ({ number: n, url: `u${n}`, state: 'OPEN' as const, isDraft: false, title: 't', headRefName: BRANCH, baseRefName: base, body });
  check('WP 표시 없는 PR은 연결 안 함', !pickLinked([cand(1, '아무 본문')], WP, BRANCH, 'main').link);
  check('base가 다르면 연결 안 함', !pickLinked([cand(1, `x\n\nWorkflow-Package: ${WP}`, 'dev')], WP, BRANCH, 'main').link);
  check('WP 표시 PR이 여럿이면 모호 → 자동 판정 안 함', !!pickLinked([cand(1, `Workflow-Package: ${WP}`), cand(2, `Workflow-Package: ${WP}`)], WP, BRANCH, 'main').ambiguous);
  check('정확히 하나면 연결', pickLinked([cand(1, '다른 PR'), cand(3, `본문\n\nWorkflow-Package: ${WP}`)], WP, BRANCH, 'main').link?.number === 3);
  check('다른 WP 표시는 연결 안 함', !pickLinked([cand(1, 'Workflow-Package: WP-T3STX')], WP, BRANCH, 'main').link);

  // 서비스 경로: 앱 밖에서 만든(표시 없는) PR → 모호 안내, 표시를 넣으면 검색으로 연결
  const repo2 = path.join(projectRoot, '.sandbox', 'complete-repo2');
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo2, '--force'], { stdio: 'ignore' });
  fs.writeFileSync(ghState, JSON.stringify({ prs: [], calls: [] }));
  const svc2 = new WorkflowService(new LocalStore(path.join(tmp, 'store2')));
  await svc2.openRepo(repo2);
  await svc2.startPackage(WP);
  g(repo2, 'push', '-q', '-u', 'origin', BRANCH);
  editGh((s) => s.prs.push({ number: 7, url: 'https://github.example/test/repo/pull/7', state: 'MERGED', isDraft: false, title: '손으로 만든 PR', head: BRANCH, base: 'main', body: '설명만 있음', mergedAt: '2026-10-21T03:00:00Z' }));
  await svc2.checkPrs();
  let s2 = await svc2.snapshot();
  check('표시 없는 PR은 Merge돼 있어도 완료로 판정하지 않고 안내', s2.packages[0].pr?.state === 'ambiguous' && !s2.packages[0].merged && /Workflow-Package/.test(s2.packages[0].pr.note ?? ''), s2.packages[0].pr?.note);
  editGh((s) => (s.prs[0].body = `설명\n\nWorkflow-Package: ${WP}\n`));
  await svc2.checkPrs();
  s2 = await svc2.snapshot();
  check('본문에 WP 표시를 넣으면 검색으로 연결 → Merge 확인', s2.packages[0].pr?.state === 'merged' && s2.packages[0].pr.number === 7 && s2.packages[0].merged);

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 통과`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
