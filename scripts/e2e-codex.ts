// 앱 안의 WP 설계(Codex) → 새 브랜치 등록 → 계획 Commit → 첫 CT 실행 E2E.
// Codex는 scripts/fake-codex.js, Claude는 scripts/fake-claude.js (실제 모델 호출 없음), 원격은 로컬 bare 저장소.
// 사용: npm run e2e:codex
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { itemLabel, resolveCodexExe } from '../src/core/codex.js';
import { parseAnswer, partialMessage } from '../src/core/drafts.js';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';
import { check, expectError, part, runParts, sleep, until } from './e2e-parts.js';

const projectRoot = path.resolve(__dirname, '../../..');
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = path.join(projectRoot, 'scripts', 'fake-claude.js');
process.env.WF_CODEX_EXE = path.join(projectRoot, 'scripts', 'fake-codex.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-codex-'));
const codexDir = (process.env.FAKE_CODEX_DIR = path.join(tmp, 'codex'));
fs.mkdirSync(codexDir);
const repo = path.join(projectRoot, '.sandbox', `codex-repo-${part}`);
const storeDir = path.join(tmp, 'store');
const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const write = (rel: string, text: string) => fs.writeFileSync(path.join(repo, rel), text);
const next = (o: unknown) => fs.writeFileSync(path.join(codexDir, 'next.json'), JSON.stringify(o));
const log = () => fs.readFileSync(path.join(codexDir, 'log.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const sent = (method: string) => log().filter((m) => m.method === method);

let svc: WorkflowService;
let id: string;
const view = () => svc.design.view(repo, id);

/** main에 계획 폴더가 없는 저장소. CT 하나만 검사하는 명령을 등록해 둔다. */
async function setup(): Promise<void> {
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  fs.rmSync(path.join(repo, '.workflow', 'changes'), { recursive: true });
  const y = path.join(repo, '.workflow', 'project.yaml');
  fs.writeFileSync(y, fs.readFileSync(y, 'utf8').replace('mode: team', 'mode: solo').replace('commands:\n', 'commands:\n  check-ct1: node scripts/check.mjs ct001\n'));
  g('commit', '-qam', 'project');
  g('push', '-q');
  svc = new WorkflowService(new LocalStore(storeDir));
  await svc.openRepo(repo);
  id = (await svc.designCreate()).id;
}
async function say(text: string): Promise<void> {
  svc.designSend(id, text);
  await until(() => !view().running);
}
const register = async () => {
  const c = await svc.designCheck(id);
  return svc.designRegister(id, { rev: c.rev, baseHash: c.baseHash! });
};
/** 저장소에 아무것도 남지 않았는지: 브랜치·HEAD·작업 트리·.workflow/changes */
const untouched = (branch = 'main') => g('branch', '--show-current') === branch && !g('status', '--porcelain') && !fs.existsSync(path.join(repo, '.workflow', 'changes'));

const parts: Record<string, () => Promise<void>> = {
  async flow() {
    await setup();
    const st = await svc.design.codex.status();
    check('Codex 로그인 상태 확인 (모델 호출 없음)', st.loggedIn && st.account === 'chatgpt · plus' && !JSON.stringify(st).includes('@'), JSON.stringify(st.account));
    check('응답 도중의 JSON에서 대화만 꺼냄', partialMessage('{"message":"안녕\\n하세\\u') === '안녕\n하세' && partialMessage('{"mess') === '' && partialMessage('읽는 중') === '읽는 중');
    let streamed = '';
    const acts = new Set<string>();
    svc.design.on('change', () => {
      streamed ||= view().partial ?? '';
      if (view().activity) acts.add(view().activity!);
    });
    await say('sub 함수를 추가하고 싶어');
    check('질문 응답: 대화만 늘고 초안은 없음', view().messages.length === 2 && !Object.keys(view().files).length);
    await say('sub와 shout만. 초안 만들어 줘');
    check('응답을 스트리밍으로 보여 줌', streamed.startsWith('요청대로') && !streamed.includes('{'), streamed);
    let v = view();
    check('초안 파일: package·CT·실행 가이드', ['package.yaml', 'tasks/CT-001.yaml', 'execution-guide.md'].every((n) => v.files[n]) && v.branch === 'feat/math-sub' && v.base === 'main' && /^WP-[A-Z0-9]{4}$/.test(v.wp));
    check('검증 명령은 등록된 이름 참조', /use: check-ct1/.test(v.files['tasks/CT-001.yaml']) && !/run:/.test(v.files['tasks/CT-001.yaml']));

    check('진행 표시: 명령 원문 대신 파일 이름', acts.has('확인 중: math.ts, README.md') && ![...acts].some((a) => /powershell|Console/i.test(a)), [...acts].join(' | '));

    const start = sent('thread/start');
    const turns = sent('turn/start');
    check('스레드는 읽기 전용·승인 없음·외부 도구 꺼짐', start.length === 1 && start[0].params.sandbox === 'read-only' && start[0].params.approvalPolicy === 'never' && start[0].params.config['mcp_servers.writer.enabled'] === false && start[0].params.config['features.apps'] === false && start[0].params.config['features.plugins'] === false);
    check('turn도 읽기 전용으로 요청', turns.length === 2 && turns.every((t) => t.params.sandboxPolicy.type === 'readOnly' && t.params.sandboxPolicy.networkAccess === false && t.params.outputSchema));
    check('파일 수정 승인 요청은 거절', log().filter((m) => m.result?.decision).every((m) => m.result.decision === 'decline') && log().some((m) => m.result?.decision));
    check('두 번째 요청에는 새 내용만 보냄', turns[1].params.input[0].text === 'sub와 shout만. 초안 만들어 줘');
    check('등록 전: 새 브랜치·패키지 파일 없음', untouched() && !g('branch', '--list', 'feat/*'));

    // 직접 고친 내용은 다음 요청에 한 번 함께 보낸다.
    v = svc.design.edit(repo, id, { rev: v.rev, file: { name: 'execution-guide.md', text: '# 고친 가이드\n' } });
    await expectError('오래된 화면에서 고치면 거부', () => svc.design.edit(repo, id, { rev: v.rev - 1, wp: 'WP-AAAA' }), /초안이 바뀌었어요/);

    // 앱 재실행
    svc.dispose();
    svc = new WorkflowService(new LocalStore(storeDir));
    await svc.openRepo(repo);
    check('앱을 다시 켜도 초안 목록과 대화가 남음', svc.design.list(repo).length === 1 && view().messages.length === 4 && view().files['execution-guide.md'] === '# 고친 가이드\n');
    await say('이대로 괜찮을까?');
    check('같은 스레드로 이어감', sent('thread/resume').at(-1)?.params.threadId === svc.design.store.get(repo, id).threadId && sent('thread/start').length === 1 && sent('thread/resume')[0].params.sandbox === 'read-only');
    check('직접 고친 초안을 함께 보냄', sent('turn/start').at(-1).params.input[0].text.includes('# 고친 가이드'));

    const c = await svc.designCheck(id);
    check('등록 전 검사 통과: 기준 ref·Commit 표시', !c.errors.length && !c.blockers.length && c.baseRef === 'origin/main' && c.baseHash === g('rev-parse', 'origin/main'), JSON.stringify([c.errors, c.blockers, c.warnings]));
    const wp = view().wp;
    const r = await svc.designRegister(id, { rev: c.rev, baseHash: c.baseHash! });
    check('등록: 기준 Commit에서 새 브랜치로 전환', g('branch', '--show-current') === 'feat/math-sub' && g('rev-parse', 'HEAD') === c.baseHash && r.wp === wp, r.message);
    check('upstream을 기준 브랜치로 잡지 않음', !g('for-each-ref', '--format=%(upstream)', 'refs/heads/feat/math-sub'));
    check('패키지는 새 브랜치 작업 트리에만 있고 Commit하지 않음', g('status', '--porcelain') === '?? .workflow/changes/' && !g('ls-tree', '-r', '--name-only', 'main', '.workflow/changes'));
    let s = await svc.snapshot();
    const p = s.packages[0];
    check('WP 목록에 등록됨 (branch 일치, 오류 없음)', !s.errors.length && p.id === wp && p.branch === s.branch && p.base === 'main' && s.planOnlyDirty === wp);
    check('등록한 초안은 목록에서 빠짐', svc.design.list(repo).length === 0);
    check('임시 폴더를 남기지 않음', !fs.readdirSync(path.join(repo, '.git', 'wf-drafts')).length);
    await expectError('계획 Commit 전에는 첫 CT 실행 차단', () => svc.start(wp, 'CT-001'), /커밋하지 않은 변경/);
    await svc.commitPlan(wp);
    const kinds: string[] = [];
    svc.on('run-event', (m) => kinds.push(`run:${m.event.type}`));
    svc.on('verify-event', (m) => kinds.push(`verify:${m.event.type}`));
    await svc.start(wp, 'CT-001', { autoResume: true });
    await until(() => kinds.includes('verify:done'));
    s = await svc.snapshot();
    check('같은 브랜치에서 첫 CT 실행 → 등록된 검증 통과 → 검토 대기', s.packages[0].tasks[0].state === 'review' && (await svc.changes(wp, 'CT-001')).verify.passed && s.branch === 'feat/math-sub');
  },

  /** 지금 체크아웃한 브랜치와 로컬 기준 브랜치가 원격 기준보다 뒤처진 저장소에서도 등록 기준으로 설계하는지 */
  async base() {
    await setup();
    const input = () => sent('turn/start').at(-1).params.input[0].text as string;
    await say('안녕');
    const h0 = g('rev-parse', 'origin/main');
    check('첫 요청에 설계 기준 ref·Commit을 알림', input().includes(`[설계 기준] origin/main (Commit ${h0})`) && input().endsWith('안녕'));
    check('작업 트리가 기준과 같으면 그대로 읽게 함', /그대로 읽어도 된다/.test(input()) && !/git show/.test(input()));

    // 다른 PC가 기준 브랜치에 새 검증 명령과 WP를 Push하고, 여기서는 Fetch만 한 상태. 로컬 main은 뒤처져 있다.
    const other = path.join(tmp, 'other-base');
    const o = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: other, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
    execFileSync('git', ['clone', '-q', `${repo}.origin.git`, other]);
    const y = path.join(other, '.workflow', 'project.yaml');
    fs.writeFileSync(y, fs.readFileSync(y, 'utf8').replace('commands:\n', 'commands:\n  check-new: node scripts/check.mjs ct001\n'));
    o('commit', '-qam', 'new command');
    o('push', '-q');
    g('fetch', '-q');
    const h1 = g('rev-parse', 'origin/main');
    await say('초안');
    check('기준이 갱신되면 다음 요청에 새 기준과 재확인을 알림', input().includes(h1) && /기준이 달라졌다/.test(input()));
    check('작업 트리가 기준과 다르면 Commit에서 읽게 함', input().includes(`git show ${h1}:<경로>`) && !/그대로 읽어도 된다/.test(input()) && g('rev-parse', 'main') === h0);
    check('Git에 없는 지침 파일은 작업 트리에서 읽게 함', /기준 Commit에 없는 지침 파일.*파일로 읽는다/.test(input()));
    await say('이대로?');
    check('기준이 그대로면 다시 보내지 않음', input() === '이대로?');
    let c = await svc.designCheck(id);
    check('알려 준 기준과 등록 기준이 같음', c.baseHash === h1 && svc.design.store.get(repo, id).knownBase?.hash === h1 && !c.warnings.some((w) => /보고 설계했는데/.test(w)));
    // 새 초안의 지침도 로컬이 아니라 기준 Commit의 project.yaml을 따른다.
    const first = id;
    id = (await svc.designCreate()).id;
    await say('안녕');
    check('지침의 검증 명령은 기준 Commit의 project.yaml', /check-new/.test(sent('thread/start').at(-1).params.developerInstructions) && !fs.readFileSync(path.join(repo, '.workflow', 'project.yaml'), 'utf8').includes('check-new'));
    id = first;
    o('commit', '-q', '--allow-empty', '-m', 'newer');
    o('push', '-q');
    g('fetch', '-q');
    c = await svc.designCheck(id);
    check('설계한 뒤 기준이 바뀌면 등록 전에 경고', c.warnings.some((w) => w.includes(h1.slice(0, 7)) && w.includes(g('rev-parse', 'origin/main').slice(0, 7))) && !c.errors.length, c.warnings.join());
    // 기준을 찾지 못하면 엉뚱한 코드로 설계하지 않는다.
    svc.design.edit(repo, id, { rev: view().rev, base: 'no-such' });
    const n = sent('turn/start').length;
    await say('이어서');
    check('기준 브랜치가 없으면 요청을 보내지 않음', /no-such를 찾지 못해/.test(view().messages.at(-1)!.text) && sent('turn/start').length === n);
    check('설계는 저장소를 바꾸지 않음', untouched() && !g('branch', '--list', 'feat/*'));
  },

  async model() {
    await setup();
    const set = (name: string, v: string) => fs.writeFileSync(path.join(codexDir, name), v);
    const last = () => view().messages.at(-1)!;
    set('model', 'gone-9');
    const st = await svc.design.codex.status(repo);
    check('상태 확인에서 쓸 수 없는 모델과 해결 방법 표시', st.loggedIn && /gone-9/.test(st.modelError ?? '') && /codex update/.test(st.modelError!) && /fake-1, fake-2/.test(st.modelError!), st.modelError);
    await say('안녕');
    check('쓸 수 없는 모델이면 요청을 보내지 않고 대화 보존', last().error === true && /gone-9/.test(last().text) && view().messages[0].text === '안녕' && !sent('thread/start').length && !sent('turn/start').length);
    const inits = sent('initialize').length;
    set('models', 'fake-1,gone-9');
    const st2 = await svc.design.codex.status(repo);
    check('CLI를 업데이트한 뒤 다시 확인하면 새로 연결', st2.model === 'gone-9' && !st2.modelError && sent('initialize').length === inits + 1);
    await say('초안');
    check('목록에 있으면 설정된 모델로 요청', !!view().files['package.yaml'] && sent('turn/start').at(-1).params.model === 'gone-9' && sent('thread/start').at(-1).params.model === 'gone-9');
    set('model', 'fake-1');
    await say('더');
    check('설정을 바꾸면 이어받은 스레드도 새 모델', sent('turn/start').at(-1).params.model === 'fake-1' && sent('thread/start').length === 1);
    set('model', '');
    await say('더');
    check('모델 설정이 없으면 기본 모델', sent('turn/start').at(-1).params.model === 'fake-1');
    set('model', 'gone-9');
    set('models', 'error');
    await say('더');
    check('목록을 받지 못하면 막지 않음', last().role === 'codex' && sent('turn/start').at(-1).params.model === 'gone-9');
    next({ mode: 'bad-model' });
    await say('더');
    check('서버의 모델 거절도 JSON 대신 해결 방법으로 표시', /fake-2/.test(last().text) && /codex update/.test(last().text) && !/[{}]/.test(last().text), last().text);
    fs.rmSync(path.join(codexDir, 'model'));
    fs.rmSync(path.join(codexDir, 'models'));
    await say('다시');
    check('모델 오류 뒤 다시 연결해 같은 스레드로 이어감', last().role === 'codex' && sent('thread/start').length === 1);
    // 진행 표시 문구
    const label = (command: string, commandActions?: unknown) => itemLabel({ type: 'commandExecution', command, commandActions });
    check('진행 표시: 파일이 많으면 줄임', label('git show abc:Source/LB/A.h; cat B.cpp C.md D.yaml') === '확인 중: A.h, B.cpp, C.md 외 1개', label('git show abc:Source/LB/A.h; cat B.cpp C.md D.yaml'));
    check('진행 표시: 파일 이름이 없으면 검색어나 짧은 문구', label('rg x', [{ type: 'search', query: 'IsDead' }]) === '검색 중: IsDead' && label('"C:\\x\\powershell.exe" -Command "git status"') === '저장소를 확인하는 중');
  },

  async invalid() {
    await setup();
    const partialPlan = parseAnswer(JSON.stringify({ message: '답', plan: { title: 't', description: 'd', branch: 'fix/x', verify: [], tasks: [{ title: 't' }], editor_guide: [], execution_guide: null } }));
    check('안쪽 항목이 빠진 초안은 대화만 살림', partialPlan.bad === true && partialPlan.message === '답' && !partialPlan.plan);
    await expectError('초안 없이 등록 불가', register, /package\.yaml이 없어요/);
    const bad: [string, unknown, RegExp][] = [
      ['등록되지 않은 검증 명령', { verify: [{ kind: 'use', name: null, value: 'nope' }] }, /commands에 'nope'/],
      ['잘못된 브랜치 이름', { branch: 'Feature/Bad Name' }, /브랜치 이름/],
      ['기준 브랜치와 같은 이름', { branch: 'main' }, /브랜치 이름/],
      ['CT 없음', { tasks: [] }, /CT가 하나 이상/],
      ['없는 CT를 가리키는 에디터 안내', { editor_guide: [{ gate: 'before_commit', ct: 'CT-009', title: 'x', items: [{ target: null, action: 'a', expected: 'b', restart_editor: false }] }] }, /CT-009/],
    ];
    const task = (o: object) => ({ tasks: [{ title: 't', goal: 'g', done_when: ['d'], allow: ['src/math.ts'], context: [], verify: [], ...o }] });
    bad.push(['저장소 밖 경로', task({ allow: ['../other/x.ts'] }), /상대 경로/], ['절대 경로 참고', task({ context: ['C:/x.ts'] }), /상대 경로/], ['보호 경로', task({ allow: ['protected/config.ini'] }), /보호 경로/]);
    for (const [name, plan, re] of bad) {
      next({ mode: 'plan', plan });
      await say('초안');
      await expectError(`${name} → 등록 거부`, register, re);
    }
    await say('초안');
    let v = view();
    const ct = 'tasks/CT-001.yaml';
    v = svc.design.edit(repo, id, { rev: v.rev, file: { name: ct, text: v.files[ct].replace('use: check-ct1', 'run: del /q *') } });
    await expectError('직접 쓴 명령(run) → 등록 거부', register, /use로 참조/);
    v = svc.design.edit(repo, id, { rev: v.rev, file: { name: ct, text: 'id: [' } });
    await expectError('깨진 YAML → 등록 거부', register, /YAML을 읽지 못했어요/);
    await expectError('목록에 없는 파일은 고칠 수 없음', () => svc.design.edit(repo, id, { rev: v.rev, file: { name: '../../x.yaml', text: '' } }), /고칠 수 없는 파일/);
    await say('초안');
    v = svc.design.edit(repo, id, { rev: view().rev, base: 'other' });
    svc.design.edit(repo, id, { rev: v.rev, file: { name: 'package.yaml', text: v.files['package.yaml'].replace(/^base:.*\n/m, '') } });
    g('branch', 'other');
    await expectError('base를 지운 초안 → 등록 거부', register, /base가 없어요/);
    g('branch', '-D', 'other');
    svc.design.edit(repo, id, { rev: view().rev, base: 'main' });
    v = svc.design.edit(repo, id, { rev: view().rev, wp: '../WP-X' });
    await expectError('경로가 되는 WP ID → 등록 거부', register, /WP-XXXX 형식/);
    // Unreal 프로젝트면 에디터 안내가 필요하다.
    write('Game.uproject', '{}');
    g('add', '-A');
    g('commit', '-qm', 'ue');
    g('push', '-q');
    svc.design.edit(repo, id, { rev: v.rev, wp: 'WP-A2B3' });
    await expectError('Unreal: editor-guide 없으면 등록 거부', register, /editor-guide\.yaml이 필요/);
    check('거부된 등록은 브랜치·파일을 남기지 않음', untouched() && !g('branch', '--list', 'feat/*'));
    check('거부 뒤에도 초안은 그대로', view().wp === 'WP-A2B3' && !!view().files[ct]);
  },

  async conflicts() {
    await setup();
    await say('초안');
    // 다른 브랜치에만 있는 WP ID
    g('switch', '-q', '-c', 'feat/other');
    fs.mkdirSync(path.join(repo, '.workflow/changes/WP-B4C5'), { recursive: true });
    write('.workflow/changes/WP-B4C5/package.yaml', 'id: WP-B4C5\ntitle: x\nbranch: feat/other\n');
    g('add', '-A');
    g('commit', '-qm', 'other');
    g('switch', '-q', 'main');
    svc.design.edit(repo, id, { rev: view().rev, wp: 'WP-B4C5' });
    await expectError('다른 브랜치에서 쓰는 WP ID → 거부', register, /이미 쓰고 있는 WP ID.*feat\/other/);
    svc.design.edit(repo, id, { rev: view().rev, wp: 'WP-C6D7', branch: 'feat/other' });
    await expectError('로컬에 있는 브랜치 이름 → 거부', register, /로컬에 feat\/other 브랜치가 이미 있어요/);
    // 앱이 아직 모르는 원격 브랜치: 등록할 때 원격을 확인한다.
    execFileSync('git', ['branch', 'feat/remote-only', 'main'], { cwd: `${repo}.origin.git` });
    svc.design.edit(repo, id, { rev: view().rev, branch: 'feat/remote-only' });
    await expectError('원격에만 있는 브랜치 이름 → 거부', register, /원격 origin에 feat\/remote-only/);
    svc.design.edit(repo, id, { rev: view().rev, branch: 'feat/free-name' });
    write('src/math.ts', '// 사용자 수정\n');
    await expectError('미커밋 사용자 변경 → 거부', register, /미커밋 변경 1개/);
    check('사용자 변경을 stash·폐기하지 않음', fs.readFileSync(path.join(repo, 'src/math.ts'), 'utf8') === '// 사용자 수정\n' && !g('stash', 'list') && g('branch', '--show-current') === 'main');
    g('checkout', '-q', '--', 'src/math.ts');
    write('.git/MERGE_HEAD', `${g('rev-parse', 'HEAD')}\n`);
    await expectError('진행 중인 Git 작업 → 거부', register, /merge/i);
    fs.rmSync(path.join(repo, '.git/MERGE_HEAD'));

    const c = await svc.designCheck(id);
    svc.design.edit(repo, id, { rev: view().rev, file: { name: 'execution-guide.md', text: '바뀜\n' } });
    await expectError('미리 본 뒤 초안이 바뀜 → 거부', () => svc.designRegister(id, { rev: c.rev, baseHash: c.baseHash! }), /초안이 바뀌었어요/);
    // 다른 PC에서 기준 브랜치에 Push한 상황
    const other = path.join(tmp, 'other');
    execFileSync('git', ['clone', '-q', `${repo}.origin.git`, other]);
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'newer'], { cwd: other });
    execFileSync('git', ['push', '-q'], { cwd: other });
    const c2 = await svc.designCheck(id);
    await expectError('확인한 뒤 기준 브랜치가 갱신됨 → 거부', () => svc.designRegister(id, { rev: c2.rev, baseHash: c2.baseHash! }), /기준 브랜치 origin\/main가 갱신/);
    check('거부된 등록은 브랜치·파일을 남기지 않음', untouched() && !g('branch', '--list', 'feat/free-name'));
    await register();
    check('이름을 바꿔 다시 등록 → 갱신된 기준에서 생성', g('branch', '--show-current') === 'feat/free-name' && g('log', '-1', '--format=%s') === 'newer');
    // 기준 브랜치가 아닌 곳에서도 등록할 수 있고, 이전 작업 브랜치에는 쓰지 않는다.
    const wp = (await svc.snapshot()).packages[0].id;
    await svc.commitPlan(wp);
    id = (await svc.designCreate()).id;
    await say('초안');
    await register();
    check('이전 작업 브랜치에서 등록해도 기준에서 새 브랜치 생성', g('merge-base', 'HEAD', 'feat/free-name') === g('rev-parse', 'HEAD') && !fs.existsSync(path.join(repo, '.workflow/changes', wp)));
    check('이전 작업 브랜치는 그대로', g('ls-tree', '--name-only', 'feat/free-name', '.workflow/changes/') === `.workflow/changes/${wp}`);
  },

  async failures() {
    await setup();
    await say('초안');
    // 브랜치 생성 실패: 같은 이름의 상위 ref
    g('branch', 'feat');
    await expectError('브랜치 생성 실패 → 이유와 브랜치 미생성 표시', register, /브랜치를 만들지 못했어요[\s\S]*브랜치는 만들어지지 않았어요/);
    check('생성 실패 후 초안·저장소 그대로', view().attempt?.created === false && !!view().files['package.yaml'] && untouched());
    g('branch', '-D', 'feat');
    // 패키지 저장 실패: 마지막 옮기기에서 오류
    const rename = fs.renameSync;
    fs.renameSync = (a, b) => {
      if (String(b).includes('changes')) throw new Error('EPERM: 잠긴 폴더');
      rename(a, b);
    };
    await expectError('패키지 저장 실패 → 브랜치 생성 여부 표시', register, /EPERM[\s\S]*feat\/math-sub 브랜치는 만들어졌고/);
    fs.renameSync = rename;
    const a = view().attempt!;
    const s = await svc.snapshot();
    check('반쪽 패키지가 목록에 없음', !s.packages.length && !s.errors.length && s.clean && s.branch === 'feat/math-sub');
    check('재시도에 필요한 상태 저장', a.created && a.branch === 'feat/math-sub' && a.baseHash === g('rev-parse', 'origin/main'));
    const c = await svc.designCheck(id);
    check('검사: 만든 브랜치에 이어서 등록 가능', c.retry === true && !c.errors.length, c.errors.join());
    g('commit', '-q', '--allow-empty', '-m', 'user');
    await expectError('그 브랜치에 Commit이 생기면 다시 쓰지 않음', register, /브랜치가 이미 있어요/);
    g('reset', '-q', '--soft', 'HEAD~1');
    g('switch', '-q', 'main');
    await register();
    check('재시도 성공', (await svc.snapshot()).packages[0]?.branch === 'feat/math-sub' && g('branch', '--show-current') === 'feat/math-sub');
  },

  /** .git과 작업 트리의 드라이브가 다른 worktree */
  async volume() {
    await setup();
    await say('초안');
    const rename = fs.renameSync;
    let blocked = 0;
    fs.renameSync = (a, b) => {
      if (String(a).includes('wf-drafts')) {
        blocked++;
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      }
      rename(a, b);
    };
    await register();
    fs.renameSync = rename;
    const s = await svc.snapshot();
    check('볼륨이 달라도 등록', blocked === 1 && s.packages.length === 1 && !s.errors.length && s.planOnlyDirty === s.packages[0].id);
    check('임시 폴더를 남기지 않음', fs.readdirSync(path.join(repo, '.workflow')).sort().join() === 'changes,project.yaml' && !fs.readdirSync(path.join(repo, '.git', 'wf-drafts')).length);
  },

  async save() {
    await setup();
    const rename = fs.renameSync;
    const block = () => {
      fs.renameSync = (a, b) => {
        if (String(b).includes('drafts')) throw new Error('EPERM: 잠긴 파일');
        rename(a, b);
      };
    };
    svc.designSend(id, '초안');
    await until(() => !!view().partial);
    block();
    await until(() => !view().running);
    let v = view();
    check('저장 실패: 응답과 초안을 보존하고 이유 표시', !!v.files['package.yaml'] && v.messages.some((m) => m.role === 'codex') && /저장하지 못해/.test(v.messages.at(-1)!.text) && !v.interrupted, v.messages.at(-1)!.text);
    check('목록에도 받은 초안이 보임', svc.design.list(repo)[0].hasPlan);
    fs.renameSync = rename;
    v = view();
    check('저장할 수 있게 되면 파일에 쓰고 안내를 지움', v.messages.at(-1)!.role === 'codex' && !!JSON.parse(fs.readFileSync(path.join(storeDir, 'drafts', `${id}.json`), 'utf8')).files['package.yaml']);
    svc.designSend(id, '더');
    await until(() => !!view().partial);
    svc.design.remove(repo, id);
    await until(() => !svc.design.isRunning(id));
    check('응답 중 지운 초안은 되살리지 않음', !svc.design.list(repo).length && !fs.existsSync(path.join(storeDir, 'drafts', `${id}.json`)));
  },

  async turns() {
    await setup();
    next({ mode: 'stale' });
    await say('안녕');
    check('앞선 요청의 늦은 답을 이번 답으로 쓰지 않음', /완료 기준이/.test(view().messages.at(-1)!.text) && view().messages.length === 2, view().messages.at(-1)!.text);
    process.env.WF_CODEX_START_MS = '500';
    next({ mode: 'no-start' });
    await say('답이 늦은 요청');
    check('turn/start 시간 초과 → 이유 표시', /응답하지 않아요/.test(view().messages.at(-1)!.text));
    delete process.env.WF_CODEX_START_MS;
    check('읽기 전용 세션에서는 hook도 끔', sent('thread/start').at(-1).params.config['features.hooks'] === false);
    const inits = sent('initialize').length;
    await say('초안');
    check('시간 초과 뒤에는 새 연결에서 같은 스레드로 이어감', sent('initialize').length === inits + 1 && view().messages.at(-1)!.role === 'codex' && !!view().files['package.yaml'] && sent('thread/start').length === 1);
    // 앱을 다시 켠 뒤 이어받기가 잠깐 실패하는 상황
    svc.dispose();
    svc = new WorkflowService(new LocalStore(storeDir));
    await svc.openRepo(repo);
    const thread = svc.design.store.get(repo, id).threadId;
    fs.writeFileSync(path.join(codexDir, 'resume-error'), 'server overloaded, try again');
    await say('이어서');
    check('일시적인 이어받기 실패는 새 대화로 바꾸지 않음', view().messages.at(-1)!.error === true && /overloaded/.test(view().messages.at(-1)!.text) && sent('thread/start').length === 1 && svc.design.store.get(repo, id).threadId === thread, view().messages.at(-1)!.text);
    fs.rmSync(path.join(codexDir, 'resume-error'));
    await say('다시');
    check('다시 요청하면 같은 대화로 이어감', view().messages.at(-1)!.role === 'codex' && sent('turn/start').at(-1).params.threadId === thread && sent('thread/start').length === 1);
  },

  async pie() {
    await setup();
    const pie = { map: '/Game/LB/Maps/Lvl_Test-01', net_mode: 'listen_server', clients: 1, inputs: [], steps: ['기다린다'], expect: [{ on: 'server', text: 'Pawn이 있음' }] };
    const solo = { ...pie, net_mode: 'standalone', clients: null, inputs: [{ id: 'move', action: '/Game/LB/IA_Move', value: { x: 1, y: null, z: null }, hold_ms: null }], expect: [{ on: 'standalone', text: '움직임' }] };
    const guide = (...pies: unknown[]) => [{ gate: 'before_pr', ct: null, title: '확인', items: pies.map((p) => ({ target: null, action: 'PIE 확인', expected: '정상', restart_editor: false, pie: p })) }];
    next({ mode: 'plan', plan: { editor_guide: guide(pie, solo, null) } });
    await say('PIE 확인도 넣어 줘');
    const y = view().files['editor-guide.yaml'];
    const c = await svc.designCheck(id);
    check('설계 초안의 pie를 앱이 읽는 형식으로 저장', !c.errors.length && y.split('pie:').length === 3 && !y.includes('null') && /hold_ms|inputs: \[\]/.test(y) === false, `${c.errors.join()} ${y}`);
    check('지침과 응답 형식에 pie가 있음', /pie는 빼 달라는 요청이 없으면/.test(sent('thread/start').at(-1).params.developerInstructions) && JSON.stringify(sent('turn/start').at(-1).params.outputSchema).includes('net_mode'));
    next({ mode: 'plan', plan: { editor_guide: guide(pie, null, null) } });
    await say('다시');
    check('재설계로 pie가 빠지면 알림', /pie\) 1개가 빠졌어요/.test(view().messages.at(-1)!.text) && view().messages.at(-1)!.error === true, view().messages.at(-1)!.text);
    next({ mode: 'plan', plan: { editor_guide: guide(pie) } });
    await say('한 번 더');
    check('pie가 그대로면 알리지 않음', view().messages.at(-1)!.role === 'codex');
  },

  async codex() {
    await setup();
    fs.writeFileSync(path.join(codexDir, 'auth'), 'logged-out');
    await say('안녕');
    check('미로그인 → 이유 표시, 대화 보존', /로그인되어 있지 않아요/.test(view().messages.at(-1)!.text) && view().messages[0].text === '안녕' && !sent('turn/start').length, view().messages.at(-1)!.text);
    fs.rmSync(path.join(codexDir, 'auth'));
    await say('초안');
    const files = JSON.stringify(view().files);
    next({ mode: 'crash' });
    await say('더 나눠 줘');
    check('연결이 끊겨도 초안과 받은 내용 보존', JSON.stringify(view().files) === files && /연결이 끊겼어요/.test(view().messages.at(-1)!.text) && view().messages.at(-2)!.text.startsWith('절반만 온 응답'), view().messages.at(-1)!.text);
    await say('다시');
    check('다음 요청에서 다시 연결해 같은 스레드로 이어감', view().messages.at(-1)!.role === 'codex' && sent('thread/resume').length === 1);
    next({ mode: 'hang' });
    svc.designSend(id, '오래 걸리는 요청');
    await until(() => !!view().partial);
    check('응답을 기다리는 설계를 앱 종료 확인에 알림', svc.design.runningTitles.join() === '뺄셈과 문자열 유틸' && !svc.activities.length);
    await expectError('응답 중에는 두 번 보낼 수 없음', () => svc.designSend(id, '또'), /응답하는 중/);
    await expectError('응답 중에는 초안을 고칠 수 없음', () => svc.design.edit(repo, id, { rev: view().rev, branch: 'feat/x' }), /응답하는 중/);
    svc.design.cancel(id);
    await until(() => !view().running);
    check('취소 → turn/interrupt, 초안 보존', sent('turn/interrupt').length === 1 && /취소했어요/.test(view().messages.at(-1)!.text) && !view().messages.at(-1)!.error && JSON.stringify(view().files) === files);
    next({ mode: 'fail' });
    await say('한도');
    check('Codex 오류 이유 표시', /사용량 한도/.test(view().messages.at(-1)!.text) && view().messages.at(-1)!.error === true, view().messages.at(-1)!.text);
    next({ mode: 'garbage' });
    await say('형식');
    check('형식이 다른 응답 → 대화만 살리고 초안 유지', view().messages.at(-2)!.text === '형식이 다른 응답이에요.' && JSON.stringify(view().files) === files);
    // 응답 중 앱 종료
    next({ mode: 'hang' });
    svc.designSend(id, '끝나기 전에 닫음');
    await until(() => !!view().partial);
    const crashed = JSON.stringify(svc.design.store.get(repo, id));
    svc.dispose();
    await until(() => !view().running);
    fs.writeFileSync(path.join(storeDir, 'drafts', `${id}.json`), crashed);
    fs.rmSync(path.join(codexDir, 'threads.json'));
    svc = new WorkflowService(new LocalStore(storeDir));
    await svc.openRepo(repo);
    check('응답 전에 앱이 꺼졌으면 알려 줌', view().interrupted === true);
    await say('이어서');
    const last = sent('turn/start').at(-1).params.input[0].text as string;
    check('스레드 기록이 없으면 저장한 초안으로 새 대화', view().messages.some((m) => /새 대화를 시작했어요/.test(m.text)) && last.includes('### package.yaml') && last.endsWith('이어서') && !view().interrupted);
    next({ mode: 'ignore-interrupt' });
    svc.designSend(id, '중단에 답하지 않음');
    await until(() => !!view().partial);
    svc.design.cancel(id);
    check('중단에 답하지 않으면 연결을 끊어 취소', (await until(() => !view().running)) && /취소했어요/.test(view().messages.at(-1)!.text));
    // 읽기 전용이 아닌 세션이 열리면 요청을 보내지 않는다.
    id = (await svc.designCreate()).id;
    const n = sent('turn/start').length;
    next({ mode: 'writable' });
    await say('쓰기 가능 세션');
    check('읽기 전용으로 열리지 않으면 중단', /읽기 전용으로 열지 못해/.test(view().messages.at(-1)!.text) && sent('turn/start').length === n);
    fs.rmSync(path.join(codexDir, 'next.json'), { force: true });
    svc.design.remove(repo, id);
    check('초안 삭제', svc.design.list(repo).length === 1 && untouched());
    const exe = process.env.WF_CODEX_EXE;
    delete process.env.WF_CODEX_EXE;
    await expectError('테스트 모드에서 fake가 없으면 실제 Codex로 넘어가지 않음', () => resolveCodexExe(), /실제 Codex 실행을 막았어요/);
    process.env.WF_CODEX_EXE = 'C:\\Windows\\System32\\cmd.exe';
    await expectError('테스트 모드에서 .js가 아닌 실행 파일 거부', () => resolveCodexExe(), /실제 Codex 실행을 막았어요/);
    process.env.WF_CODEX_EXE = exe;
    await sleep(50);
  },
};

runParts(__filename, parts);
