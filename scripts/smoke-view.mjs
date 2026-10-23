// 상태 구분·글자 크기·접기 복원 검증 (npm run smoke:view). 앱을 두 번 켠다.
// Claude는 scripts/fake-claude.js로 대체하고, 실제 PC 설정(%APPDATA%\workflow-manager)은 건드리지 않는다.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// 자동 테스트: 실제(유료) Claude를 쓰지 않는다. 앱도 --smoke로 켜지면 테스트 모드이고, fake 설정이 빠지면 실제 Claude로 넘어가지 않고 실패한다.
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE ??= path.join(root, 'scripts', 'fake-claude.js');
const sandbox = path.join(root, '.sandbox');
const out = path.join(sandbox, 'smoke-view');
const store = path.join(out, 'store');
const repo = path.join(sandbox, 'view-repo');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
execFileSync('node', [path.join(root, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });

// 긴 한글 제목의 두 번째 WP (아직 시작 전)
const wp2 = path.join(repo, '.workflow/changes/WP-L0NG');
fs.mkdirSync(path.join(wp2, 'tasks'), { recursive: true });
fs.writeFileSync(
  path.join(wp2, 'package.yaml'),
  'id: WP-L0NG\ntitle: 근거리 기본 공격과 피격 반응을 캐릭터 상태 머신에 연결하고 애니메이션 몽타주 이벤트를 정리하는 아주 긴 작업 묶음\nbranch: feat/wp-l0ng\n',
);
for (const [id, title] of [
  ['CT-001', '공격 입력을 받아 상태 머신 전이 조건과 쿨다운 타이머를 함께 검사하도록 바꾸기'],
  ['CT-002', '피격 반응 몽타주 재생'],
]) {
  fs.writeFileSync(path.join(wp2, 'tasks', `${id}.yaml`), `id: ${id}\ntitle: ${title}\ngoal: 테스트\ndone_when:\n  - 테스트\nallow:\n  - src/**\n`);
}

// WP-L0NG 계획은 main에 Commit해 둔다 (WP-T3ST 시작 흐름은 그대로 검증)
const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
g('add', '--', '.workflow/changes/WP-L0NG');
g('commit', '-q', '-m', 'plan WP-L0NG');
g('push', '-q', 'origin', 'main');

const electron = createRequire(import.meta.url)(path.join(root, 'node_modules', 'electron'));
const env = {
  ...process.env,
  WF_SMOKE_OUT: out,
  WF_STORE_DIR: store,
  WF_SMOKE_REPO: repo,
  WF_CLAUDE_EXE: path.join(root, 'scripts', 'fake-claude.js'),
  FAKE_CLAUDE_DELAY_MS: '600000',
  FAKE_CLAUDE_TICK_MS: '0',
};
let failed = 0;
const run = (step, extra = {}) => {
  const r = spawnSync(electron, [root, '--smoke-view'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, WF_SMOKE_STEP: step, ...extra } });
  const lines = r.stdout.toString().split(/\r?\n/).filter((l) => l.startsWith('[view]'));
  for (const l of lines) console.log(l);
  if (r.status !== 0) {
    failed++;
    if (!lines.length) console.log(r.stderr.toString().slice(-2000));
  }
};
const check = (name, ok, note = '') => {
  console.log(`[view] ${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
  if (!ok) failed++;
};

// 1단계에서는 CT-001은 바로 끝나야 하므로 지연 없이 시작하고, CT-002만 오래 실행되게 한다.
run('1', { FAKE_CLAUDE_DELAY_MS: '0', FAKE_CLAUDE_SLOW_IF: '사용법', FAKE_CLAUDE_SLOW_MS: '600000' });
const st = JSON.parse(fs.readFileSync(path.join(store, 'state.json'), 'utf8'));
const view = Object.values(st.repos)[0]?.view;
check('펼침 상태가 저장소별로 저장됨', !!view && view.collapsed?.includes('def') && !view.expanded?.includes('WP-L0NG'), JSON.stringify(view));
check('글자 크기 저장', st.settings.uiFontSize === 20 && st.settings.codeFontSize === 18, `${st.settings.uiFontSize}/${st.settings.codeFontSize}`);
// 2: 저장된 펼침 목록에 지금 계획에 없는 WP를 넣고(삭제 항목 무시), 다크로 다시 켠다
view.expanded = [...(view.expanded ?? []), 'WP-GONE'];
fs.writeFileSync(path.join(store, 'state.json'), JSON.stringify(st, null, 2));
run('2', { WF_SMOKE_THEME: 'dark' });
// 3·4: 실행 상태 표시 (출력 있음 / 없음)
run('3', { FAKE_CLAUDE_SLOW_IF: '사용법', FAKE_CLAUDE_SLOW_MS: '600000', FAKE_CLAUDE_TICK_MS: '1000' });
run('4', { FAKE_CLAUDE_SLOW_IF: '사용법', FAKE_CLAUDE_SLOW_MS: '600000', FAKE_CLAUDE_TICK_MS: '0', WF_SMOKE_THEME: 'light' });
// 5: 브랜치 변경
run('5', { FAKE_CLAUDE_SLOW_IF: '사용법', FAKE_CLAUDE_SLOW_MS: '600000', FAKE_CLAUDE_TICK_MS: '1000' });
// 6: 로그·Diff 별도 창
run('6', { FAKE_CLAUDE_SLOW_IF: '사용법', FAKE_CLAUDE_SLOW_MS: '600000', FAKE_CLAUDE_TICK_MS: '700' });

const all = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
const visualFile = path.join(out, 'visual.json');
const visual = fs.existsSync(visualFile) ? JSON.parse(fs.readFileSync(visualFile, 'utf8')) : [];
const missed = visual.filter((v) => !v.ok);
// 기능 검사와 시각(캡처) 검증을 나눠 보고한다. 캡처 실패는 성공으로 치지 않고 미검증으로 남긴다.
console.log(`[view] 기능 검사 ${all.filter((s) => s.ok).length}/${all.length} 통과`);
console.log(`[view] 화면 캡처 ${visual.length - missed.length}/${visual.length} 저장${missed.length ? `, 미검증 ${missed.length}: ${missed.map((v) => `${v.step}-${v.name} (${v.note})`).join(' / ')}` : ''}, 캡처: ${out}`);
process.exit(failed ? 1 : 0);
