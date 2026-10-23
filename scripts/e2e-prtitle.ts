// PR 제목 규칙 E2E: 대상 저장소의 .workflow/project.yaml pr_title로 WP 전체 요약 제목을 만들고, PR 생성 직전에 검사한다.
// Claude는 쓰지 않고(제목 생성에도 쓰지 않음) trailer Commit을 직접 만든다. gh는 scripts/fake-gh.js (실제 GitHub 변경 없음).
// 사용: npm run e2e:prtitle
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';
import { loadWorkflow } from '../src/core/workflow.js';
import { checkPrTitle, CONVENTIONAL_TYPES } from '../src/shared/prtitle.js';
import { PACKAGE_SCOPE, type VerifyEventMessage } from '../src/shared/types.js';

const projectRoot = path.resolve(__dirname, '../../..');
// 자동 테스트: 실제(유료) Claude를 쓰지 않는다. fake 설정이 빠지면 실제 Claude로 넘어가지 않고 실패한다.
process.env.WF_TEST = '1';
const WP = 'WP-T3ST';
const BRANCH = 'feat/wp-t3st-math-utils';
const MANUAL_PR = 'README 미리보기에서 예시가 보기 좋게 표시된다';
const results: { name: string; ok: boolean; detail?: string }[] = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-prtitle-'));
const ghState = path.join(tmp, 'fake-gh.json');
process.env.WF_GH_EXE = path.join(projectRoot, 'scripts', 'fake-gh.js');
process.env.FAKE_GH_STATE = ghState;
process.env.WF_GH_REPO = 'test/repo';
process.env.WF_CLAUDE_EXE ??= path.join(projectRoot, 'scripts', 'fake-claude.js');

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
const commitCt = (repo: string, ct: string, title: string) => {
  const msg = path.join(tmp, `msg-${ct}.txt`);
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
const pr = (svc: WorkflowService, title: string) => svc.createPr(WP, { title, body: '본문', draft: false, manualChecked: [MANUAL_PR] });

async function main() {
  fs.writeFileSync(ghState, JSON.stringify({ prs: [], calls: [] }));
  const repo = path.join(projectRoot, '.sandbox', 'prtitle-repo');
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  // 대상 저장소의 단서: commitlint 설정과 Conventional 형식 Commit (규칙으로 자동 적용하면 안 됨)
  write(repo, 'commitlint.config.js', "export default { extends: ['@commitlint/config-conventional'] };\n");
  g(repo, 'add', 'commitlint.config.js');
  g(repo, 'commit', '-qm', 'chore: commitlint 설정');
  g(repo, 'push', '-q', 'origin', 'main');
  const svc = new WorkflowService(new LocalStore(path.join(tmp, 'store')));
  await svc.openRepo(repo);
  await svc.startPackage(WP);
  write(repo, 'src/math.ts', 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
  write(repo, 'src/strings.ts', 'export function shout(s: string) {\n  return s.toUpperCase() + "!";\n}\n');
  commitCt(repo, 'CT-001', '뺄셈 함수와 문자열 유틸 추가');
  write(repo, 'docs/README.md', '# 테스트 저장소\n\n- add(1, 2)\n- sub(3, 1)\n- shout("hi")\n');
  commitCt(repo, 'CT-002', 'README에 사용법 추가');
  await svc.push(WP);
  const ctSubjects = g(repo, 'log', '--format=%s', 'origin/main..HEAD');
  const vw = waitVerify(svc);
  await svc.verify(WP, PACKAGE_SCOPE);
  await vw;

  // ── 규칙 미설정: 단서는 보여 주되 형식을 정하지 않는다 ──
  let pv = await svc.prView(WP);
  const bodyBefore = pv.body;
  check('PR 준비 완료', pv.ready, pv.blockers.join(' / '));
  check('규칙 미설정: 제목은 WP 요약 그대로 (Conventional로 임의 확정 안 함)', !pv.titleRule && pv.title === '수학 유틸 정리', pv.title);
  check('규칙 미설정: 안내 문구', /정해져 있지 않아/.test(pv.titleNote ?? ''), pv.titleNote);
  check('규칙 미설정: commitlint 설정·Commit 형식은 참고 단서로만', pv.titleHints.some((h) => h.includes('commitlint.config.js')) && pv.titleHints.some((h) => /Conventional Commits 형식/.test(h)), pv.titleHints.join(' / '));
  check('PR 본문에 WP trailer 유지', bodyBefore.includes(`Workflow-Package: ${WP}`));

  // ── 대상 저장소 규칙: Conventional Commits (scope 제한) + WP의 type·scope ──
  const projectFile = path.join(repo, '.workflow', 'project.yaml');
  const pkgFile = path.join(repo, '.workflow', 'changes', WP, 'package.yaml');
  const projectBase = fs.readFileSync(projectFile, 'utf8');
  const pkgBase = fs.readFileSync(pkgFile, 'utf8');
  fs.writeFileSync(projectFile, `${projectBase}pr_title:\n  style: conventional\n  scopes: [math, docs]\n`);
  fs.writeFileSync(pkgFile, `${pkgBase}pr_type: feat\npr_scope: math\n`);
  g(repo, 'add', '-A');
  g(repo, 'commit', '-qm', 'wf: PR 제목 규칙 설정');
  await svc.push(WP);
  const vw2 = waitVerify(svc);
  await svc.verify(WP, PACKAGE_SCOPE);
  await vw2;
  pv = await svc.prView(WP);
  check('규칙 있음: WP 전체 요약으로 Conventional 제목 초안', pv.title === 'feat(math): 수학 유틸 정리' && pv.titleRule?.style === 'conventional' && !pv.titleNote, pv.title);
  check('PR 본문은 규칙과 무관하게 그대로', pv.body === bodyBefore);
  await expectError('형식이 아니면 PR 생성 직전에 거부 + 이유', () => pr(svc, '수학 유틸 정리'), /Conventional Commits 형식.*type\(scope\): 요약/);
  await expectError('허용되지 않는 type 거부', () => pr(svc, 'feature(math): 수학 유틸 정리'), /type 'feature'는 허용되지 않아요/);
  await expectError('허용되지 않는 scope 거부', () => pr(svc, 'feat(ui): 수학 유틸 정리'), /scope 'ui'는 허용되지 않아요/);
  check('거부된 시도는 gh pr create를 부르지 않음', !JSON.parse(fs.readFileSync(ghState, 'utf8')).calls.some((c: string[]) => c[1] === 'create'));

  // ── type이 정해지지 않으면 임의로 정하지 않음 ──
  fs.writeFileSync(pkgFile, pkgBase);
  g(repo, 'add', '-A');
  g(repo, 'commit', '-qm', 'wf: pr_type 제거');
  await svc.push(WP);
  const vw3 = waitVerify(svc);
  await svc.verify(WP, PACKAGE_SCOPE);
  await vw3;
  pv = await svc.prView(WP);
  check('type 미정: 초안은 요약 그대로 + pr_type 안내 (임의 type 없음)', pv.title === '수학 유틸 정리' && /pr_type/.test(pv.titleNote ?? ''), pv.titleNote);
  await expectError('type 미정 초안 그대로는 생성 거부', () => pr(svc, pv.title), /Conventional Commits 형식/);

  // ── 지원하지 않는 형식은 .workflow 오류 ──
  fs.writeFileSync(projectFile, `${projectBase}pr_title: angular\n`);
  const errs = loadWorkflow(repo).errors;
  check('지원하지 않는 pr_title 형식은 .workflow 오류로 안내', errs.some((e) => /pr_title\.style 'angular'는 지원하지 않아요/.test(e)), errs.join(' / '));
  g(repo, 'checkout', '--', '.workflow/project.yaml');

  // ── 사용자가 고친 최종 제목으로 생성 ──
  await pr(svc, 'feat(math): 뺄셈·문자열 유틸과 사용법 추가');
  const created = JSON.parse(fs.readFileSync(ghState, 'utf8')).prs[0];
  check('사용자가 고친 최종 제목으로 PR 생성', created?.title === 'feat(math): 뺄셈·문자열 유틸과 사용법 추가', created?.title);
  check('CT Commit 제목·trailer는 그대로 (CT-xxx: 형식)', g(repo, 'log', '--format=%s', 'origin/main..HEAD').includes(ctSubjects.split('\n')[0]) && /^CT-00\d: /m.test(ctSubjects));

  // ── 검사 규칙 (지원하는 두 형식만) ──
  const conv = { style: 'conventional' as const, types: CONVENTIONAL_TYPES, requireScope: false };
  check('conventional: scope 생략·! 허용', checkPrTitle('feat!: 큰 변경', conv).ok && checkPrTitle('fix: 버그', conv).ok);
  check('conventional: 공백 scope·대문자 type·콜론 뒤 공백 없음 거부', !checkPrTitle('fix(a b): x', conv).ok && !checkPrTitle('Feat: x', conv).ok && !checkPrTitle('feat:x', conv).ok);
  check('conventional + require_scope: scope 없으면 거부', !checkPrTitle('feat: x', { ...conv, requireScope: true }).ok);
  check('plain·미설정: 비어 있지만 않으면 통과', checkPrTitle('아무 제목', { ...conv, style: 'plain' }).ok && checkPrTitle('아무 제목').ok && !checkPrTitle('  ').ok);

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 통과`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
