// 작업 대화·외부 변경 동기화 UI 검증 (npm run smoke:followup). fake-claude·fake-gh만 쓴다 (유료·실제 GitHub 없음).
// 1: 추가 작업 전송 → 포커스 동기화 → 별도 창 → CT 전환 → Commit 안전장치  2: 재실행 후 대화 복원
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = path.join(root, 'scripts', 'fake-claude.js');
process.env.WF_GH_EXE = path.join(root, 'scripts', 'fake-gh.js');
process.env.WF_GH_REPO = 'test/repo';
const sandbox = path.join(root, '.sandbox');
const out = path.join(sandbox, 'smoke-followup');
const store = path.join(out, 'store');
const repo = path.join(sandbox, 'followup-ui-repo');
const WP = 'WP-T3ST';
const require = createRequire(import.meta.url);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
process.env.FAKE_GH_STATE = path.join(out, 'fake-gh.json');
fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify({ prs: [], calls: [] }));
execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
const { WorkflowService } = require(path.join(root, 'out/build/src/core/service.js'));
const { LocalStore } = require(path.join(root, 'out/build/src/core/store.js'));
const svc = new WorkflowService(new LocalStore(store));
await svc.openRepo(repo);
await svc.startPackage(WP);
await svc.push(WP);

const electron = require(path.join(root, 'node_modules', 'electron'));
const env = {
  ...process.env,
  WF_SMOKE_OUT: out,
  WF_STORE_DIR: store,
  WF_SMOKE_REPO: repo,
  FAKE_CLAUDE_ECHO: '1',
  FAKE_CLAUDE_HOLD_FILE: path.join(out, 'hold.txt'),
  FAKE_CLAUDE_AUTH_FILE: path.join(out, 'auth.txt'),
  FAKE_CLAUDE_PROMPT_LOG: path.join(out, 'prompts.ndjson'),
};
let failed = 0;
for (const step of ['1', '2']) {
  const r = spawnSync(electron, [root, '--smoke-followup'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, WF_SMOKE_STEP: step }, timeout: 180_000 });
  for (const l of r.stdout.toString().split(/\r?\n/).filter((x) => x.startsWith('[followup]'))) console.log(l);
  if (r.status !== 0) {
    failed++;
    console.error(`[followup] step ${step} 실행 실패 (exit ${r.status})\n${r.stderr.toString().trim()}`);
  }
}
const all = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
console.log(`[followup] 기능 검사 ${all.filter((x) => x.ok).length}/${all.length} 통과, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
