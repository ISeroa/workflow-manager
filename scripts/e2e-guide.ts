// "Unreal Editor에서 할 일"(editor-guide.yaml) E2E. Claude는 scripts/fake-claude.js, gh는 scripts/fake-gh.js (유료·실제 GitHub 없음).
// 사용: npm run e2e:guide
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildRevisePrompt, buildTaskPrompt } from '../src/core/prompt.js';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';
import { loadWorkflow } from '../src/core/workflow.js';
import { PACKAGE_SCOPE, type RunEventMessage, type VerifyEventMessage } from '../src/shared/types.js';

const projectRoot = path.resolve(__dirname, '../../..');
// 자동 테스트: 실제(유료) Claude를 쓰지 않는다. fake 설정이 빠지면 실제 Claude로 넘어가지 않고 실패한다.
process.env.WF_TEST = '1';
const WP = 'WP-T3ST';
const MANUAL_PR = 'README 미리보기에서 예시가 보기 좋게 표시된다';
const results: { name: string; ok: boolean; detail?: string }[] = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-guide-'));
const ghState = path.join(tmp, 'fake-gh.json');
const promptLog = path.join(tmp, 'prompts.ndjson');
process.env.WF_GH_EXE = path.join(projectRoot, 'scripts', 'fake-gh.js');
process.env.FAKE_GH_STATE = ghState;
process.env.WF_GH_REPO = 'test/repo';
process.env.WF_CLAUDE_EXE = path.join(projectRoot, 'scripts', 'fake-claude.js');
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
const write = (cwd: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), text, 'utf8');
};
const commitCt = (repo: string, ct: string, title: string) => {
  const msg = path.join(tmp, `msg-${ct}-${Date.now()}.txt`);
  fs.writeFileSync(msg, `${ct}: ${title}\n\nWorkflow-Package: ${WP}\nWorkflow-Task: ${ct}\n`);
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-F', msg);
};
const waitRun = (svc: WorkflowService) =>
  new Promise<void>((resolve) => {
    const on = (m: RunEventMessage) => {
      if (m.event.type === 'done') {
        svc.off('run-event', on);
        resolve();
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

// 안내 원문 (프롬프트에 들어가면 안 되는 고유 문구를 넣는다)
const GUIDE = `steps:
  - id: E01
    after: CT-001
    title: 몬스터 공격 에셋 연결 GUIDE-TITLE-7Q
    items:
      - target: /Game/LB/Character/BP_MeleeMonster
        action: 공격 Ability와 Data Asset 연결 GUIDE-ACTION-7Q
        expected: 필요한 에셋 참조가 지정되어 있음 GUIDE-EXPECT-7Q
      - action: Listen Server + Client에서 공격 실행
        expected: 공격 방향이 일치하고 적에게만 피해 적용
        restart_editor: true
  - id: E02
    before: PR
    title: 최종 PIE 확인
    items:
      - action: Listen Server + Client에서 전체 기능 확인
        expected: 기존 플레이어 동작과 몬스터 전투가 정상 동작
`;
const MARKERS = ['GUIDE-TITLE-7Q', 'GUIDE-ACTION-7Q', 'GUIDE-EXPECT-7Q', 'BP_MeleeMonster', 'Listen Server'];

async function main() {
  fs.writeFileSync(ghState, JSON.stringify({ prs: [], calls: [] }));

  // ── 안내 파일이 없으면 기존 흐름 ──
  {
    const repo = path.join(projectRoot, '.sandbox', 'guide-none');
    execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
    const svc = new WorkflowService(new LocalStore(path.join(tmp, 'store-none')));
    await svc.openRepo(repo);
    await svc.startPackage(WP);
    write(repo, 'src/math.ts', 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
    commitCt(repo, 'CT-001', '뺄셈');
    await svc.push(WP);
    const snap = await svc.snapshot();
    check('안내 파일이 없으면 guide 없음 + 오류 없음', snap.packages[0].guide === undefined && snap.errors.length === 0);
    const run = waitRun(svc);
    await svc.start(WP, 'CT-002');
    await run;
    check('안내 파일이 없으면 다음 CT 실행 그대로 가능', (await svc.snapshot()).packages[0].tasks[1].state === 'review');
  }

  // ── 안내 파일이 있는 WP ──
  const repo = path.join(projectRoot, '.sandbox', 'guide-repo');
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  write(repo, `.workflow/changes/${WP}/editor-guide.yaml`, GUIDE);
  const store = path.join(tmp, 'store');
  let svc = new WorkflowService(new LocalStore(store));
  await svc.openRepo(repo);
  await svc.startPackage(WP); // 계획 Commit에 editor-guide.yaml 포함
  await svc.push(WP);
  let snap = await svc.snapshot();
  let gd = snap.packages[0].guide!;
  check('안내 파일 파싱: 파일 순서대로 E01(CT-001 후), E02(PR 전)', gd.map((s) => `${s.id}:${s.after ?? 'PR'}`).join(',') === 'E01:CT-001,E02:PR' && gd[0].items[1].restartEditor);
  check('CT-001 커밋 전에는 E01을 확인할 시점이 아님 (차단 없음)', !gd[0].due && !gd[0].blocks);
  await expectError('시점 전에는 체크할 수 없음', () => svc.checkGuide(WP, 'E01', 0, true), /아직 확인할 시점이 아니에요/);

  // CT-001 실행 프롬프트에 안내 원문이 없어야 한다 (앱의 프롬프트 구성)
  fs.writeFileSync(promptLog, '');
  let run = waitRun(svc);
  await svc.start(WP, 'CT-001');
  await run;
  const p1 = fs.readFileSync(promptLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; prompt: string });
  const leaked1 = MARKERS.filter((m) => p1.some((x) => x.prompt.includes(m) || x.args.join(' ').includes(m)));
  check('Claude 최초 실행 프롬프트·인자에 안내 원문 없음', leaked1.length === 0 && p1.length === 1 && p1[0].prompt.includes('# 작업 CT-001'), leaked1.join(', '));
  check('프롬프트에 editor-guide 파일 경로도 넣지 않음', !p1[0].prompt.includes('editor-guide'));
  // 수정 요청 프롬프트에도 없어야 한다
  run = waitRun(svc);
  await svc.revise(WP, 'CT-001', { text: '함수 이름 확인', attachFailureLog: false, allowPaths: [] });
  await run;
  const p2 = fs.readFileSync(promptLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; prompt: string });
  const leaked2 = MARKERS.filter((m) => p2[1].prompt.includes(m) || p2[1].args.join(' ').includes(m));
  check('수정 요청 프롬프트에 안내 원문 없음', p2.length === 2 && p2[1].prompt.includes('## 수정 요청') && leaked2.length === 0, leaked2.join(', '));
  const pkgDef = loadWorkflow(repo).packages[0];
  const built = buildTaskPrompt(pkgDef, pkgDef.tasks[1]) + buildRevisePrompt('x');
  check('프롬프트 구성 함수 결과에도 안내 원문 없음 (CT-002)', MARKERS.every((m) => !built.includes(m)));
  // 실행 결과는 테스트에서 직접 trailer Commit으로 남긴다 (세션 정리)
  g(repo, 'checkout', '--', '.');
  g(repo, 'clean', '-fdq', '--', 'src');
  const s0 = new LocalStore(store);
  s0.deleteSession(repo, WP, 'CT-001');
  svc = new WorkflowService(new LocalStore(store));
  await svc.openRepo(repo);
  write(repo, 'src/math.ts', 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
  write(repo, 'src/strings.ts', 'export function shout(s: string) {\n  return s.toUpperCase() + "!";\n}\n');
  commitCt(repo, 'CT-001', '뺄셈 함수와 문자열 유틸 추가');

  // ── CT-001 커밋 후: E01 표시·후속 CT 차단, CT-001 Push는 가능 ──
  snap = await svc.snapshot();
  gd = snap.packages[0].guide!;
  check('CT-001 커밋 완료 → E01 확인할 시점 + CT-002 실행·PR 차단 표시', gd[0].due && !gd[0].complete && gd[0].blocks === 'CT-002 실행과 PR 생성', gd[0].blocks);
  await expectError('E01 미확인 → CT-002 실행 차단 (서비스)', () => svc.start(WP, 'CT-002'), /에디터에서 할 일 E01 .*CT-001 커밋 후.*CT-002를 진행할 수 있어요/);
  await expectError('E01 미확인 → CT-002 수정 요청 차단', () => svc.revise(WP, 'CT-002', { text: 'x', attachFailureLog: false, allowPaths: [] }), /에디터에서 할 일 E01/);
  await expectError('E01 미확인 → CT-002 Commit 차단', () => svc.commit(WP, 'CT-002', { reviewed: '', subject: '', approveOutOfScope: false, approveProtected: false, ackBinary: false, manualChecked: [] }), /에디터에서 할 일 E01/);
  await svc.push(WP);
  check('선행 CT(CT-001)의 Push는 막지 않음', g(repo, 'ls-remote', '--heads', 'origin', 'feat/wp-t3st-math-utils').length > 0);

  // 일부만 확인 → 여전히 차단, 모두 확인 → 진행
  await svc.checkGuide(WP, 'E01', 0, true);
  snap = await svc.snapshot();
  check('일부 확인: 미확인 1개 남아 차단 유지', snap.packages[0].guide![0].items[0].checked && !snap.packages[0].guide![0].complete);
  await expectError('일부 확인 상태에서도 CT-002 차단', () => svc.start(WP, 'CT-002'), /E01/);
  // 무관한 변경: 화면 저장·새로고침·커밋하지 않은 에셋 변경은 확인을 무효화하지 않는다
  await svc.checkGuide(WP, 'E01', 1, true);
  write(repo, 'Content/LB/Character/BP_MeleeMonster.uasset', 'binary-ish');
  snap = await svc.snapshot();
  check('모두 확인 → E01 완료 (에셋 작업 변경이 있어도 즉시 무효화 안 됨)', snap.packages[0].guide![0].complete);
  fs.rmSync(path.join(repo, 'Content'), { recursive: true, force: true });

  // ── 재실행 후 확인 기록 복원 ──
  svc = new WorkflowService(new LocalStore(store));
  snap = await svc.openRepo(repo);
  check('앱 재실행 후 확인 기록 복원', snap.packages[0].guide![0].complete && snap.packages[0].guide![0].items.every((i) => i.checked));
  run = waitRun(svc);
  await svc.start(WP, 'CT-002');
  await run;
  check('E01 확인 후 CT-002 실행 가능', (await svc.snapshot()).packages[0].tasks[1].state === 'review');
  g(repo, 'checkout', '--', '.');
  new LocalStore(store).deleteSession(repo, WP, 'CT-002');
  svc = new WorkflowService(new LocalStore(store));
  await svc.openRepo(repo);
  write(repo, 'docs/README.md', '# 테스트 저장소\n\n- add(1, 2)\n- sub(3, 1)\n- shout("hi")\n');
  commitCt(repo, 'CT-002', 'README에 사용법 추가');
  await svc.push(WP);
  let vw = waitVerify(svc);
  await svc.verify(WP, PACKAGE_SCOPE);
  await vw;

  // ── PR 전: E02 표시·PR 차단 ──
  let pv = await svc.prView(WP);
  check('PR 전 E02 미확인 → PR 생성 차단 (서비스)', !pv.ready && pv.blockers.some((b) => /에디터에서 할 일 E02 .*PR 생성 전.*PR을 만들 수 있어요/.test(b)), pv.blockers.join(' / '));
  await expectError('E02 미확인 → createPr 거부', () => svc.createPr(WP, { title: pv.title, body: pv.body, draft: false, manualChecked: [MANUAL_PR] }), /E02/);
  await svc.checkGuide(WP, 'E02', 0, true);
  pv = await svc.prView(WP);
  check('E02 확인 → PR 준비 완료', pv.ready, pv.blockers.join(' / '));

  // ── 무효화 규칙 ──
  // (1) 다른 step(E02)만 고친 안내 변경은 E01 확인을 무효화하지 않는다
  write(repo, `.workflow/changes/${WP}/editor-guide.yaml`, GUIDE.replace('전체 기능 확인', '전체 기능과 UI 확인'));
  await svc.commitPlan(WP);
  snap = await svc.snapshot();
  gd = snap.packages[0].guide!;
  check('E02 안내 변경 → E02만 재확인 (E01 유지)', gd[0].complete && !gd[1].complete && /안내 내용이 바뀌어/.test(gd[1].stale ?? ''), gd[1].stale);
  check('wf: 계획 Commit은 E01의 관련 작업 근거가 아님', gd[0].complete && !gd[0].stale);
  await svc.checkGuide(WP, 'E02', 0, true);
  // (2) 관련 CT 내용 변경(CT-001 재커밋) → E01·E02 모두 재확인
  write(repo, 'src/strings.ts', 'export function shout(s: string) {\n  return `${s.toUpperCase()}!`;\n}\n');
  commitCt(repo, 'CT-001', '문자열 유틸 수정');
  snap = await svc.snapshot();
  gd = snap.packages[0].guide!;
  check('관련 CT(CT-001) 커밋 내용 변경 → E01·E02 재확인', !gd[0].complete && /관련 작업/.test(gd[0].stale ?? '') && !gd[1].complete && /관련 작업/.test(gd[1].stale ?? ''), gd[0].stale);
  pv = await svc.prView(WP);
  check('재확인 필요하면 다시 PR 차단', pv.blockers.some((b) => b.includes('E01')) && pv.blockers.some((b) => b.includes('E02')));
  for (const [st, n] of [['E01', 2], ['E02', 1]] as const) for (let i = 0; i < n; i++) await svc.checkGuide(WP, st, i, true);
  await svc.push(WP);
  vw = waitVerify(svc);
  await svc.verify(WP, PACKAGE_SCOPE);
  await vw;
  pv = await svc.prView(WP);
  check('다시 확인 → PR 준비 완료', pv.ready, pv.blockers.join(' / '));

  // ── 잘못된 안내 파일 ──
  const gf = path.join(repo, '.workflow', 'changes', WP, 'editor-guide.yaml');
  const bad = async (name: string, text: string, re: RegExp) => {
    fs.writeFileSync(gf, text);
    const errs = loadWorkflow(repo).errors;
    check(name, errs.some((e) => re.test(e)), errs.join(' / '));
  };
  await bad('YAML 문법 오류', 'steps: [\n  - id: E01', /editor-guide\.yaml: YAML을 읽지 못했어요/);
  await bad('id 중복', GUIDE.replace('id: E02', 'id: E01'), /id 'E01'가 중복됐어요/);
  await bad('존재하지 않는 CT', GUIDE.replace('after: CT-001', 'after: CT-009'), /'CT-009'는 이 WP에 없는 CT예요/);
  await bad('after와 before를 같이 지정', GUIDE.replace('after: CT-001', 'after: CT-001\n    before: PR'), /하나만 지정해야 해요/);
  await bad('after·before 모두 없음', GUIDE.replace('    after: CT-001\n', ''), /하나만 지정해야 해요/);
  await bad('before에 PR 외 값', GUIDE.replace('before: PR', 'before: CT-002'), /before는 PR만/);
  await bad('철자 오류(afer)는 알 수 없는 항목', GUIDE.replace('after: CT-001', 'afer: CT-001'), /알 수 없는 항목 afer/);
  await bad('items 비어 있음', GUIDE.replace(/    items:\n      - target[\s\S]*?restart_editor: true\n/, '    items: []\n'), /'items'는 하나 이상/);
  fs.writeFileSync(gf, GUIDE.replace('after: CT-001', 'after: CT-009'));
  snap = await svc.snapshot();
  check('잘못된 안내 파일은 조용히 무시하지 않고 .workflow 오류', snap.errors.some((e) => e.includes('CT-009')));
  pv = await svc.prView(WP);
  check('잘못된 안내 파일이면 PR 생성 차단', pv.blockers.some((b) => b.includes('.workflow 파일 오류')));
  g(repo, 'checkout', '--', `.workflow/changes/${WP}/editor-guide.yaml`);

  // ── PR 생성 → Merge 확인된 WP는 새 안내로 재개를 요구하지 않음 ──
  pv = await svc.prView(WP);
  await svc.createPr(WP, { title: pv.title, body: pv.body, draft: false, manualChecked: [MANUAL_PR] });
  const st = JSON.parse(fs.readFileSync(ghState, 'utf8'));
  Object.assign(st.prs[0], { state: 'MERGED', mergedAt: '2026-10-23T01:00:00Z' });
  fs.writeFileSync(ghState, JSON.stringify(st));
  await svc.checkPrs();
  // Merge 뒤 새 안내 step을 추가해도 차단·재개 요구 없음
  write(repo, `.workflow/changes/${WP}/editor-guide.yaml`, `${GUIDE}  - id: E03\n    after: CT-002\n    title: 나중에 추가한 안내\n    items:\n      - action: x\n        expected: y\n`);
  snap = await svc.snapshot();
  const p0 = snap.packages[0];
  check(
    'Merge 완료 WP: 새 안내가 있어도 차단·미확인 표시 없음, 다시 실행 대상 아님',
    p0.merged && p0.guide!.every((s) => !s.blocks) && p0.tasks.every((t) => t.state === 'done' || t.state === 'merged'),
    p0.guide!.map((s) => `${s.id}:${s.blocks ?? '-'}`).join(' '),
  );
  await expectError('Merge 완료 WP에는 체크도 요구하지 않음', () => svc.checkGuide(WP, 'E03', 0, true), /Merge돼 완료된 WP/);

  // ── 앱 Rebase는 이 WP의 확인 기록을 지운다 (검증 결과처럼 재확인) ──
  {
    const r2 = path.join(projectRoot, '.sandbox', 'guide-rebase');
    const o2 = `${r2}-other`;
    execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), r2, '--force'], { stdio: 'ignore' });
    fs.rmSync(o2, { recursive: true, force: true });
    g(path.dirname(o2), 'clone', '-q', `${r2}.origin.git`, o2);
    for (const [k, v] of [['user.email', 't@example.invalid'], ['user.name', 't'], ['core.autocrlf', 'false']]) g(o2, 'config', k, v);
    write(r2, `.workflow/changes/${WP}/editor-guide.yaml`, GUIDE);
    const sv = new WorkflowService(new LocalStore(path.join(tmp, 'store-rb')));
    await sv.openRepo(r2);
    await sv.startPackage(WP);
    write(r2, 'src/math.ts', 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
    commitCt(r2, 'CT-001', '뺄셈');
    await sv.checkGuide(WP, 'E01', 0, true);
    await sv.checkGuide(WP, 'E01', 1, true);
    check('[Rebase] 확인 완료 상태에서 시작', (await sv.snapshot()).packages[0].guide![0].complete);
    write(o2, 'docs/other.md', 'x\n');
    g(o2, 'add', '-A');
    g(o2, 'commit', '-qm', 'docs: 팀원 변경');
    g(o2, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    const plan = await sv.rebasePlan(WP);
    const rr = await sv.rebaseStart(WP, { headHash: plan.headHash, baseHash: plan.baseHash });
    const gd2 = (await sv.snapshot()).packages[0].guide![0];
    check('[Rebase] 앱 Rebase 후 E01 재확인 필요 (CT-002 다시 차단)', rr.status === 'done' && gd2.due && !gd2.complete && gd2.blocks === 'CT-002 실행과 PR 생성', `${rr.status} ${gd2.blocks}`);
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 통과`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
