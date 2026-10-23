// 테스트 저장소를 새로 만들고 실제 앱 화면을 자동으로 눌러 전체 흐름을 검증한다. (npm run smoke:ui)
// PR 생성은 scripts/fake-gh.js, Claude는 scripts/fake-claude.js로 대체한다 (실제 GitHub·유료 Claude 없음).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// 자동 테스트: 실제(유료) Claude를 쓰지 않는다. 앱도 --smoke로 켜지면 테스트 모드이고, fake 설정이 빠지면 실제 Claude로 넘어가지 않고 실패한다.
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE ??= path.join(root, 'scripts', 'fake-claude.js');
const sandbox = path.join(root, '.sandbox');
const repo = path.join(sandbox, 'ui-repo');
const out = path.join(sandbox, process.argv.includes('--dark') ? 'smoke-dark' : 'smoke');
const store = path.join(sandbox, 'smoke-store');

execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'inherit' });
fs.rmSync(out, { recursive: true, force: true });
fs.rmSync(store, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

// electron 패키지는 처음 쓸 때 실행 파일을 내려받으므로 dist 경로를 직접 쓰지 않고 패키지가 돌려주는 경로를 쓴다.
const electron = createRequire(import.meta.url)(path.join(root, 'node_modules', 'electron'));
const r = spawnSync(electron, ['.', '--smoke'], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    WF_SMOKE_REPO: repo,
    WF_SMOKE_OUT: out,
    WF_STORE_DIR: store,
    WF_GH_EXE: path.join(root, 'scripts', 'fake-gh.js'),
    FAKE_GH_STATE: path.join(out, 'gh-state.json'),
    WF_GH_REPO: 'test/repo',
    // 실제 Claude 대신 fake-claude: 테스트 저장소에 정해진 변경을 만든다. 실행 중 상태를 볼 수 있게 약간 기다린다.
    WF_CLAUDE_EXE: path.join(root, 'scripts', 'fake-claude.js'),
    FAKE_CLAUDE_DELAY_MS: '2000',
    FAKE_CLAUDE_TICK_MS: '500',
    ...(process.argv.includes('--dark') ? { WF_SMOKE_THEME: 'dark' } : {}),
  },
});
process.exit(r.status ?? 1);
