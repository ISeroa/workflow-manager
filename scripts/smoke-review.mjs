// CT별 Codex 자동 코드 검토 UI 검증 (npm run smoke:review). fake-claude·fake-codex만 쓴다 (실제 모델 호출 없음).
// findings: 검토 중 → 발견 사항 → 이후 변경, none: 발견 사항 없음, error: Codex 한도 오류, skip: 검증 실패, off: 옵션 꺼짐
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = path.join(root, 'scripts', 'fake-claude.js');
process.env.WF_CODEX_EXE = path.join(root, 'scripts', 'fake-codex.js');
const out = path.join(root, '.sandbox', 'smoke-review');
const require = createRequire(import.meta.url);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const { WorkflowService } = require(path.join(root, 'out/build/src/core/service.js'));
const { LocalStore } = require(path.join(root, 'out/build/src/core/store.js'));
const electron = require(path.join(root, 'node_modules', 'electron'));

let failed = 0;
async function flow(step) {
  const repo = path.join(root, '.sandbox', `review-ui-${step}`);
  const store = path.join(out, `store-${step}`);
  const codex = path.join(out, `codex-${step}`);
  fs.mkdirSync(codex);
  execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  const svc = new WorkflowService(new LocalStore(store));
  await svc.openRepo(repo);
  await svc.startPackage('WP-T3ST');
  await svc.push('WP-T3ST');
  svc.dispose();
  const broken = path.join(out, `broken-${step}`);
  if (step === 'skip') fs.writeFileSync(broken, '');
  const env = { ...process.env, WF_SMOKE_OUT: out, WF_SMOKE_STEP: step, WF_STORE_DIR: store, FAKE_CODEX_DIR: codex, FAKE_CLAUDE_BROKEN_FILE: broken };
  await new Promise((resolve) =>
    execFile(electron, [`--user-data-dir=${path.join(out, `profile-${step}`)}`, root, '--smoke-review'], { cwd: root, env }, (err, stdout, stderr) => {
      for (const l of stdout.split(/\r?\n/).filter((x) => x.startsWith('[review]'))) console.log(l);
      if (err) {
        failed++;
        console.error(`[review] ${step} 실패 (${err.code})\n${stderr.trim()}`);
      }
      resolve();
    }),
  );
}
await Promise.all(['findings', 'none', 'error'].map(flow));
await Promise.all(['skip', 'off'].map(flow));
console.log(`[review] ${failed ? `실패한 단계 ${failed}개` : '모두 통과'}, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
