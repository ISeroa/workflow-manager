// Editor Guide의 PIE 위임 E2E. Claude·Codex·에디터 모두 가짜다 (실제 모델 호출·실제 에디터 조작 없음).
// 사용: npm run e2e:pie
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lockEditor, PieSession, resolveNarsha } from '../src/core/pie.js';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';
import { claudeEventUsage, claudeQueryUsage, codexUsage, mergeUsage, usageView } from '../src/core/usage.js';
import { loadWorkflow } from '../src/core/workflow.js';
import type { PieModel } from '../src/shared/types.js';
import { check, expectError, part, runParts, sleep, until } from './e2e-parts.js';
import { PIE_GUIDE, PIE_MULTI_INPUT, PIE_SOLO_INPUT } from './pie-guide.js';

const projectRoot = path.resolve(__dirname, '../../..');
const script = (n: string) => path.join(projectRoot, 'scripts', n);
const WP = 'WP-T3ST';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-pie-'));
const sub = (n: string) => (fs.mkdirSync(path.join(tmp, n)), path.join(tmp, n));
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = script('fake-claude.js');
process.env.WF_CODEX_EXE = script('fake-codex.js');
process.env.WF_NARSHA_EXE = script('fake-narsha.js');
const codexDir = (process.env.FAKE_CODEX_DIR = sub('codex'));
const editorDir = (process.env.FAKE_NARSHA_DIR = sub('editor'));
const modelDir = (process.env.FAKE_PIE_DIR = sub('model'));
const promptLog = (process.env.FAKE_CLAUDE_PROMPT_LOG = path.join(tmp, 'prompts.ndjson'));
const usageFile = (process.env.FAKE_CLAUDE_USAGE_FILE = path.join(tmp, 'usage.json'));
const limitFile = (process.env.FAKE_CLAUDE_LIMIT_FILE = path.join(tmp, 'limit.json'));
const authFile = (process.env.FAKE_CLAUDE_AUTH_FILE = path.join(tmp, 'auth'));
const repo = path.join(projectRoot, '.sandbox', `pie-repo-${part}`);
const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

const put = (dir: string, n: string, o: unknown) => fs.writeFileSync(path.join(dir, n), typeof o === 'string' ? o : JSON.stringify(o));
const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const editorCalls = () => lines(path.join(editorDir, 'calls.ndjson')).map((c) => c.operation ?? c.name);
const editor = () => JSON.parse(fs.readFileSync(path.join(editorDir, 'editor.json'), 'utf8'));
const model = () => lines(path.join(modelDir, 'model.ndjson'));
const claudeRuns = () => lines(promptLog);
const codexTurns = () => lines(path.join(codexDir, 'log.ndjson')).filter((m) => m.method === 'turn/start');
const requests = () => `claude ${claudeRuns().length} codex ${codexTurns().length}`;

let svc: WorkflowService;
function reset(e: object = {}, mode: object = {}) {
  for (const d of [editorDir, modelDir, codexDir]) for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f), { force: true });
  for (const f of [promptLog, usageFile, limitFile, authFile]) fs.rmSync(f, { force: true });
  put(editorDir, 'editor.json', e);
  put(editorDir, 'mode.json', mode);
}
async function fresh() {
  execFileSync('node', [script('make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, '.workflow', 'changes', WP, 'editor-guide.yaml'), PIE_GUIDE);
  reset();
  svc = new WorkflowService(new LocalStore(path.join(tmp, 'store')));
  await svc.openRepo(repo);
  await svc.startPackage(WP);
}
function commitCt1() {
  fs.appendFileSync(path.join(repo, 'src', 'math.ts'), '\nexport const sub = (a: number, b: number) => a - b;\n');
  g('add', '-A');
  g('commit', '-q', '-m', `CT-001: 뺄셈\n\nWorkflow-Package: ${WP}\nWorkflow-Task: CT-001`);
}
const step = async () => (await svc.snapshot()).packages[0].guide!.find((s) => s.id === 'E01')!;
const run = async () => (await step()).items[0].pieRun;
const idle = () => until(() => !svc.activities.some((a) => a.kind === 'pie'), 60_000);
async function go(m: PieModel, script?: unknown) {
  if (script) put(modelDir, 'script.json', script);
  await svc.pieStart(WP, 'E01', 0, m);
  await idle();
  return (await run())!;
}
const report = (a: [string, string, string[]][]) => ['pie_report', { summary: '요약', conditions: a.map(([id, result, evidence]) => ({ id, result, observed: '값', evidence })) }];

const parts: Record<string, () => Promise<void>> = {
  async yaml() {
    await fresh();
    const file = path.join(repo, '.workflow', 'changes', WP, 'editor-guide.yaml');
    const load = (t: string) => {
      fs.writeFileSync(file, t);
      return loadWorkflow(repo);
    };
    const plain = PIE_GUIDE.replace(/        pie:\n(?: {10,}.*\n)+/, '');
    const w0 = load(plain);
    const old = { id: 'E02', after: undefined, beforeCommit: undefined, beforePr: true, title: '최종 PIE 확인', items: [{ target: undefined, action: '전체 확인', expected: '정상 동작', restartEditor: false }] };
    const sha = (await import('node:crypto')).createHash('sha1').update(JSON.stringify(old)).digest('hex');
    check('pie가 없는 기존 YAML은 그대로 읽고 확인 기록 해시도 같음', w0.errors.length === 0 && w0.packages[0].editorGuide!.every((s) => s.items.every((i) => !i.pie)) && w0.packages[0].editorGuide![1].hash === sha, w0.errors.join());
    const w1 = load(PIE_MULTI_INPUT);
    const spec = w1.packages[0].editorGuide![0].items[0].pie;
    check('pie 설정 읽기', w1.errors.length === 0 && spec?.map === '/Game/LB/Maps/Lvl_GameplayTest' && spec.clients === 1 && spec.expect[1].on === 'client1' && spec.inputs[0].value.x === 1, w1.errors.join());
    check('자연어에 PIE가 있어도 설정이 없으면 맡길 수 없음', !w1.packages[0].editorGuide![0].items[1].pie);
    for (const p of ['/Game/LB/Maps/Lvl_Test-01', '/Game/던전/Lvl_시험장']) {
      const w = load(PIE_GUIDE.replace('map: /Game/LB/Maps/Lvl_GameplayTest\n          net', `map: ${p}\n          net`));
      check(`Unreal이 허용하는 맵 경로: ${p}`, !w.errors.length && w.packages[0].editorGuide![0].items[0].pie?.map === p, w.errors.join());
    }
    const bad: [string, string, string, RegExp][] = [
      ['상위 폴더로 나가는 경로', 'map: /Game/LB/Maps/Lvl_GameplayTest\n          net', 'map: /Game/../Engine/Maps/Entry\n          net', /맵 경로/],
      ['빈 폴더 이름', 'map: /Game/LB/Maps/Lvl_GameplayTest\n          net', 'map: /Game//Lvl_A\n          net', /맵 경로/],
      ['맵 경로', 'map: /Game/LB/Maps/Lvl_GameplayTest\n          net', 'map: Lvl_GameplayTest\n          net', /맵 경로/],
      ['네트워크 모드', 'net_mode: listen_server', 'net_mode: lan', /net_mode/],
      ['클라이언트 수', 'clients: 1', 'clients: 9', /clients/],
      ['관찰할 쪽', 'on: client1', 'on: client2', /on은 server, client1/],
      ['알 수 없는 항목', 'clients: 1', 'clients: 1\n          test: LB.Attack', /알 수 없는 항목 test/],
      ['입력 경로', 'action: /Game/LB/Input/IA_NormalATK', 'action: quit', /Input Action/],
    ];
    for (const [name, from, to, re] of bad) {
      const e = load(PIE_MULTI_INPUT.replace(from, to)).errors;
      check(`잘못된 pie는 오류: ${name}`, e.some((x) => re.test(x)), e[0]);
    }
  },

  async usage() {
    const now = Date.parse('2026-12-30T05:00:00Z');
    const q = claudeQueryUsage([{ kind: 'session', percent: 68, resets_at: '2026-12-30T07:10:00+00:00' }, { kind: 'weekly_all', group: 'weekly' }], now);
    check('Claude 조회 값: 남은 비율과 초기화 시각', q.windows[0].label === '5시간 한도' && q.windows[0].remaining === 32 && q.windows[0].resetsAt === Date.parse('2026-12-30T07:10:00Z'));
    check('빠진 값은 채우지 않음', q.windows[1].remaining === undefined && q.windows[1].resetsAt === undefined);
    const ev = claudeEventUsage({ status: 'allowed', rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 0.21, resetsAt: now / 1000 + 60 }, seven_day: { utilization: 0.05, resetsAt: now / 1000 - 60 } } }, now)!;
    const v = usageView(ev, now, false);
    check('이벤트 값은 마지막 확인 값, 만료된 구간은 확인 불가', v.state === 'last' && v.windows[0].remaining === 79 && v.windows[1].expired === true && v.windows[1].remaining === undefined);
    check('모두 만료되면 확인 불가', usageView(ev, now + 120_000, false).state === 'none');
    const bare = claudeEventUsage({ status: 'allowed', rateLimitType: 'five_hour' }, now)!;
    check('utilization·resetsAt이 없는 이벤트는 확인 불가', usageView(bare, now, false).state === 'none' && bare.windows[0].remaining === undefined);
    const rej = claudeEventUsage({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: now / 1000 + 60 }, now)!;
    check('한도 도달은 초기화 전까지만', usageView(rej, now, false).limited && !usageView(rej, now + 120_000, false).limited);
    const both = claudeEventUsage({ status: 'rejected', rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 1, resetsAt: now / 1000 + 60 }, seven_day: { utilization: 0.4, resetsAt: now / 1000 + 86_400 } } }, now)!;
    check('찬 구간이 초기화되면 다른 구간이 남아도 도달이 아님', usageView(both, now, false).limited && !usageView(both, now + 120_000, false).limited);
    const hidden = codexUsage({ ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 50, resetsAt: now / 1000 + 60 }, secondary: { usedPercent: 10, resetsAt: now / 1000 + 86_400 } } }, now);
    check('찬 구간을 모르면 한 구간이 초기화될 때까지만 도달', usageView(hidden, now, false).limited && !usageView(hidden, now + 120_000, false).limited);
    const asked = { ...claudeQueryUsage([{ kind: 'session', percent: 68, resets_at: new Date(now + 60_000).toISOString() }, { kind: 'weekly_all', percent: 10, resets_at: new Date(now + 86_400_000).toISOString() }], now - 1000), account: 'a' };
    const event = (o: object, account = 'a') => claudeEventUsage({ status: 'allowed', rateLimitType: 'five_hour', ...o }, now, account)!;
    const kept = mergeUsage(asked, event({ resetsAt: now / 1000 + 60 }));
    check('비율이 없는 알림은 조회한 값을 지우지 않고 원래 시각을 남김', kept.windows.length === 2 && kept.windows[0].remaining === 32 && kept.windows[0].at === now - 1000 && kept.windows[1].remaining === 90 && kept.windows[1].at === now - 1000, JSON.stringify(kept));
    const newer = mergeUsage(asked, event({ utilization: 0.8, resetsAt: now / 1000 + 60 }));
    check('알림의 새 비율이 앞섬', newer.windows[0].remaining === 20 && newer.windows[0].at === undefined);
    check('새 구간에는 예전 비율을 쓰지 않음', mergeUsage(asked, event({ resetsAt: now / 1000 + 18_000 })).windows[0].remaining === undefined);
    const hit = mergeUsage(asked, event({ status: 'rejected', resetsAt: now / 1000 + 60 }));
    check('한도 도달 알림이면 예전 남은 비율을 쓰지 않음', hit.limited && hit.windows[0].remaining === undefined && !usageView(hit, now + 120_000, false).limited);
    check('다른 계정의 값과는 합치지 않음', mergeUsage(asked, event({}, 'b')).windows.length === 1);
    const cx = codexUsage({ rateLimits: { primary: { usedPercent: 66, windowDurationMins: 300, resetsAt: now / 1000 + 60 }, secondary: { usedPercent: 10, windowDurationMins: null, resetsAt: null } } }, now);
    check('Codex는 돌아온 구간만 표시', cx.windows.length === 2 && cx.windows[0].remaining === 34 && /구간 확인 불가/.test(cx.windows[1].label) && cx.windows[1].resetsAt === undefined);
    check('Codex 한도 도달', codexUsage({ rateLimits: { primary: { usedPercent: 100 }, rateLimitReachedType: 'rate_limit_reached' } }, now).limited);

    await fresh();
    let c = await svc.modelUsage('claude');
    let x = await svc.modelUsage('codex');
    check('조회할 수 없으면 확인 불가', c.state === 'none' && x.state === 'none' && c.login === 'in' && x.login === 'in' && !!c.note && !!x.note, `${c.note} / ${x.note}`);
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    put(tmp, 'usage.json', [{ kind: 'session', percent: 11, resets_at: soon }]);
    put(codexDir, 'limits.json', { rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } });
    c = await svc.modelUsage('claude');
    x = await svc.modelUsage('codex');
    check('조회되면 최신 값', c.state === 'now' && c.windows[0].remaining === 89 && x.state === 'now' && x.windows[0].remaining === 60);
    fs.rmSync(usageFile);
    fs.rmSync(path.join(codexDir, 'limits.json'));
    c = await svc.modelUsage('claude');
    x = await svc.modelUsage('codex');
    check('다시 조회하지 못하면 마지막 확인 값으로 구분', c.state === 'last' && c.windows[0].remaining === 89 && x.state === 'last' && !!c.at);
    const raw = fs.readFileSync(path.join(tmp, 'store', 'state.json'), 'utf8');
    check('계정 이름은 저장하지 않음', !raw.includes('fake@example.invalid'));
    svc.store.setUsage('claude', { ...svc.store.getUsage('claude')!, account: 'other' });
    c = await svc.modelUsage('claude');
    check('다른 계정의 마지막 값은 보여 주지 않음', c.state === 'none' && !c.windows.length, c.note);
    put(tmp, 'auth', 'logged-out');
    put(codexDir, 'auth', 'logged-out');
    check('로그아웃 구분', (await svc.modelUsage('claude')).login === 'out' && (await svc.modelUsage('codex')).login === 'out');
    const methods = lines(path.join(codexDir, 'log.ndjson')).map((m) => m.method);
    check('사용량 조회만으로는 모델 요청 0회, 크레딧 사용 없음', requests() === 'claude 0 codex 0' && !methods.some((m: string) => /consume|thread|turn/.test(m ?? '')), requests());
  },

  async models() {
    await fresh();
    await expectError('확인 시점 전에는 맡길 수 없음', () => svc.pieStart(WP, 'E01', 0, 'claude'), /확인할 시점/);
    commitCt1();
    await expectError('설정이 없는 항목은 맡길 수 없음', () => svc.pieStart(WP, 'E01', 1, 'claude'), /PIE 실행 설정/);
    check('확인만 하면 에디터를 바꾸지 않음', (await svc.pieCheck(WP, 'E01', 0)).ready && editorCalls().every((o) => o === 'ue_check_health'));
    check('실행 전 모델 요청 0회', requests() === 'claude 0 codex 0', requests());

    let contract = '';
    for (const m of ['claude', 'codex'] as const) {
      // 이전 PIE가 남긴 종료 로그를 이번 PIE의 종료로 착각하면 정리하지 않는다.
      reset({ log: [{ at: '2026-01-01T00:00:00.000Z', message: 'Shutting down PIE online subsystems' }] });
      const r = await go(m);
      check(`${m}: 통과와 실행 모델`, r.status === 'pass' && r.model === m && r.conditions.every((c) => c.result === 'pass'), r.reason);
      check(`${m}: 고른 쪽만 한 번 실행`, requests() === (m === 'claude' ? 'claude 1 codex 0' : 'claude 0 codex 1') && model().every((l) => l.who === m), requests());
      check(`${m}: 실제 절차·값·캡처를 근거로 남김`, r.evidence.map((e) => e.id).join() === 'e1,e2,e3,e4,e5,e6' && r.evidence[2].detail.includes('90') && r.evidence[2].side === 'server' && r.evidence[4].capture === true && svc.pieCapture(WP, 'E01', 0, 'e5').startsWith('data:image/png;base64,iVBOR'));
      check(`${m}: 캡처는 불투명하고 어느 쪽인지 단정하지 않음`, Buffer.from(svc.pieCapture(WP, 'E01', 0, 'e5').split(',')[1], 'base64')[25] === 2 && !r.evidence[4].side);
      check(`${m}: PIE를 끝냈고 정리할 것이 없음`, !editor().pie && !r.cleanup && editorCalls().filter((o) => o === 'stop_play').length === 1);
      const s = await step();
      check(`${m}: 확인 체크와 차단은 그대로`, s.items.every((i) => !i.checked) && !!s.blocks && s.due && !s.complete, s.blocks);
      const got = JSON.stringify(model()[0]);
      const same = got.slice(got.indexOf('"tools"'));
      check(`${m}: 같은 도구와 요청`, !contract || contract === same);
      contract = same;
    }
    const start = lines(path.join(editorDir, 'calls.ndjson')).find((c) => c.operation === 'play_in_editor');
    check('시작 인자: 설정한 맵·모드, 저장·폐기 금지', start.map_path === '/Game/LB/Maps/Lvl_GameplayTest' && start.net_mode === 'listen_server' && start.num_clients === 2 && start.unsaved_changes === 'fail');
    const cfg = lines(path.join(codexDir, 'log.ndjson')).find((m) => m.method === 'thread/start').params;
    check('Codex: 읽기 전용, 셸과 다른 MCP 꺼짐', cfg.sandbox === 'read-only' && cfg.config['features.shell_tool'] === false && cfg.config['features.unified_exec'] === false && cfg.config['mcp_servers.writer.enabled'] === false);
    reset();
    await go('claude');
    const args: string[] = claudeRuns()[0].args;
    const after = (n: string) => args[args.indexOf(n) + 1];
    check('Claude: 내장 도구 없음, PIE 도구만 허용', after('--tools') === '' && after('--allowedTools') === 'mcp__wf_pie' && args.includes('--strict-mcp-config') && args.includes('--restricted') && Object.keys(JSON.parse(after('--mcp-config')).mcpServers).join() === 'wf_pie');
    await svc.checkGuide(WP, 'E01', 0, true);
    check('직접 체크해도 결과는 남음', (await step()).items[0].checked && (await run())?.status === 'pass');
    svc = new WorkflowService(new LocalStore(path.join(tmp, 'store')));
    await svc.openRepo(repo);
    check('다시 열어도 결과 유지', (await run())?.status === 'pass' && !(await run())?.stale);
    fs.writeFileSync(path.join(repo, '.workflow', 'changes', WP, 'editor-guide.yaml'), PIE_GUIDE.replace('근접 공격 확인', '바뀐 제목'));
    check('안내가 바뀌면 예전 결과로 표시', (await run())?.stale === true);
  },

  async verdict() {
    await fresh();
    commitCt1();
    const obs = [['pie_attributes', { side: 'server', attributes: ['Health'] }], ['pie_attributes', { side: 'client1', attributes: ['Health'] }]];
    let r = await go('claude', [...obs, report([['c1', 'pass', ['e2']], ['c2', 'pass', ['e2']]])]);
    check('서버 관찰은 클라이언트 근거가 아님', r.status === 'unknown' && r.conditions[0].result === 'pass' && r.conditions[1].result === 'unknown', r.conditions[1].reason);
    check('모델이 끝내지 않은 PIE도 정리', !editor().pie && !r.cleanup);
    reset();
    r = await go('claude', [...obs, report([['c1', 'pass', ['e1']], ['c2', 'pass', []]])]);
    check('시작 기록이나 빈 근거는 통과가 아님', r.status === 'unknown' && r.conditions.every((c) => c.result === 'unknown'));
    reset();
    r = await go('codex', [...obs, report([['c1', 'fail', ['e2']], ['c2', 'pass', ['e3']]])]);
    check('실패', r.status === 'fail');
    reset();
    r = await go('claude', [['pie_capture', {}], report([['c1', 'pass', ['e2']], ['c2', 'pass', ['e2']]])]);
    check('서버와 클라이언트가 있으면 캡처만으로는 통과가 아님', r.status === 'unknown' && r.conditions.every((c) => c.result === 'unknown'));
    reset();
    r = await go('codex', [['pie_wait', { side: 'server', type: 'actor_property_equals', actor_path: 'P', property: 'bReady', value: true }], ['pie_wait', { side: 'client1', type: 'seconds_elapsed', seconds: 1 }], report([['c1', 'pass', ['e2']], ['c2', 'pass', ['e3']]])]);
    check('맞지 않은 조건과 단순 대기는 통과가 아님', r.status === 'unknown' && r.conditions.every((c) => c.result === 'unknown'));
    reset();
    r = await go('claude', obs);
    check('보고 없이 끝나면 확인 불가', r.status === 'unknown' && /보고하지 않고/.test(r.reason ?? ''), r.reason);
    const guide = (t: string) => fs.writeFileSync(path.join(repo, '.workflow', 'changes', WP, 'editor-guide.yaml'), t);
    guide(PIE_SOLO_INPUT);
    reset({}, { health: 100 });
    r = await go('claude', [
      ['pie_input', { side: 'standalone', input: 'attack' }],
      ['pie_attributes', { side: 'standalone', attributes: ['Health'] }],
      report([['c1', 'pass', ['e3']], ['c2', 'pass', ['e3']]]),
    ]);
    check('단독 실행에서는 입력을 넣고 확인', r.status === 'pass' && r.evidence[1].ok && r.evidence[2].detail.includes('90'), r.reason);
    reset();
    r = await go('claude', [
      ['pie_start', {}],
      ['execute_python', { code: 'x' }],
      ['pie_wait', { side: 'standalone', type: 'tag_active', actor_path: 'P', tag: 'A.B' }],
      ['pie_input', { side: 'standalone', input: 'quit' }],
      ['pie_input', { side: 'standalone', input: 'attack', action_path: '/Game/X' }],
      ['pie_attributes', { side: 'client2', attributes: ['Health'] }],
      ['pie_log', { pattern: 'x', operation: 'stop_play' }],
      report([['c1', 'pass', ['e99']]]),
    ]);
    const calls = model().slice(1);
    check('허용하지 않은 도구·입력·인자·근거는 거절', calls.map((c) => c.isError).join() === 'true,true,true,true,true,true,true,true' && !editorCalls().includes('inject_input_action'), calls.map((c) => c.text?.slice(0, 20)).join(' | '));
  },

  async editor() {
    await fresh();
    commitCt1();
    const blocked: [string, object, RegExp][] = [
      ['에디터가 닫혀 있음', { closed: true }, /열려 있지 않아요/],
      ['다른 프로젝트', { project: 'D:/Other' }, /다른 프로젝트/],
      ['에디터가 여러 개', { ambiguous: true }, /여러 개/],
      ['사용자가 PIE 중', { pie: { map: '/Game/A', net: 'standalone', n: 1, by: 'user' } }, /이미 PIE/],
    ];
    for (const [name, e, re] of blocked) {
      reset(e);
      const c = await svc.pieCheck(WP, 'E01', 0);
      await expectError(`시작 전에 막음: ${name}`, () => svc.pieStart(WP, 'E01', 0, 'codex'), re);
      check(`${name}: 이유 표시, 모델 요청·에디터 조작·기록 없음`, !c.ready && re.test(c.reason ?? '') && requests() === 'claude 0 codex 0' && editorCalls().every((o) => o === 'ue_check_health') && !(await run()), c.reason);
    }
    check('사용자의 PIE는 그대로', editor().pie.by === 'user');

    const guideFile = path.join(repo, '.workflow', 'changes', WP, 'editor-guide.yaml');
    fs.writeFileSync(guideFile, PIE_MULTI_INPUT);
    reset();
    const multi = await svc.pieCheck(WP, 'E01', 0);
    for (const m of ['claude', 'codex'] as const) await expectError(`서버와 클라이언트에 입력이 필요하면 시작 전에 막음: ${m}`, () => svc.pieStart(WP, 'E01', 0, m), /입력을 넣을 수 없어/);
    check('입력 불가: 이유 표시, 모델 요청·에디터 연결·기록 없음', !multi.ready && /관찰만 맡기세요/.test(multi.reason ?? '') && requests() === 'claude 0 codex 0' && !editorCalls().length && !(await run()), multi.reason);
    fs.writeFileSync(guideFile, PIE_GUIDE);
    check('입력을 빼면 관찰만 맡길 수 있음', (await svc.pieCheck(WP, 'E01', 0)).ready);

    reset({}, { startError: 'UNSAVED_LEVEL_CHANGES' });
    let r = await go('claude');
    check('저장하지 않은 맵 변경이면 시작하지 않음', r.status === 'unknown' && /저장하지 않은/.test(r.reason ?? '') && !editorCalls().includes('stop_play'), r.reason);
    reset({}, { startError: 'PIE_TOPOLOGY_MISMATCH', startLeaves: true });
    r = await go('claude');
    check('시작 뒤 구성 확인에 실패하면 그 PIE를 정리', r.status === 'unknown' && !editor().pie && !r.cleanup, r.reason);
    reset({}, { startError: 'PIE_MAP_QUERY_FAILED', startLeaves: true });
    r = await go('claude');
    check('에디터가 바빠 구성을 읽지 못해도 그 PIE를 정리', r.status === 'unknown' && !editor().pie && !r.cleanup && /다시 맡기세요/.test(r.reason ?? ''), r.reason);
    check('두 번 다 실패하면 모델 요청 0회', requests() === 'claude 0 codex 0' && editorCalls().filter((o) => o === 'play_in_editor').length === 2 && /모델은 부르지 않았어요/.test(r.reason ?? '') && r.conditions.every((c) => c.result === 'unknown'), requests());
    for (const [name, how] of [['NarshaMCP가 스스로 끝낸 경우', { startEnds: true }], ['PIE가 남은 경우', { startLeaves: true }], ['종료 응답이 시간을 넘긴 경우', { startLeaves: true, stopSlow: true }], ['스스로 끝낸 PIE가 아직 닫히는 중인 경우', { startClosing: 1500 }]] as const) {
      reset({}, { startError: 'PIE_MAP_QUERY_FAILED', startErrorTimes: 1, ...how });
      r = await go('codex', [['pie_attributes', { side: 'server', attributes: ['Health'] }], ['pie_attributes', { side: 'client1', attributes: ['Health'] }], report([['c1', 'pass', ['e3']], ['c2', 'pass', ['e4']]])]);
      check(`첫 PIE만 시간 초과면 한 번 더 열고 맡김: ${name}`, r.status === 'pass' && !r.evidence[0].ok && r.evidence[1].ok && requests() === 'claude 0 codex 1' && editorCalls().filter((o) => o === 'play_in_editor').length === 2 && !editor().pie && !r.cleanup, r.reason);
    }
    process.env.WF_PIE_STOP_MS = '1000';
    reset({}, { startError: 'PIE_MAP_QUERY_FAILED', startUser: true });
    r = await go('codex');
    delete process.env.WF_PIE_STOP_MS;
    check('그 사이 사용자가 PIE를 시작했으면 다시 열지도 끄지도 않음', r.status === 'unknown' && editor().pie?.by === 'user' && editorCalls().filter((o) => o === 'play_in_editor').length === 1 && !editorCalls().includes('stop_play') && requests() === 'claude 0 codex 0', r.reason);
    reset({}, { startError: 'PIE_MAP_QUERY_FAILED', startLeaves: true, logFail: true });
    r = await go('codex');
    check('앞의 PIE를 정리하지 못하면 다시 열지 않음', /멈추지 않았어요/.test(r.cleanup ?? '') && editorCalls().filter((o) => o === 'play_in_editor').length === 1 && requests() === 'claude 0 codex 0', r.cleanup);
    process.env.WF_PIE_STOP_MS = '1000';
    reset({}, { startError: 'PIE_MAP_QUERY_FAILED', startLeaves: true, stopStuck: true });
    r = await go('codex');
    check('종료 응답이 시간을 넘기고 PIE도 남아 있으면 다시 열지 않고 알림', /끝내지 못했어요/.test(r.cleanup ?? '') && !!editor().pie && editorCalls().filter((o) => o === 'play_in_editor').length === 1 && requests() === 'claude 0 codex 0', r.cleanup);
    delete process.env.WF_PIE_STOP_MS;
    reset({}, { startError: 'MAP_NOT_FOUND' });
    r = await go('claude');
    check('다른 시작 오류는 다시 열지 않고 모델도 부르지 않음', editorCalls().filter((o) => o === 'play_in_editor').length === 1 && requests() === 'claude 0 codex 0', r.reason);
    process.env.WF_PIE_START_MS = '500';
    reset({}, { startHang: true });
    r = await go('claude');
    check('시작 결과를 모르면 멈추지 않고 알림', r.status === 'unknown' && /직접 끝내세요/.test(r.cleanup ?? '') && !editorCalls().includes('stop_play'), r.cleanup);
    delete process.env.WF_PIE_START_MS;
    reset({}, { endOn: 'pie_read_gameplay_attributes' });
    r = await go('codex');
    check('도중에 사용자가 새로 시작한 PIE는 끄지 않고 통과로 보지 않음', r.status === 'unknown' && editor().pie?.by === 'user' && !editorCalls().includes('stop_play'), r.reason);
    reset({}, { crashOn: 'capture_pie_viewport' });
    r = await go('claude');
    check('에디터 연결이 끊기면 다시 연결해 정리', !editor().pie && !r.cleanup && r.evidence.some((e) => !e.ok), r.evidence.find((e) => !e.ok)?.detail);
    reset({}, { logFail: true });
    r = await go('claude');
    check('앱이 시작한 PIE인지 확인하지 못하면 끄지 않고 알림', /확인하지 못해 멈추지 않았어요/.test(r.cleanup ?? '') && !!editor().pie, r.cleanup);
    reset({}, { stopFail: true });
    r = await go('claude');
    check('종료 실패를 알림', /끝내지 못했어요/.test(r.cleanup ?? ''), r.cleanup);
  },

  async control() {
    await fresh();
    commitCt1();
    const obs = [['pie_attributes', { side: 'server', attributes: ['Health'] }], { hold: 'hold' }, report([['c1', 'pass', ['e2']]])];
    for (const m of ['claude', 'codex'] as const) {
      reset();
      put(modelDir, 'hold', '');
      put(modelDir, 'script.json', obs);
      await svc.pieStart(WP, 'E01', 0, m);
      check(`${m}: 실행 중 표시`, (await run())?.status === 'running' && svc.activities.some((a) => a.kind === 'pie' && a.cancellable));
      check(`${m}: PIE 시작됨`, await until(() => model().some((l) => l.call === 'pie_attributes')));
      await expectError(`${m}: 겹쳐 맡길 수 없음`, () => svc.pieStart(WP, 'E01', 0, m === 'claude' ? 'codex' : 'claude'), /이미 진행 중/);
      await svc.pieCancel();
      const r = (await run())!;
      check(`${m}: 취소하면 앱의 PIE를 정리`, r.status === 'cancelled' && !editor().pie && !r.cleanup, r.reason);
      check(`${m}: 취소해도 다른 모델로 넘어가지 않음`, requests() === (m === 'claude' ? 'claude 1 codex 0' : 'claude 0 codex 1'), requests());
    }

    reset();
    put(editorDir, 'start-hold', '');
    await svc.pieStart(WP, 'E01', 0, 'codex');
    await until(() => editorCalls().includes('play_in_editor'));
    const cancelling = svc.pieCancel();
    await sleep(300);
    fs.rmSync(path.join(editorDir, 'start-hold'));
    await cancelling;
    check('시작하는 중에 취소해도 뒤늦게 뜬 PIE를 정리', (await run())?.status === 'cancelled' && !editor().pie && editorCalls().includes('stop_play'));
    check('시작하는 중에 취소하면 모델을 부르지 않음', requests() === 'claude 0 codex 0' && editorCalls().filter((o) => o === 'play_in_editor').length === 1, requests());

    reset();
    const unlock = await lockEditor(repo);
    await expectError('다른 앱 창이 같은 에디터를 쓰는 중', () => svc.pieStart(WP, 'E01', 0, 'claude'), /다른 앱 창/);
    unlock!();

    for (const m of ['claude', 'codex'] as const) {
      reset();
      const r = await go(m, [{ fail: 'model connection lost' }]);
      check(`${m}: 모델 오류면 확인 불가 + PIE 정리 + 전환 없음`, r.status === 'unknown' && /connection lost/.test(r.reason ?? '') && !editor().pie && requests() === (m === 'claude' ? 'claude 1 codex 0' : 'claude 0 codex 1'), r.reason);
    }
    reset();
    put(tmp, 'auth', 'logged-out');
    await expectError('로그아웃이면 시작하지 않음', () => svc.pieStart(WP, 'E01', 0, 'claude'), /로그인/);
    check('로그아웃: PIE를 시작하지 않음', !editorCalls().includes('play_in_editor'));

    reset();
    put(tmp, 'limit.json', { info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.5, resetsAt: Math.floor(Date.now() / 1000) + 600 } });
    await go('claude');
    const u = await svc.modelUsage('claude');
    check('실행 중 받은 한도 알림을 마지막 확인 값으로 표시', u.state === 'last' && u.source === 'event' && u.windows[0].remaining === 50, u.note);

    process.env.WF_PIE_LIMIT_MS = '1500';
    reset();
    put(modelDir, 'hold', '');
    const t = await go('codex', obs);
    check('제한 시간을 넘기면 확인 불가 + 정리', t.status === 'unknown' && /제한 시간/.test(t.reason ?? '') && !editor().pie, t.reason);
    delete process.env.WF_PIE_LIMIT_MS;

    reset();
    put(modelDir, 'hold', '');
    put(modelDir, 'script.json', obs);
    await svc.pieStart(WP, 'E01', 0, 'codex');
    await until(() => !!editor().pie);
    await svc.switchBranch('main');
    check('브랜치를 바꾸면 위임을 멈추고 정리', !editor().pie && !svc.activities.some((a) => a.kind === 'pie'));

    await svc.switchBranch('feat/wp-t3st-math-utils');
    g('push', '-q', '-u', 'origin', 'HEAD');
    g('switch', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'base.txt'), 'x');
    g('add', 'base.txt');
    g('commit', '-qm', 'base');
    g('push', '-q', 'origin', 'main');
    g('switch', '-q', 'feat/wp-t3st-math-utils');
    // 추적하지 않는 안내 파일이 있으면 Rebase할 수 없어 Commit해 둔다.
    g('add', '-A');
    if (g('status', '--porcelain')) g('commit', '-qm', 'guide');
    reset({}, { stopSlow: true });
    put(modelDir, 'hold', '');
    put(modelDir, 'script.json', obs);
    await svc.pieStart(WP, 'E01', 0, 'codex');
    await until(() => !!editor().pie);
    const plan = await svc.rebasePlan(WP);
    const rebasing = svc.rebaseStart(WP, { headHash: plan.headHash, baseHash: plan.baseHash });
    await until(() => editorCalls().includes('stop_play'));
    await svc.snapshot(); // PIE 정리를 기다리는 동안의 새로고침
    const rb = await rebasing;
    const rr = svc.store.getRebase(repo);
    check('PIE 정리를 기다리는 동안 새로고침해도 Rebase 기록이 남음', rb.status === 'done' && (rb.rewritten ?? 0) > 0 && !!rr?.doneHead && !!rr.doneBefore?.['CT-001'] && !editor().pie, plan.blockers.join() || rb.message);

    delete process.env.WF_NARSHA_EXE;
    await expectError('가짜 실행기가 없으면 실제 에디터로 넘어가지 않음', () => resolveNarsha(repo), /실제 에디터 연결을 막았어요/);
    const s = new PieSession({ map: '/Game/A', netMode: 'standalone', clients: 0, inputs: [], steps: ['x'], expect: [{ id: 'c1', on: 'standalone', text: 'x' }] }, repo, tmp, () => {});
    check('연결 오류는 실행 전 이유로 표시', !(await s.preflight()).ready);
  },
};

void runParts(__filename, parts);
