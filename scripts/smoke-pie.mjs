// PIE 위임 UI 검증 (npm run smoke:pie). Claude·Codex·에디터 모두 가짜다 (실제 모델 호출·실제 에디터 조작 없음).
// claude: 최신 값 → 통과·캡처, codex: 확인 불가 → 취소, limit: 한도 도달·마지막 값·만료 → 실패, blocked: 사용자가 PIE 중,
// input: 서버와 클라이언트에 입력이 필요한 설정, quit: 실행 중 앱 종료 → PIE 정리
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const script = (n) => path.join(root, 'scripts', n);
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = script('fake-claude.js');
process.env.WF_CODEX_EXE = script('fake-codex.js');
process.env.WF_NARSHA_EXE = script('fake-narsha.js');
const out = path.join(root, '.sandbox', 'smoke-pie');
const require = createRequire(import.meta.url);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const { WorkflowService } = require(path.join(root, 'out/build/src/core/service.js'));
const { LocalStore } = require(path.join(root, 'out/build/src/core/store.js'));
const { PIE_GUIDE, PIE_MULTI_INPUT } = require(path.join(root, 'out/build/scripts/pie-guide.js'));
const electron = require(path.join(root, 'node_modules', 'electron'));
const WP = 'WP-T3ST';

let failed = 0;
async function flow(step) {
  const repo = path.join(root, '.sandbox', `pie-ui-${step}`);
  const dir = path.join(out, step);
  fs.mkdirSync(dir);
  execFileSync('node', [script('make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, '.workflow', 'changes', WP, 'editor-guide.yaml'), step === 'input' ? PIE_MULTI_INPUT : PIE_GUIDE);
  const store = new LocalStore(path.join(dir, 'store'));
  const svc = new WorkflowService(store);
  await svc.openRepo(repo);
  await svc.startPackage(WP);
  fs.appendFileSync(path.join(repo, 'src', 'math.ts'), '\nexport const sub = (a, b) => a - b;\n');
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('add', '-A');
  git('commit', '-q', '-m', `CT-001: 뺄셈\n\nWorkflow-Package: ${WP}\nWorkflow-Task: CT-001`);
  store.setSelection(repo, { wp: WP, ct: 'CT-001' });
  const put = (n, o) => fs.writeFileSync(path.join(dir, n), JSON.stringify(o));
  put('editor.json', step === 'blocked' ? { pie: { map: '/Game/A', net: 'standalone', n: 1, by: 'user' } } : {});
  const soon = Date.now() + 3_600_000;
  if (step === 'claude') {
    put('usage.json', [{ kind: 'session', percent: 68, resets_at: new Date(soon).toISOString() }, { kind: 'weekly_all', group: 'weekly', percent: 7 }]);
    put('limits.json', { rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: Math.floor(soon / 1000) } } });
  }
  if (step === 'limit') {
    put('mode.json', { health: 100 });
    put('limits.json', { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor(soon / 1000) }, rateLimitReachedType: 'rate_limit_reached' } });
    store.setUsage('claude', { windows: [{ label: '5시간 한도', remaining: 80, resetsAt: Date.now() - 1000 }, { label: '주간 한도', remaining: 55, resetsAt: soon }], limited: false, at: Date.now() - 7_200_000, source: 'event' });
    put('script.json', [['pie_attributes', { side: 'server', attributes: ['Health'] }], ['pie_report', { summary: '체력이 그대로예요.', conditions: [{ id: 'c1', result: 'fail', observed: 'Health 100', evidence: ['e2'] }] }]]);
  }
  if (step === 'codex' || step === 'quit') {
    put('hold', '');
    put('script.json', [{ hold: 'hold' }]);
  }
  svc.dispose();
  const env = { ...process.env, WF_SMOKE_OUT: out, WF_SMOKE_STEP: step, WF_STORE_DIR: path.join(dir, 'store'), FAKE_CODEX_DIR: dir, FAKE_NARSHA_DIR: dir, FAKE_PIE_DIR: dir, FAKE_CLAUDE_USAGE_FILE: path.join(dir, 'usage.json'), FAKE_CLAUDE_PROMPT_LOG: path.join(dir, 'prompts.ndjson') };
  await new Promise((resolve) =>
    execFile(electron, [`--user-data-dir=${path.join(dir, 'profile')}`, root, '--smoke-pie'], { cwd: root, env, timeout: 100_000 }, (err, stdout, stderr) => {
      for (const l of stdout.split(/\r?\n/).filter((x) => x.startsWith('[pie]'))) console.log(l);
      if (err) {
        failed++;
        console.error(`[pie] ${step} 실패 (${err.code})\n${stderr.trim()}`);
      }
      if (step === 'quit') {
        const ok = !JSON.parse(fs.readFileSync(path.join(dir, 'editor.json'), 'utf8')).pie;
        if (!ok) failed++;
        console.log(`[pie] ${ok ? 'PASS' : 'FAIL'} quit 앱을 끄면 PIE를 정리한 뒤 종료`);
      }
      resolve();
    }),
  );
}
await Promise.all(['claude', 'codex'].map(flow));
await Promise.all(['limit', 'blocked'].map(flow));
await Promise.all(['input', 'quit'].map(flow));
console.log(`[pie] ${failed ? `실패한 단계 ${failed}개` : '모두 통과'}, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
