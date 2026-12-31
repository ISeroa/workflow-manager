// fake-claude·fake-codex가 PIE 위임을 받았을 때의 동작. 앱이 준 MCP 설정으로 실제 중계(pie-bridge)를 띄워 도구를 부른다.
// FAKE_PIE_DIR: script.json이 있으면 그 순서대로([도구, 인자] 또는 { hold: 파일 } / { fail: 문구 }), 없으면 기본 절차. model.ndjson에 받은 도구 목록과 응답을 남긴다.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const DEFAULT = [
  ['pie_wait', { side: 'client1', type: 'player_pawn_exists' }],
  ['pie_attributes', { side: 'server', attributes: ['Health'] }],
  ['pie_attributes', { side: 'client1', attributes: ['Health'] }],
  ['pie_capture', {}],
  ['pie_stop', {}],
  ['pie_report', { summary: '서버와 클라이언트의 체력을 확인했어요.', conditions: [{ id: 'c1', result: 'pass', observed: 'Health 90', evidence: ['e3'] }, { id: 'c2', result: 'pass', observed: 'Health 90', evidence: ['e4', 'e5'] }] }],
];

module.exports = async function run(who, config, prompt, alive = () => true) {
  const f = (n) => path.join(process.env.FAKE_PIE_DIR, n);
  const log = (o) => fs.appendFileSync(f('model.ndjson'), JSON.stringify({ who, ...o }) + '\n');
  const child = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const waiting = new Map();
  let closed = false;
  child.on('close', () => {
    closed = true;
    for (const r of waiting.values()) r({ error: 'closed' });
  });
  readline.createInterface({ input: child.stdout }).on('line', (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m);
  });
  let id = 0;
  const ask = (method, params) =>
    closed
      ? Promise.resolve({ error: 'closed' })
      : new Promise((r) => {
          waiting.set(++id, r);
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
  await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: who, version: '0' } });
  const tools = (await ask('tools/list', {})).result.tools;
  log({ tools, prompt });
  let error;
  for (const s of fs.existsSync(f('script.json')) ? JSON.parse(fs.readFileSync(f('script.json'), 'utf8')) : DEFAULT) {
    if (s.hold) {
      while (fs.existsSync(f(s.hold)) && alive()) await new Promise((r) => setTimeout(r, 20));
      continue;
    }
    if (s.fail) {
      error = s.fail;
      break;
    }
    if (!alive()) break;
    const r = await ask('tools/call', { name: s[0], arguments: s[1] });
    log({ call: s[0], isError: !!r.result?.isError, text: r.result?.content?.find((c) => c.type === 'text')?.text, image: !!r.result?.content?.some((c) => c.type === 'image') });
  }
  child.stdin.end();
  child.kill();
  return error;
};
