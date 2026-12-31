// 앱 안의 WP 설계 UI 검증 (npm run smoke:design). fake-codex와 fake-claude만 쓴다 (모델 호출 없음).
// 1: 대화 → 초안 → 수정 → 미리 보기  2: 앱 재실행 → 등록 → 계획 Commit → 첫 CT  3: 취소·연결 끊김·미커밋 변경
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = path.join(root, 'scripts', 'fake-claude.js');
process.env.WF_CODEX_EXE = path.join(root, 'scripts', 'fake-codex.js');
const out = path.join(root, '.sandbox', 'smoke-design');
const require = createRequire(import.meta.url);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const { WorkflowService } = require(path.join(root, 'out/build/src/core/service.js'));
const { LocalStore } = require(path.join(root, 'out/build/src/core/store.js'));
const electron = require(path.join(root, 'node_modules', 'electron'));

let failed = 0;
async function flow(name, steps) {
  const repo = path.join(root, '.sandbox', `design-ui-${name}`);
  const store = path.join(out, `store-${name}`);
  const codex = path.join(out, `codex-${name}`);
  fs.mkdirSync(codex);
  execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  // 계획이 없는 solo 저장소. CT 하나만 검사하는 명령을 등록해 둔다.
  fs.rmSync(path.join(repo, '.workflow', 'changes'), { recursive: true });
  const y = path.join(repo, '.workflow', 'project.yaml');
  fs.writeFileSync(y, fs.readFileSync(y, 'utf8').replace('mode: team', 'mode: solo').replace('commands:\n', 'commands:\n  check-ct1: node scripts/check.mjs ct001\n'));
  execFileSync('git', ['commit', '-qam', 'project'], { cwd: repo });
  execFileSync('git', ['push', '-q'], { cwd: repo, stdio: 'ignore' });
  const svc = new WorkflowService(new LocalStore(store));
  await svc.openRepo(repo);
  svc.dispose();
  for (const step of steps) {
    await new Promise((resolve) =>
      execFile(
        electron,
        [`--user-data-dir=${path.join(out, `profile-${name}`)}`, root, '--smoke-design'],
        { cwd: root, env: { ...process.env, WF_SMOKE_OUT: out, WF_STORE_DIR: store, FAKE_CODEX_DIR: codex, WF_SMOKE_STEP: step } },
        (err, stdout, stderr) => {
          for (const l of stdout.split(/\r?\n/).filter((x) => x.startsWith('[design]'))) console.log(l);
          if (err) {
            failed++;
            console.error(`[design] step ${step} 실패 (${err.code})\n${stderr.trim()}`);
          }
          resolve();
        },
      ),
    );
  }
}
await Promise.all([flow('a', ['1', '2']), flow('b', ['3'])]);
console.log(`[design] ${failed ? `실패한 단계 ${failed}개` : '모두 통과'}, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
