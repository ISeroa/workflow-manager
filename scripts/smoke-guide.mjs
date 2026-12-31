// "Unreal Editor에서 할 일" UI 검증 (npm run smoke:guide). fake-claude·fake-gh만 쓴다 (유료·실제 GitHub 없음).
// 1: CT-001 커밋 후 E01 표시·이동·복사·차단·접기·확인  2: 재실행 후 복원  3: CT-002 커밋 후 PR 전 E02
// 5: E02 확인 뒤 Push·통합 검증을 마친 PR 준비 상태
// 4: before_commit — Commit 준비 단계 안내·에셋 감지·자동 새로고침·Commit 영역 이동 (자동 Commit 없음)
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// 자동 테스트: 실제(유료) Claude를 쓰지 않는다. 앱도 --smoke로 켜지면 테스트 모드이고, fake 설정이 빠지면 실제 Claude로 넘어가지 않고 실패한다.
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE ??= path.join(root, 'scripts', 'fake-claude.js');
const sandbox = path.join(root, '.sandbox');
const out = path.join(sandbox, 'smoke-guide');
const store = path.join(out, 'store');
const repo = path.join(sandbox, 'guide-ui-repo');
const ghState = path.join(out, 'fake-gh.json');
const WP = 'WP-T3ST';
const require = createRequire(import.meta.url);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
fs.writeFileSync(
  path.join(repo, '.workflow', 'changes', WP, 'editor-guide.yaml'),
  `steps:
  - id: E01
    after: CT-001
    title: 근접 몬스터 공격 에셋 연결
    items:
      - target: /Game/LB/Character/BP_MeleeMonster
        action: 공격 Ability와 Data Asset 연결
        expected: 필요한 에셋 참조가 지정되어 있음
      - action: Listen Server + Client에서 공격 실행
        expected: 공격 방향이 일치하고 적에게만 피해 적용
        restart_editor: true
  - id: E02
    before: PR
    title: 최종 PIE 확인
    items:
      - action: Listen Server + Client에서 전체 기능 확인
        expected: 기존 플레이어 동작과 몬스터 전투가 정상 동작
`,
);
const commitCt = (ct, title) => {
  const msg = path.join(os.tmpdir(), `wf-guide-${ct}.txt`);
  fs.writeFileSync(msg, `${ct}: ${title}\n\nWorkflow-Package: ${WP}\nWorkflow-Task: ${ct}\n`);
  g('add', '-A');
  g('commit', '-q', '-F', msg);
};
process.env.WF_GH_EXE = path.join(root, 'scripts', 'fake-gh.js');
process.env.WF_GH_REPO = 'test/repo';
process.env.FAKE_GH_STATE = ghState;
fs.writeFileSync(ghState, JSON.stringify({ prs: [], calls: [] }));
const { WorkflowService } = require(path.join(root, 'out/build/src/core/service.js'));
const { LocalStore } = require(path.join(root, 'out/build/src/core/store.js'));
const svc = new WorkflowService(new LocalStore(store));
await svc.openRepo(repo);
await svc.startPackage(WP);
fs.writeFileSync(path.join(repo, 'src/math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
fs.writeFileSync(path.join(repo, 'src/strings.ts'), 'export function shout(s: string) {\n  return s.toUpperCase() + "!";\n}\n');
commitCt('CT-001', '뺄셈 함수와 문자열 유틸 추가');

const electron = require(path.join(root, 'node_modules', 'electron'));
const env = { ...process.env, WF_SMOKE_OUT: out, WF_STORE_DIR: store, WF_SMOKE_REPO: repo, WF_CLAUDE_EXE: path.join(root, 'scripts', 'fake-claude.js') };
let failed = 0;
const run = (step, extra = {}) => {
  const r = spawnSync(electron, [root, '--smoke-guide'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, ...extra, WF_SMOKE_STEP: step } });
  for (const l of r.stdout.toString().split(/\r?\n/).filter((x) => x.startsWith('[guide]'))) console.log(l);
  if (r.status !== 0) {
    failed++;
    console.error(`[guide] step ${step} 실행 실패 (exit ${r.status})\n${r.stderr.toString().trim()}`);
  }
};
run('1');
// E01을 UI에서 확인한 뒤에만 CT-001을 Push한다.
const svcAfterE01 = new WorkflowService(new LocalStore(store));
await svcAfterE01.openRepo(repo);
await svcAfterE01.push(WP);
run('2');
// CT-002 커밋 뒤에는 PR 전 E02가 Push를 먼저 막는다.
fs.writeFileSync(path.join(repo, 'docs/README.md'), '# 테스트 저장소\n\n- add(1, 2)\n- sub(3, 1)\n- shout("hi")\n');
commitCt('CT-002', 'README에 사용법 추가');
run('3');
// E02를 UI에서 확인한 뒤 Push와 통합 검증을 진행한다.
const svc2 = new WorkflowService(new LocalStore(store));
await svc2.openRepo(repo);
await svc2.push(WP);
await new Promise((resolve) => {
  svc2.on('verify-event', (m) => m.event.type === 'done' && resolve());
  svc2.verify(WP, 'PR');
});
run('5');

// 4: before_commit — CT-001을 실행해 Commit 준비 단계로 만든 뒤 에디터에서 에셋을 저장한 상황
const repoBc = path.join(sandbox, 'guide-bc-ui-repo');
execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repoBc, '--force'], { stdio: 'ignore' });
fs.writeFileSync(
  path.join(repoBc, '.workflow', 'changes', WP, 'editor-guide.yaml'),
  `steps:
  - id: E01
    before_commit: CT-001
    title: 에셋 변경을 같은 CT로 저장
    items:
      - target: /Game/LB/Data/DA_Test
        action: 값 입력 후 Save
        expected: DA_Test.uasset이 변경 목록에 표시됨
      - action: 테스트 맵 저장
        expected: L_Test.umap이 변경 목록에 표시됨
  - id: E02
    before: PR
    title: 최종 PIE 확인
    items:
      - action: PIE 실행
        expected: 정상 동작
`,
);
const svc3 = new WorkflowService(new LocalStore(store));
await svc3.openRepo(repoBc);
await svc3.startPackage(WP);
await svc3.push(WP);
// 실행이 끝나면 앱이 검증을 자동으로 시작한다. 그 검증까지 끝난 뒤 에셋을 저장하고 다시 검증한다.
await new Promise((resolve) => {
  svc3.on('verify-event', (m) => m.event.type === 'done' && resolve());
  svc3.start(WP, 'CT-001');
});
while (svc3.busy()) await new Promise((r) => setTimeout(r, 50));
fs.mkdirSync(path.join(repoBc, 'Content', 'LB', 'Data'), { recursive: true });
fs.writeFileSync(path.join(repoBc, 'Content', 'LB', 'Data', 'DA_Test.uasset'), Buffer.from([0, 1, 2, 3, 0, 255]));
await new Promise((resolve) => {
  svc3.on('verify-event', (m) => m.event.type === 'done' && resolve());
  svc3.verify(WP, 'CT-001');
});
run('4', { WF_SMOKE_REPO: repoBc });

const all = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
const visual = JSON.parse(fs.readFileSync(path.join(out, 'visual.json'), 'utf8'));
const missed = visual.filter((v) => !v.ok);
console.log(`[guide] 기능 검사 ${all.filter((s) => s.ok).length}/${all.length} 통과`);
console.log(`[guide] 화면 캡처 ${visual.length - missed.length}/${visual.length} 저장${missed.length ? `, 미검증: ${missed.map((v) => `${v.step}-${v.name} (${v.note})`).join(' / ')}` : ''}, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
