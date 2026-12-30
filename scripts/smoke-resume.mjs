// 한도 초기화 후 자동 재개 UI 검증 (npm run smoke:resume). fake-claude만 쓴다 (유료 호출 없음).
// 1: 옵션 선택 → 한도 → 대기 표시  2: 앱 재실행 → 자동 재개 → 검증 결과  3: 예약 취소 → 추가 작업 → 검증 실패  4: 검증 시작 오류
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = path.join(root, 'scripts', 'fake-claude.js');
const out = path.join(root, '.sandbox', 'smoke-resume');
const require = createRequire(import.meta.url);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const { WorkflowService } = require(path.join(root, 'out/build/src/core/service.js'));
const { LocalStore } = require(path.join(root, 'out/build/src/core/store.js'));
const electron = require(path.join(root, 'node_modules', 'electron'));

let failed = 0;
async function flow(name, steps) {
  const repo = path.join(root, '.sandbox', `resume-ui-${name}`);
  const store = path.join(out, `store-${name}`);
  execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  const svc = new WorkflowService(new LocalStore(store));
  await svc.openRepo(repo);
  await svc.startPackage('WP-T3ST');
  await svc.push('WP-T3ST');
  const env = {
    ...process.env,
    WF_SMOKE_OUT: out,
    WF_STORE_DIR: store,
    WF_RESUME_MARGIN_MS: '0',
    FAKE_CLAUDE_LIMIT_FILE: path.join(out, `limit-${name}.json`),
    FAKE_CLAUDE_PROMPT_LOG: path.join(out, `prompts-${name}.ndjson`),
  };
  for (const step of steps) {
    if (step === '2') {
      // 앱이 꺼져 있는 동안 초기화 시각이 지난 상황
      const st = new LocalStore(store);
      const rec = st.getSession(repo, 'WP-T3ST', 'CT-001');
      if (rec?.wait) st.setSession(repo, 'WP-T3ST', 'CT-001', { ...rec, wait: { ...rec.wait, resumeAt: Date.now() - 1000 } });
    }
    await new Promise((resolve) =>
      execFile(electron, [`--user-data-dir=${path.join(out, `profile-${name}`)}`, root, '--smoke-resume'], { cwd: root, env: { ...env, WF_SMOKE_STEP: step } }, (err, stdout, stderr) => {
        for (const l of stdout.split(/\r?\n/).filter((x) => x.startsWith('[resume]'))) console.log(l);
        if (err) {
          failed++;
          console.error(`[resume] step ${step} 실패 (${err.code})\n${stderr.trim()}`);
        }
        resolve();
      }),
    );
  }
}
await Promise.all([flow('a', ['1', '2']), flow('b', ['3']), flow('c', ['4'])]);
console.log(`[resume] ${failed ? `실패한 단계 ${failed}개` : '모두 통과'}, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
