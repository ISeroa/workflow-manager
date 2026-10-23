// 설정 저장·복원 검증: 같은 로컬 저장소로 앱을 다섯 번 다시 켠다. (npm run smoke:settings)
// 실제 PC 설정(%APPDATA%\workflow-manager)은 건드리지 않는다.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// 자동 테스트: 실제(유료) Claude를 쓰지 않는다. 앱도 --smoke로 켜지면 테스트 모드이고, fake 설정이 빠지면 실제 Claude로 넘어가지 않고 실패한다.
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE ??= path.join(root, 'scripts', 'fake-claude.js');
const sandbox = path.join(root, '.sandbox');
const out = path.join(sandbox, 'smoke-settings');
const store = path.join(out, 'store');
const repoA = path.join(sandbox, 'settings-a');
const repoB = path.join(sandbox, 'settings-b');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const r of [repoA, repoB]) {
  // 이전 실행에서 옮겨 둔 B 폴더가 남아 있으면 표식 확인 후 지운다.
  const moved = `${r}.moved`;
  if (fs.existsSync(path.join(moved, '.wf-test-repo'))) fs.rmSync(moved, { recursive: true, force: true });
  execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), r, '--force'], { stdio: 'ignore' });
}

const electron = createRequire(import.meta.url)(path.join(root, 'node_modules', 'electron'));
const env = { ...process.env, WF_SMOKE_OUT: out, WF_STORE_DIR: store, WF_REPO_A: repoA, WF_REPO_B: repoB };
let failed = 0;
const run = (step) => {
  const r = spawnSync(electron, [root, '--smoke-settings'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, WF_SMOKE_STEP: step } });
  const lines = r.stdout.toString().split(/\r?\n/).filter((l) => l.startsWith('[settings]'));
  for (const l of lines) console.log(l);
  if (r.status !== 0) failed++;
};

run('1');
run('2');
// 3: A의 CT-002 정의를 지운다 (마지막 선택은 A/CT-002)
fs.rmSync(path.join(repoA, '.workflow/changes/WP-T3ST/tasks/CT-002.yaml'));
run('3');
// 4: 마지막 프로젝트를 B로 두고 B 폴더를 옮긴다
const st = JSON.parse(fs.readFileSync(path.join(store, 'state.json'), 'utf8'));
st.lastRepo = repoB;
fs.writeFileSync(path.join(store, 'state.json'), JSON.stringify(st, null, 2));
fs.renameSync(repoB, `${repoB}.moved`);
run('4');
fs.renameSync(`${repoB}.moved`, repoB);
// 5: 설정 파일을 손상시킨다
fs.writeFileSync(path.join(store, 'state.json'), '{ "lastRepo": "D:/x", broken');
run('5');
const backups = fs.readdirSync(store).filter((f) => f.startsWith('state.broken-'));
console.log(`[settings] ${backups.length ? 'PASS' : 'FAIL'} 5 손상 파일 백업 — ${backups.join(', ')}`);
if (!backups.length) failed++;

const all = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
console.log(`[settings] ${all.filter((s) => s.ok).length + (backups.length ? 1 : 0)}/${all.length + 1} 통과, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
