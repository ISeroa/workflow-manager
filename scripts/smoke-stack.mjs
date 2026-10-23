// Stacked WP UI 검증: 선행 PR 브랜치에서 Start Stacked → (구현 Commit, 선행 PR Squash 병합, main 충돌 변경)
// → 앱 재시작 → Ready to Rebase → Rebase onto Target 충돌 → 해결·계속. (npm run smoke:stack)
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
const out = path.join(sandbox, 'smoke-stack');
const store = path.join(out, 'store');
const repo = path.join(sandbox, 'stack-ui-repo');
const other = path.join(sandbox, 'stack-ui-other');
const PARENT = 'design/wp-t3st';
const require = createRequire(import.meta.url);
const MATH = 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n';
const MUL = '\nexport function mul(a: number, b: number) {\n  return a * b;\n}\n';

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
fs.rmSync(other, { recursive: true, force: true });
const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
g(sandbox, 'clone', '-q', `${repo}.origin.git`, other);
for (const [k, v] of [['user.name', 'teammate'], ['user.email', 'teammate@example.invalid'], ['core.autocrlf', 'false']]) g(other, 'config', k, v);

// 선행(설계) PR 브랜치: WP 계획과 설계 문서
g(repo, 'switch', '-q', '-c', PARENT);
fs.writeFileSync(path.join(repo, 'docs/design.md'), '# 설계\n');
g(repo, 'add', '-A');
g(repo, 'commit', '-qm', 'design: WP-T3ST 설계와 계획');
g(repo, 'push', '-q', '-u', 'origin', PARENT);

const electron = require(path.join(root, 'node_modules', 'electron'));
// 선행 PR 확인은 대체 gh로 (실제 GitHub 없음). 처음에는 선행 PR #1이 OPEN이다.
const ghState = path.join(out, 'fake-gh.json');
const pr1 = { number: 1, url: 'https://github.example/test/repo/pull/1', state: 'OPEN', isDraft: false, title: '설계', head: PARENT, base: 'main', body: '' };
fs.writeFileSync(ghState, JSON.stringify({ prs: [pr1], calls: [] }, null, 2));
const env = {
  ...process.env,
  WF_SMOKE_OUT: out,
  WF_STORE_DIR: store,
  WF_SMOKE_REPO: repo,
  WF_GH_EXE: path.join(root, 'scripts', 'fake-gh.js'),
  WF_GH_REPO: 'test/repo',
  FAKE_GH_STATE: ghState,
  WF_CLAUDE_EXE: path.join(root, 'scripts', 'fake-claude.js'),
};
let failed = 0;
const run = (step, extra = {}) => {
  const r = spawnSync(electron, [root, '--smoke-stack'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, ...extra, WF_SMOKE_STEP: step } });
  for (const l of r.stdout.toString().split(/\r?\n/).filter((x) => x.startsWith('[stack]'))) console.log(l);
  if (r.status !== 0) failed++;
};

run('1');

// 구현 Commit(CT-001) → 선행 PR Squash 병합 + 원격 브랜치 삭제 → main에 같은 자리 변경(충돌)
fs.writeFileSync(path.join(repo, 'src/math.ts'), MATH);
const msg = path.join(os.tmpdir(), 'wf-stack-ui-ct1.txt');
fs.writeFileSync(msg, 'CT-001: 뺄셈 함수 추가\n\nWorkflow-Package: WP-T3ST\nWorkflow-Task: CT-001\n');
g(repo, 'add', '-A');
g(repo, 'commit', '-q', '-F', msg);
g(other, 'fetch', '-q', 'origin');
g(other, 'checkout', '-q', '-B', 'sq', 'origin/main');
g(other, 'merge', '-q', '--squash', `origin/${PARENT}`);
g(other, 'commit', '-qm', 'WP-T3ST 설계 (#1)');
fs.writeFileSync(path.join(other, 'src/math.ts'), `${MATH.split('\n\n')[0]}\n${MUL}`);
g(other, 'commit', '-qam', 'feat: mul');
g(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main', `:refs/heads/${PARENT}`);
g(repo, 'fetch', '-q', '--prune', 'origin');
const gs = JSON.parse(fs.readFileSync(ghState, 'utf8'));
Object.assign(gs.prs[0], { state: 'MERGED', mergedAt: '2026-10-21T02:00:00Z' });
fs.writeFileSync(ghState, JSON.stringify(gs, null, 2));

run('2', { WF_RESOLVED: `${MATH}${MUL}` });

const all = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
console.log(`[stack] ${all.filter((s) => s.ok).length}/${all.length} 통과, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
