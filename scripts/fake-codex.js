// 테스트용 Codex 대체. WF_CODEX_EXE에 이 파일을 지정하면 앱이 Node로 실행한다 (실제 모델을 부르지 않음).
// `codex app-server`(0.180.0)의 stdio JSONL 프로토콜 중 앱이 쓰는 부분만 흉내 낸다.
// FAKE_CODEX_DIR 아래 파일로 동작을 바꾸고 기록한다:
//   log.ndjson: 받은 메시지, threads.json: 저장된 스레드, auth: 'logged-out'이면 미로그인
//   next.json: 다음 turn 한 번의 동작 { mode, plan } — mode: ask | plan | stale | no-start | hang | ignore-interrupt | crash | fail | bad-model | garbage | writable
//   review.json: 코드 검토 요청의 응답 { summary, findings } (없으면 발견 사항 없음), review-hold: 이 파일이 있는 동안 검토 응답을 미룬다
//   thread-hold: 이 파일이 있는 동안 thread/start 응답을 미룬다
//   resume-error: 이 파일이 있는 동안 thread/resume이 이 내용의 오류로 실패한다
//   model: Codex 설정의 모델, models: 쓸 수 있는 모델 (쉼표 구분, 'error'면 목록 조회 실패)
// next.json이 없으면 요청에 "초안"이 있을 때 plan, 아니면 질문만 돌려준다.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const dir = process.env.FAKE_CODEX_DIR;
const f = (n) => path.join(dir, n);
const read = (n, d) => (fs.existsSync(f(n)) ? fs.readFileSync(f(n), 'utf8') : d);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const threads = () => JSON.parse(read('threads.json', '[]'));
/** 스레드별로 진행 중인 요청. 실제 서버처럼 한 연결에서 여러 스레드가 함께 진행된다. */
const live = new Map();
let seq = 0;

const PLAN = {
  title: '뺄셈과 문자열 유틸',
  description: 'sub와 shout를 추가한다.\n기존 add는 유지한다.\n후속으로 README를 갱신한다.',
  branch: 'feat/math-sub',
  pr_type: null,
  pr_scope: null,
  verify: [{ kind: 'use', name: '전체 검사', value: 'check-ct1' }],
  tasks: [
    {
      title: '뺄셈 함수와 문자열 유틸 추가',
      goal: 'src/math.ts에 sub(a: number, b: number): number를 추가한다.\nsrc/strings.ts에 shout(s: string): string을 만든다.',
      done_when: ['sub(5, 3)은 2를 반환한다', 'shout("hi")는 "HI!"를 반환한다', 'add는 바뀌지 않는다'],
      allow: ['src/math.ts', 'src/strings.ts'],
      context: ['docs/README.md'],
      verify: [
        { kind: 'use', name: '동작 확인', value: 'check-ct1' },
        { kind: 'manual', name: null, value: '함수 이름이 정의와 같다' },
      ],
    },
  ],
  editor_guide: [],
  execution_guide: '# 실행 가이드\n\n작은 유틸 추가.',
};

async function turn(id, p) {
  const text = p.input[0].text;
  // PIE 위임: 스레드에 붙은 앱의 MCP 서버 도구만 쓴다.
  if (pieThreads.has(p.threadId)) {
    const t = { id: `turn-${++seq}`, status: 'inProgress', items: [], error: null };
    live.set(p.threadId, { id: t.id });
    out({ id, result: { turn: t } });
    const error = await require('./fake-pie-model.js')('codex', pieThreads.get(p.threadId), text, () => live.get(p.threadId)?.id === t.id);
    if (live.get(p.threadId)?.id !== t.id) return;
    live.delete(p.threadId);
    return out({ method: 'turn/completed', params: { threadId: p.threadId, turn: { ...t, status: error ? 'failed' : 'completed', error: error ? { message: error, codexErrorInfo: 'other' } : null } } });
  }
  const next = read('next.json');
  if (next) fs.rmSync(f('next.json'));
  const { mode = text.includes('초안') ? 'plan' : 'ask', plan } = next ? JSON.parse(next) : {};
  const threadId = p.threadId;
  const t = { id: `turn-${++seq}`, status: 'inProgress', items: [], error: null };
  live.set(threadId, { id: t.id, mode });
  // turn/start에 답하지 않지만 서버에서는 계속 진행 중인 상황
  if (mode === 'no-start') return;
  // 앞선 요청의 늦은 답이 이번 요청의 응답 앞뒤로 섞여 오는 상황
  const old = () => {
    out({ method: 'item/completed', params: { threadId, turnId: 'turn-old', item: { type: 'agentMessage', id: 'old', text: JSON.stringify({ message: '이전 요청의 답', plan: null }), phase: null } } });
    out({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-old', status: 'completed', items: [], error: null } } });
  };
  if (mode === 'stale') old();
  out({ id, result: { turn: t } });
  out({ method: 'turn/started', params: { threadId, turn: t } });
  if (mode === 'stale') old();
  out({ method: 'item/started', params: { threadId, turnId: t.id, item: { type: 'commandExecution', id: 'cmd', command: '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); rg -n sub src/math.ts docs/README.md"', commandActions: [{ type: 'unknown', command: 'x' }] } } });
  // 읽기 전용 세션에서는 거절돼야 하는 승인 요청
  out({ id: `ask-${seq}`, method: 'item/fileChange/requestApproval', params: { threadId, turnId: t.id, itemId: 'x' } });
  const finish = (status, error = null) => out({ method: 'turn/completed', params: { threadId, turn: { ...t, status, error } } });
  const say = async (raw, itemId) => {
    for (let i = 0; i < raw.length; i += 40) {
      if (live.get(p.threadId)?.id !== t.id) return false;
      out({ method: 'item/agentMessage/delta', params: { threadId, turnId: t.id, itemId, delta: raw.slice(i, i + 40) } });
      await sleep(15);
    }
    out({ method: 'item/completed', params: { threadId, turnId: t.id, item: { type: 'agentMessage', id: itemId, text: raw, phase: null } } });
    return true;
  };
  if (mode === 'crash') {
    out({ method: 'item/agentMessage/delta', params: { threadId, turnId: t.id, itemId: 'm', delta: '{"message":"절반만 온 응답' } });
    await sleep(100);
    process.exit(3);
  }
  if (mode === 'hang' || mode === 'ignore-interrupt') {
    out({ method: 'item/agentMessage/delta', params: { threadId, turnId: t.id, itemId: 'm', delta: '{"message":"생각을 정리하는' } });
    return;
  }
  if (mode === 'fail') {
    live.delete(p.threadId);
    return finish('failed', { message: 'usage limit reached', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null });
  }
  if (mode === 'bad-model') {
    live.delete(p.threadId);
    // 실제 서버가 준 형식 (JSON 원문이 message에 들어 있음)
    return finish('failed', { message: JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: "The 'fake-2' model is not supported when using Codex with a ChatGPT account.", code: 'model_not_found' } }), codexErrorInfo: 'other', additionalDetails: null });
  }
  const review = p.outputSchema?.properties?.findings;
  while (review && fs.existsSync(f('review-hold')) && live.get(p.threadId)?.id === t.id) await sleep(30);
  const answer =
    review && mode !== 'garbage' ? read('review.json', JSON.stringify({ summary: '완료 조건을 모두 만족해요.', findings: [] })) : mode === 'garbage' ? '형식이 다른 응답이에요.' : JSON.stringify({ message: mode === 'plan' ? '요청대로 WP 계획을 정리했어요. "미리 보기"를 확인하세요.' : '완료 기준이 정해지지 않았어요. sub만 추가할까요?', plan: mode === 'plan' ? { ...PLAN, ...plan } : null });
  if (!(await say(answer, 'm'))) return;
  live.delete(p.threadId);
  finish('completed');
}

const pieThreads = new Map();
const handlers = {
  // limits.json: account/rateLimits/read 응답. 없으면 이 로그인에서 지원하지 않는 것처럼 거절한다.
  'account/rateLimits/read': () => {
    if (!fs.existsSync(f('limits.json'))) throw new Error('rate limits unavailable for this account');
    return JSON.parse(read('limits.json'));
  },
  initialize: () => ({ userAgent: 'fake-codex', codexHome: dir, platformFamily: 'windows', platformOs: 'windows' }),
  'account/read': () => (read('auth', '').trim() === 'logged-out' ? { account: null, requiresOpenaiAuth: true } : { account: { type: 'chatgpt', email: 'fake@example.invalid', planType: 'plus' }, requiresOpenaiAuth: true }),
  'config/read': () => ({ config: { model: read('model', 'fake-1').trim() || null, mcp_servers: { writer: { command: 'x' } } }, origins: {} }),
  // 한 쪽에 하나씩 나눠 돌려준다 (nextCursor 처리 확인)
  'model/list': (p) => {
    const all = read('models', 'fake-1,fake-2').trim().split(',');
    if (all[0] === 'error') throw new Error('failed to list models');
    const i = Number(p.cursor ?? 0);
    return { data: [{ id: all[i], model: all[i], hidden: false, isDefault: i === 0 }], nextCursor: i + 1 < all.length ? String(i + 1) : null };
  },
  'thread/start': (p) => {
    const id = `thread-${Date.now()}-${process.pid}`;
    if (p.config?.['mcp_servers.wf_pie']) pieThreads.set(id, p.config['mcp_servers.wf_pie']);
    fs.writeFileSync(f('threads.json'), JSON.stringify([...threads(), id]));
    return open(id, p);
  },
  'thread/resume': (p) => {
    if (fs.existsSync(f('resume-error'))) throw new Error(read('resume-error'));
    if (!threads().includes(p.threadId)) throw new Error(`no rollout found for thread id ${p.threadId}`);
    return open(p.threadId, p);
  },
  'turn/interrupt': ({ threadId }) => {
    const { id, mode } = live.get(threadId) ?? {};
    if (id && mode !== 'ignore-interrupt') {
      live.delete(threadId);
      setTimeout(() => out({ method: 'turn/completed', params: { threadId, turn: { id, status: 'interrupted', items: [], error: null } } }), 20);
    }
    return {};
  },
};
function open(id, p) {
  const writable = JSON.parse(read('next.json', '{}')).mode === 'writable';
  return { thread: { id }, model: 'fake', cwd: p.cwd, approvalPolicy: p.approvalPolicy, sandbox: writable ? { type: 'workspaceWrite', networkAccess: true } : { type: p.sandbox === 'read-only' ? 'readOnly' : p.sandbox, networkAccess: false } };
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync(f('log.ndjson'), line + '\n');
  if (m.id === undefined || !m.method) return;
  while (m.method === 'thread/start' && fs.existsSync(f('thread-hold'))) await sleep(30);
  if (m.method === 'turn/start') return void turn(m.id, m.params);
  try {
    out({ id: m.id, result: handlers[m.method](m.params) });
  } catch (e) {
    out({ id: m.id, error: { code: -32600, message: e.message } });
  }
}).on('close', () => process.exit(0));
