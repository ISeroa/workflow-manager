// PR 제목 규칙 UI 검증 (npm run smoke:prtitle). 실제 GitHub·유료 Claude 없음.
// 준비: 대상 저장소 project.yaml에 pr_title(conventional, scope 제한), package.yaml에 pr_type/pr_scope → CT 완료·Push·통합 검증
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
const out = path.join(sandbox, 'smoke-prtitle');
const store = path.join(out, 'store');
const repo = path.join(sandbox, 'prtitle-ui-repo');
const ghState = path.join(out, 'fake-gh.json');
const WP = 'WP-T3ST';
const require = createRequire(import.meta.url);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const projectFile = path.join(repo, '.workflow', 'project.yaml');
fs.writeFileSync(projectFile, `${fs.readFileSync(projectFile, 'utf8')}pr_title:\n  style: conventional\n  scopes: [math, docs]\n`);
g('add', '.workflow/project.yaml');
g('commit', '-qm', 'chore: PR 제목 규칙');
g('push', '-q', 'origin', 'main');
const pkgFile = path.join(repo, '.workflow', 'changes', WP, 'package.yaml');
fs.writeFileSync(pkgFile, `${fs.readFileSync(pkgFile, 'utf8')}pr_type: feat\npr_scope: math\n`);

process.env.WF_GH_EXE = path.join(root, 'scripts', 'fake-gh.js');
process.env.WF_GH_REPO = 'test/repo';
process.env.FAKE_GH_STATE = ghState;
fs.writeFileSync(ghState, JSON.stringify({ prs: [], calls: [] }));
const { WorkflowService } = require(path.join(root, 'out/build/src/core/service.js'));
const { LocalStore } = require(path.join(root, 'out/build/src/core/store.js'));
const svc = new WorkflowService(new LocalStore(store));
await svc.openRepo(repo);
await svc.startPackage(WP);
const commitCt = (ct, title) => {
  const msg = path.join(os.tmpdir(), `wf-prtitle-${ct}.txt`);
  fs.writeFileSync(msg, `${ct}: ${title}\n\nWorkflow-Package: ${WP}\nWorkflow-Task: ${ct}\n`);
  g('add', '-A');
  g('commit', '-q', '-F', msg);
};
fs.writeFileSync(path.join(repo, 'src/math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n');
fs.writeFileSync(path.join(repo, 'src/strings.ts'), 'export function shout(s: string) {\n  return s.toUpperCase() + "!";\n}\n');
commitCt('CT-001', '뺄셈 함수와 문자열 유틸 추가');
fs.writeFileSync(path.join(repo, 'docs/README.md'), '# 테스트 저장소\n\n- add(1, 2)\n- sub(3, 1)\n- shout("hi")\n');
commitCt('CT-002', 'README에 사용법 추가');
await svc.push(WP);
await new Promise((resolve) => {
  svc.on('verify-event', (m) => m.event.type === 'done' && resolve());
  svc.verify(WP, 'PR');
});

const electron = require(path.join(root, 'node_modules', 'electron'));
const env = { ...process.env, WF_SMOKE_OUT: out, WF_STORE_DIR: store, WF_SMOKE_REPO: repo, WF_CLAUDE_EXE: path.join(root, 'scripts', 'fake-claude.js') };
const res = spawnSync(electron, [root, '--smoke-prtitle'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env });
for (const l of res.stdout.toString().split(/\r?\n/).filter((x) => x.startsWith('[prtitle]'))) console.log(l);
const all = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
const visual = JSON.parse(fs.readFileSync(path.join(out, 'visual.json'), 'utf8'));
const missed = visual.filter((v) => !v.ok);
console.log(`[prtitle] 기능 검사 ${all.filter((s) => s.ok).length}/${all.length} 통과`);
console.log(`[prtitle] 화면 캡처 ${visual.length - missed.length}/${visual.length} 저장${missed.length ? `, 미검증: ${missed.map((v) => `${v.name} (${v.note})`).join(' / ')}` : ''}, 캡처: ${out}`);
process.exit(res.status === 0 ? 0 : 1);
