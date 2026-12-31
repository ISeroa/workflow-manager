// 테스트용 NarshaMCP·에디터 대체 (WF_NARSHA_EXE). 실제 Unreal Editor를 건드리지 않는다.
// 에디터 상태는 FAKE_NARSHA_DIR의 파일에 두어 연결(프로세스)이 바뀌어도 이어진다.
//   editor.json: { closed, project, ambiguous, pie: { map, net, n, by }, health: [쪽별 값], log: [{ at, message }] }
//   mode.json: { health(시작 체력, 기본 90), startError, startErrorTimes(처음 몇 번만 실패), startHang, startLeaves(실패해도 PIE가 남음), startEnds(실패하며 스스로 끝냄), startClosing(스스로 끝냈지만 이 시간(ms) 동안 아직 닫히는 중), startUser(그 사이 사용자가 PIE를 시작함), crashOn, endOn, logFail, stopFail, stopSlow(시간 초과로 답하고 조금 뒤 끝냄), stopStuck(시간 초과로 답하고 끝내지 않음) } / start-hold: 있는 동안 시작 응답을 미룬다
//   calls.ndjson: 받은 도구 호출
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const root = process.argv[2];
const dir = process.env.FAKE_NARSHA_DIR;
const f = (n) => path.join(dir, n);
const read = (n) => (fs.existsSync(f(n)) ? JSON.parse(fs.readFileSync(f(n), 'utf8')) : {});
const save = (e) => fs.writeFileSync(f('editor.json'), JSON.stringify(e));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const ended = (e) => (e.log ??= []).push({ at: new Date().toISOString(), message: 'Shutting down PIE online subsystems' });

// 실제 NarshaMCP 0.14.7 스키마에서 확인한 인자. 실제 서버는 일부 모르는 인자를 조용히 무시하므로 여기서는 모두 거부한다.
const PARAMS = {
  ue_check_health: [],
  play_in_editor: ['mode', 'num_clients', 'net_mode', 'wait_for_ready', 'map_path', 'unsaved_changes', 'disable_background_throttle', 'port'],
  stop_play: [],
  list_pie_clients: ['list_clients'],
  get_log_entries: ['pattern', 'regex', 'max_entries', 'since_time', 'since_cursor', 'include_narsha_lines'],
  inject_input_action: ['action_path', 'value', 'trigger_event', 'duration_ms', 'client_id'],
  pie_wait_for_condition: ['condition', 'timeout_ms', 'client_id'],
  pie_get_player_state: ['player_index', 'client_id'],
  pie_read_gameplay_attributes: ['attribute_names', 'player_index', 'client_id'],
  pie_list_active_actors: ['filter_class', 'limit', 'client_id'],
  pie_get_actor_state: ['actor_path', 'property_names', 'client_id'],
  capture_pie_viewport: [],
};

async function tool(name, a) {
  fs.appendFileSync(f('calls.ndjson'), JSON.stringify({ name, ...a }) + '\n');
  const mode = read('mode.json');
  const e = read('editor.json');
  const op = a.operation ?? name;
  if (mode.crashOn === op) process.exit(4);
  const extra = Object.keys(a).filter((k) => k !== 'operation' && !PARAMS[op]?.includes(k));
  if (extra.length) return { success: false, error_code: 'INVALID_PARAM', error: `${op} received operation-inapplicable parameter(s): ${extra.join(', ')}` };
  if (name === 'ue_check_health') {
    return { success: true, editor: { connected: !e.closed, process_running: !e.closed, project_root: e.project ?? root.replaceAll('\\', '/'), identity_match: !e.project, ambiguous: !!e.ambiguous, blocked_by_dialog: false, is_pie_active: !!e.pie } };
  }
  if (op === 'play_in_editor') {
    if (e.pie) return { success: false, error_code: 'PIE_ALREADY_RUNNING', error: 'PIE already running' };
    if (mode.startHang) return new Promise(() => {});
    e.starts = (e.starts ?? 0) + 1;
    if (e.starts > (mode.startErrorTimes ?? Infinity)) delete mode.startError;
    if (mode.startError && (mode.startEnds || mode.startUser || mode.startClosing)) {
      ended(e);
      if (mode.startClosing) {
        e.pie = { map: a.map_path, net: a.net_mode, n: a.num_clients, by: 'app' };
        setTimeout(() => save({ ...read('editor.json'), pie: undefined }), mode.startClosing);
      }
      if (mode.startUser) e.pie = { map: '/Game/User', net: 'standalone', n: 1, by: 'user' };
    }
    if (mode.startError && !mode.startLeaves) save(e);
    if (mode.startError && !mode.startLeaves) return { success: false, error_code: mode.startError, error: mode.startError };
    while (fs.existsSync(f('start-hold'))) await sleep(20);
    save({ ...e, pie: { map: a.map_path, net: a.net_mode, n: a.num_clients, by: 'app' }, health: Array(a.num_clients).fill(mode.health ?? 90) });
    if (mode.startError) return { success: false, error_code: mode.startError, error: mode.startError };
    return { success: true, result: { success: true, session_id: 'PIE_120000' } };
  }
  if (op === 'get_log_entries') {
    if (mode.logFail) return { success: false, error: 'log unavailable' };
    const entries = (e.log ?? []).filter((l) => l.message.includes(a.pattern) && (!a.since_time || l.at >= a.since_time)).map((l) => ({ category: 'LogPlayLevel', message: l.message, timestamp: l.at, verbosity: 'Display' }));
    return { success: true, count: entries.length, entries, next_cursor: '1:a' };
  }
  if (mode.endOn === op && e.pie?.by === 'app') {
    // 사용자가 앱의 PIE를 끄고 자기 PIE를 새로 시작한 상황
    ended(e);
    e.pie = { ...e.pie, by: 'user' };
    save(e);
  }
  if (!e.pie) return { success: false, error_code: 'PIE_NOT_RUNNING', error: 'Play-In-Editor is not running. Call play_in_editor first.' };
  const id = a.client_id ?? 0;
  switch (op) {
    case 'stop_play':
      if (mode.stopFail) return { success: false, error: 'stop failed' };
      if (mode.stopSlow || mode.stopStuck) {
        if (mode.stopSlow)
          setTimeout(() => {
            const now = read('editor.json');
            delete now.pie;
            ended(now);
            save(now);
          }, 700);
        return { success: false, error: 'Command timed out after 10s' };
      }
      delete e.pie;
      ended(e);
      save(e);
      return { success: true, result: { success: true, was_playing: true } };
    case 'list_pie_clients': {
      const clients = Array.from({ length: e.pie.n }, (_, i) => ({ client_id: i, has_begun_play: true, pie_instance: i, role: e.pie.net === 'standalone' ? 'standalone' : i ? 'client' : 'server', world_path: e.pie.map.replace(/([^/]+)$/, `UEDPIE_${i}_$1`) }));
      return { success: true, clients, num_clients: clients.length };
    }
    case 'inject_input_action':
      if (e.pie.n > 1) return { success: false, error_code: 'SINGLE_PIE_REQUIRED', error: `Operation '${op}' requires single-window PIE. Detected ${e.pie.n} PIE worlds` };
      e.health = e.health.map((h) => h - 10);
      save(e);
      return { success: true, action_path: a.action_path, client_id: id };
    case 'pie_read_gameplay_attributes':
      return { success: true, attributes: Object.fromEntries(a.attribute_names.map((n) => [n, n === 'Health' ? e.health[id] : { value: null, reason: 'not found' }])) };
    case 'pie_wait_for_condition':
      return { success: true, matched: a.condition.type !== 'actor_property_equals', reason: 'fake' };
    case 'capture_pie_viewport':
      return { image: PNG };
    case 'pie_get_player_state':
      return { success: true, location: { x: id, y: 0, z: 0 } };
    default:
      return { success: false, error: `unknown operation ${op}` };
  }
}

const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
readline
  .createInterface({ input: process.stdin })
  .on('line', async (line) => {
    const m = JSON.parse(line);
    if (m.id === undefined) return;
    if (m.method === 'initialize') return out({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-narsha', version: '0' } } });
    const r = await tool(m.params.name, m.params.arguments);
    out({ id: m.id, result: r.image ? { content: [{ type: 'image', data: r.image, mimeType: 'image/png' }] } : { content: [{ type: 'text', text: `${JSON.stringify(r, null, 2)}\nTip: 실제 서버도 결과 뒤에 이런 안내를 붙일 때가 있다.` }], isError: r.success === false } });
  })
  .on('close', () => process.exit(0));
