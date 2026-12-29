// 테스트용 Claude 대체. WF_CLAUDE_EXE에 이 파일을 지정하면 앱이 Node로 실행한다 (유료 Claude를 부르지 않음).
// stream-json 형식으로 init → 도구 사용 → 결과를 내보내고, 테스트 저장소의 CT 정답 파일을 쓴다.
// FAKE_CLAUDE_DELAY_MS: 결과까지 기다리는 시간, FAKE_CLAUDE_TICK_MS: 기다리는 동안 출력 간격 (0이면 출력 없음)
// FAKE_CLAUDE_SLOW_IF / FAKE_CLAUDE_SLOW_MS: 프롬프트에 이 글자가 있으면 이 시간만큼 기다린다
// FAKE_CLAUDE_ECHO: 최종 응답에 받은 요청의 첫 줄을 넣는다 (요청과 응답의 짝 확인용)
// 프롬프트의 "fake-append <경로> <내용>" 줄: 그 파일 끝에 내용을 덧붙인다 (추가 작업이 누적되는지 확인용)
const fs = require('node:fs');
const path = require('node:path');

// FAKE_CLAUDE_AUTH_FILE: 이 파일 내용으로 로그인 상태를 흉내 낸다 (파일이 없으면 로그인됨).
//   logged-out: auth status 미로그인 + 실행도 인증 오류 / expired: auth status는 로그인됨이지만 실행은 인증 오류
const args = process.argv.slice(2);
const authMode = process.env.FAKE_CLAUDE_AUTH_FILE && fs.existsSync(process.env.FAKE_CLAUDE_AUTH_FILE) ? fs.readFileSync(process.env.FAKE_CLAUDE_AUTH_FILE, 'utf8').trim() : 'ok';
// 환경 점검(runDoctor) 명령: stdin을 기다리지 않고 바로 끝낸다.
if (args[0] === '--version') {
  process.stdout.write('0.0.0-fake (Claude Code)\n');
  return;
}
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = authMode !== 'logged-out';
  process.stdout.write(JSON.stringify(loggedIn ? { loggedIn, email: 'fake@example.invalid' } : { loggedIn }) + '\n');
  process.exitCode = loggedIn ? 0 : 1;
  return;
}
const sessionId = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
let delay = Number(process.env.FAKE_CLAUDE_DELAY_MS ?? 0);
const tick = Number(process.env.FAKE_CLAUDE_TICK_MS ?? 0);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', async () => {
  // 테스트용: 앱이 넘긴 프롬프트와 인자를 그대로 남긴다 (프롬프트 구성 검사).
  if (process.env.FAKE_CLAUDE_PROMPT_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_PROMPT_LOG, JSON.stringify({ args, prompt }) + '\n');
  if (process.env.FAKE_CLAUDE_SLOW_IF && prompt.includes(process.env.FAKE_CLAUDE_SLOW_IF)) delay = Number(process.env.FAKE_CLAUDE_SLOW_MS ?? delay);
  out({ type: 'system', subtype: 'init', model: 'fake-claude', session_id: sessionId });
  if (authMode === 'logged-out' || authMode === 'expired') {
    // 인증 실패: 파일을 건드리지 않고 오류 결과로 끝난다.
    out({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', num_turns: 0, total_cost_usd: 0, permission_denials: [] });
    process.exitCode = 1;
    return;
  }
  // 테스트 저장소(make-test-repo.mjs) 기준 동작. 실제 Claude처럼 허용 경로 밖 편집은 거부(denial)로 보고한다.
  const files = {};
  const denials = [];
  const ct001 = () => {
    files['src/math.ts'] = 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n';
    files['src/strings.ts'] = 'export function shout(s: string) {\n  return s.toUpperCase() + "!";\n}\n';
  };
  const revise = prompt.includes('## 수정 요청');
  if (prompt.includes('# 작업 CT-002')) {
    files['docs/README.md'] = '# 테스트 저장소\n\n```ts\nadd(1, 2);\nsub(5, 3);\nshout("hi");\n```\n';
  } else if (prompt.includes('# 작업 CT-001')) {
    ct001();
  } else if (revise && prompt.includes('추가로 허용') && prompt.includes('docs/README.md')) {
    const cur = fs.existsSync('docs/README.md') ? fs.readFileSync('docs/README.md', 'utf8') : '';
    files['docs/README.md'] = `${cur.trimEnd()}\n\n## math\n`;
  } else if (revise) {
    if (/실패|sub\(/.test(prompt)) ct001();
    if (prompt.includes('docs/README.md')) denials.push({ tool_name: 'Write', tool_input: { file_path: 'docs/README.md', content: '## math' } });
  }
  for (const [, rel, text] of prompt.matchAll(/^fake-append (\S+) (.+)$/gm)) {
    files[rel] = `${files[rel] ?? (fs.existsSync(rel) ? fs.readFileSync(rel, 'utf8') : '')}${text}\n`;
  }
  // FAKE_CLAUDE_HOLD_FILE: 이 파일이 있는 동안 끝내지 않는다 (PC 속도와 관계없이 실행 중 화면을 확인하기 위해).
  const hold = process.env.FAKE_CLAUDE_HOLD_FILE;
  while (hold && fs.existsSync(hold)) await new Promise((r) => setTimeout(r, 50));
  const t0 = Date.now();
  let n = 0;
  while (Date.now() - t0 < delay) {
    await new Promise((r) => setTimeout(r, tick > 0 ? tick : 100));
    if (tick > 0) out({ type: 'assistant', message: { content: [{ type: 'text', text: `작업 중 ${++n}` }] } });
  }
  for (const [rel, text] of Object.entries(files)) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `t-${rel}`, name: 'Write', input: { file_path: rel, content: text } }] } });
    fs.mkdirSync(path.dirname(rel), { recursive: true });
    fs.writeFileSync(rel, text, 'utf8');
  }
  out({ type: 'assistant', message: { content: [{ type: 'text', text: '완료했어요 (fake).' }] } });
  const answer = !process.env.FAKE_CLAUDE_ECHO ? 'ok' : revise ? `처리: ${prompt.split('\n')[1]}` : '최초 작업을 마쳤어요.';
  out({ type: 'result', subtype: 'success', is_error: false, result: answer, num_turns: 1, total_cost_usd: 0, permission_denials: denials });
});
