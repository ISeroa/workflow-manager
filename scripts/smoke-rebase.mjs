// 최신 base 반영 UI 검증: 충돌 → (앱 재시작) → 해결·계속 → 이력 덮어쓰기 Push, 그리고 충돌 → 취소. (npm run smoke:rebase)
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
const out = path.join(sandbox, 'smoke-rebase');
const store = path.join(out, 'store');
const repo = path.join(sandbox, 'rebase-ui-repo');
const other = path.join(sandbox, 'rebase-ui-other');
const BRANCH = 'feat/wp-t3st-math-utils';
const require = createRequire(import.meta.url);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
fs.rmSync(other, { recursive: true, force: true });
const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
g(sandbox, 'clone', '-q', `${repo}.origin.git`, other);
g(other, 'config', 'user.name', 'teammate');
g(other, 'config', 'user.email', 'teammate@example.invalid');
g(other, 'config', 'core.autocrlf', 'false');

const commitCt = (ct, title) => {
  const msg = path.join(os.tmpdir(), `wf-ui-msg-${ct}.txt`);
  fs.writeFileSync(msg, `${ct}: ${title}\n\nWorkflow-Package: WP-T3ST\nWorkflow-Task: ${ct}\n`);
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-F', msg);
};
const otherPush = (rel, text, message) => {
  g(other, 'fetch', '-q', 'origin');
  g(other, 'checkout', '-q', '-B', `tmp-${Date.now()}`, 'origin/main');
  fs.writeFileSync(path.join(other, rel), text);
  g(other, 'add', '-A');
  g(other, 'commit', '-qm', message);
  g(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
};

// 준비: WP 시작(브랜치·계획 Commit) → CT-001·CT-002 Commit → Push → base에 충돌 변경
const { WorkflowService } = require(path.join(root, 'out/build/src/core/service.js'));
const { LocalStore } = require(path.join(root, 'out/build/src/core/store.js'));
const svc = new WorkflowService(new LocalStore(store));
await svc.openRepo(repo);
await svc.startPackage('WP-T3ST');
fs.writeFileSync(path.join(repo, 'src/math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
commitCt('CT-001', '뺄셈 함수 추가');
fs.writeFileSync(path.join(repo, 'src/math.ts'), fs.readFileSync(path.join(repo, 'src/math.ts'), 'utf8').replace('  return a + b;', '  return a + b; // 작업 브랜치 변경'));
commitCt('CT-002', 'add 주석');
g(repo, 'push', '-q', '-u', 'origin', BRANCH);
otherPush('src/math.ts', 'export function add(a: number, b: number) {\n  return b + a; // base 쪽 변경\n}\n', 'refactor: add 순서 변경');

const electron = require(path.join(root, 'node_modules', 'electron'));
const env = { ...process.env, WF_SMOKE_OUT: out, WF_STORE_DIR: store, WF_SMOKE_REPO: repo };
let failed = 0;
const run = (step, extra = {}) => {
  const r = spawnSync(electron, [root, '--smoke-rebase'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, ...extra, WF_SMOKE_STEP: step } });
  for (const l of r.stdout.toString().split(/\r?\n/).filter((x) => x.startsWith('[rebase]'))) console.log(l);
  if (r.status !== 0) failed++;
};

run('1');
run('2');
// 3: 다시 충돌을 만들고 취소
otherPush('src/math.ts', 'export function add(a: number, b: number) {\n  return a + b + 0; // 또 다른 base 변경\n}\n', 'refactor: add 다시 변경');
run('3', { WF_HEAD_BEFORE: g(repo, 'rev-parse', 'HEAD') });

const all = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
console.log(`[rebase] ${all.filter((s) => s.ok).length}/${all.length} 통과, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
