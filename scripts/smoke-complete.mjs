// 완료 작업 정리 UI 검증 (npm run smoke:complete). 실제 GitHub·유료 Claude 없음.
// 1: CT 전체 커밋 완료 + PR OPEN → Merge 대기, 완료 CT 묶음, 조회 실패 표시
// 2: (PR을 MERGED로) 재시작 → 완료 WP 영역 이동·선택 유지·실행 버튼 없음
// 3: (계획 없는 브랜치로 전환) 재시작 → 완료 요약·PR 링크 유지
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
const out = path.join(sandbox, 'smoke-complete');
const store = path.join(out, 'store');
const repo = path.join(sandbox, 'complete-ui-repo');
const ghState = path.join(out, 'fake-gh.json');
const WP = 'WP-T3ST';
const BRANCH = 'feat/wp-t3st-math-utils';
const require = createRequire(import.meta.url);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const initCommit = g('rev-parse', 'HEAD');
const commitCt = (ct, title) => {
  const msg = path.join(os.tmpdir(), `wf-complete-${ct}.txt`);
  fs.writeFileSync(msg, `${ct}: ${title}\n\nWorkflow-Package: ${WP}\nWorkflow-Task: ${ct}\n`);
  g('add', '-A');
  g('commit', '-q', '-F', msg);
};

// 준비: WP 시작 → CT-001·CT-002 Commit → Push → (앱 밖에서 만든 것처럼) 본문에 WP 표시가 있는 PR #1 OPEN
const { WorkflowService } = require(path.join(root, 'out/build/src/core/service.js'));
const { LocalStore } = require(path.join(root, 'out/build/src/core/store.js'));
const svc = new WorkflowService(new LocalStore(store));
await svc.openRepo(repo);
await svc.startPackage(WP);
fs.writeFileSync(path.join(repo, 'src/math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
commitCt('CT-001', '뺄셈 함수 추가');
fs.writeFileSync(path.join(repo, 'docs/README.md'), '# 테스트 저장소\n\n- add(1, 2)\n');
commitCt('CT-002', 'README 사용법');
g('push', '-q', '-u', 'origin', BRANCH);
const pr = { number: 1, url: 'https://github.example/test/repo/pull/1', state: 'OPEN', isDraft: false, title: '수학 유틸 정리', head: BRANCH, base: 'main', body: `## 포함 작업\n\nWorkflow-Package: ${WP}\n` };
fs.writeFileSync(ghState, JSON.stringify({ prs: [pr], calls: [] }, null, 2));

const electron = require(path.join(root, 'node_modules', 'electron'));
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
const run = (step) => {
  const r = spawnSync(electron, [root, '--smoke-complete'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, WF_SMOKE_STEP: step } });
  for (const l of r.stdout.toString().split(/\r?\n/).filter((x) => x.startsWith('[complete]'))) console.log(l);
  if (r.status !== 0) failed++;
};

run('1');
const st = JSON.parse(fs.readFileSync(ghState, 'utf8'));
Object.assign(st.prs[0], { state: 'MERGED', mergedAt: '2026-10-21T02:00:00Z', closedAt: '2026-10-21T02:00:00Z' });
delete st.fail;
fs.writeFileSync(ghState, JSON.stringify(st, null, 2));
run('2');
g('switch', '-q', '-c', 'old-work', initCommit);
run('3');

const all = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
console.log(`[complete] ${all.filter((s) => s.ok).length}/${all.length} 통과, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
