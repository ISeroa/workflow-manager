// "확인 필요" 복구 안내 UI 검증 (npm run smoke:recovery). 실제 GitHub·유료 Claude 없음.
// 준비: CT-001 Commit → 팀원이 같은 변경을 trailer 없이 main에 넣음 → [최신 base 반영] → CT-001 완료 기록 유실(확인 필요)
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
const out = path.join(sandbox, 'smoke-recovery');
const store = path.join(out, 'store');
const repo = path.join(sandbox, 'recovery-ui-repo');
const other = path.join(sandbox, 'recovery-ui-other');
const WP = 'WP-T3ST';
const BRANCH = 'feat/wp-t3st-math-utils';
const require = createRequire(import.meta.url);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
fs.rmSync(other, { recursive: true, force: true });
const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
g(sandbox, 'clone', '-q', `${repo}.origin.git`, other);
for (const [k, v] of [['user.name', 'teammate'], ['user.email', 'teammate@example.invalid'], ['core.autocrlf', 'false']]) g(other, 'config', k, v);

const { WorkflowService } = require(path.join(root, 'out/build/src/core/service.js'));
const { LocalStore } = require(path.join(root, 'out/build/src/core/store.js'));
const svc = new WorkflowService(new LocalStore(store));
await svc.openRepo(repo);
await svc.startPackage(WP);
fs.writeFileSync(path.join(repo, 'src/math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
const msg = path.join(os.tmpdir(), 'wf-recovery-ct1.txt');
fs.writeFileSync(msg, `CT-001: 뺄셈 함수 추가\n\nWorkflow-Package: ${WP}\nWorkflow-Task: CT-001\n`);
g(repo, 'add', '-A');
g(repo, 'commit', '-q', '-F', msg);
g(repo, 'push', '-q', '-u', 'origin', BRANCH);
g(other, 'fetch', '-q', 'origin');
g(other, 'checkout', '-q', '-B', 'port', 'origin/main');
g(other, 'cherry-pick', '-n', `origin/${BRANCH}`);
g(other, 'commit', '-qm', 'sub 함수 반영 (손으로 옮김)');
g(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
const plan = await svc.rebasePlan(WP);
const origHead = plan.headHash;
const r = await svc.rebaseStart(WP, { headHash: plan.headHash, baseHash: plan.baseHash });
const snap = await svc.snapshot();
if (r.status !== 'done' || snap.packages[0].tasks[0].state !== 'unverified') {
  console.error(`[recovery] 준비 실패: ${r.status} ${snap.packages[0].tasks.map((t) => `${t.id}:${t.state}`).join(' ')}`);
  process.exit(1);
}

const electron = require(path.join(root, 'node_modules', 'electron'));
const env = {
  ...process.env,
  WF_SMOKE_OUT: out,
  WF_STORE_DIR: store,
  WF_SMOKE_REPO: repo,
  WF_ORIG_HEAD: origHead,
  WF_CLAUDE_EXE: path.join(root, 'scripts', 'fake-claude.js'),
};
const res = spawnSync(electron, [root, '--smoke-recovery'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env });
for (const l of res.stdout.toString().split(/\r?\n/).filter((x) => x.startsWith('[recovery]'))) console.log(l);
const all = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
const visual = JSON.parse(fs.readFileSync(path.join(out, 'visual.json'), 'utf8'));
const missed = visual.filter((v) => !v.ok);
console.log(`[recovery] 기능 검사 ${all.filter((s) => s.ok).length}/${all.length} 통과`);
console.log(`[recovery] 화면 캡처 ${visual.length - missed.length}/${visual.length} 저장${missed.length ? `, 미검증: ${missed.map((v) => `${v.name} (${v.note})`).join(' / ')}` : ''}, 캡처: ${out}`);
process.exit(res.status === 0 ? 0 : 1);
