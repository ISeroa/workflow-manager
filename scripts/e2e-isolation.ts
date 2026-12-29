// 테스트 격리 검증: 자동 테스트(WF_TEST=1)에서 실제(유료) Claude로 넘어가지 않고 바로 실패하는지, 로그인을 건드리지 않는지,
// 유료 실환경 E2E(npm run e2e)가 명시적 허용 없이는 실행되지 않는지 확인한다. 실제 Claude는 한 번도 실행하지 않는다.
// 사용: npm run e2e:isolation
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeRun, claudeCommand, resolveClaudeExe } from '../src/core/claude.js';
import { runFix } from '../src/core/installer.js';
import type { RunEvent } from '../src/shared/types.js';

const projectRoot = path.resolve(__dirname, '../../..');
process.env.WF_TEST = '1';
const results: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
const throws = (fn: () => unknown, re: RegExp) => {
  try {
    fn();
    return '오류 없음';
  } catch (e) {
    const m = (e as Error).message;
    return re.test(m) ? true : m;
  }
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-iso-'));
const fake = path.join(projectRoot, 'scripts', 'fake-claude.js');
// 실제 실행 파일처럼 보이는 .exe (실행하지 않는다. 존재 여부만 필요)
const realLike = process.execPath;

async function main() {
  delete process.env.WF_CLAUDE_EXE;
  delete process.env.WF_ALLOW_REAL_CLAUDE;
  let r = throws(() => resolveClaudeExe(), /테스트 모드\(WF_TEST=1\)에서 실제 Claude 실행을 막았어요/);
  check('fake 설정이 없으면 개인 경로·자동 탐지로 실제 Claude를 찾지 않고 실패', r === true, String(r));
  process.env.WF_CLAUDE_EXE = realLike;
  r = throws(() => resolveClaudeExe(), /실제 Claude 실행을 막았어요/);
  check('WF_CLAUDE_EXE가 실제 실행 파일(.exe)이면 실패', r === true, String(r));
  process.env.WF_CLAUDE_EXE = fake;
  check('fake-claude(.js)는 허용', resolveClaudeExe() === fake);

  // Claude 실행 명령 구성: .js는 Node/Electron Node 모드, 일반 실행 파일은 그대로
  const jsCmd = claudeCommand(fake, ['--version']);
  check(
    '.js Claude는 process.execPath + [js, ...인자] + ELECTRON_RUN_AS_NODE=1로 실행',
    jsCmd.file === process.execPath && jsCmd.args.join('|') === `${fake}|--version` && jsCmd.env.ELECTRON_RUN_AS_NODE === '1',
    `${jsCmd.file} ${jsCmd.args.join(' ')}`,
  );
  const exePath = path.join(tmp, 'claude.exe');
  const exeCmd = claudeCommand(exePath, ['-p', '--verbose']);
  check(
    '일반 실행 파일(.exe)은 실행 파일·인자를 그대로 유지',
    exeCmd.file === exePath && exeCmd.args.join('|') === '-p|--verbose' && exeCmd.env === process.env,
    `${exeCmd.file} ${exeCmd.args.join(' ')}`,
  );

  // fake Claude 환경 점검 명령: stdin을 열어 둔 채로도 바로 끝나야 한다
  const runFake = (args: string[]) =>
    new Promise<{ code: number | null; stdout: string; ms: number }>((resolve) => {
      const cmd = claudeCommand(fake, args);
      const t = Date.now();
      const child = spawn(cmd.file, cmd.args, { env: cmd.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      const timer = setTimeout(() => child.kill(), 10_000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, ms: Date.now() - t });
      });
    });
  const ver = await runFake(['--version']);
  check('fake Claude --version 즉시 성공', ver.code === 0 && /fake/.test(ver.stdout) && ver.ms < 10_000, `exit ${ver.code}, ${ver.ms}ms, ${ver.stdout.trim()}`);
  const auth = await runFake(['auth', 'status']);
  let authJson: { loggedIn?: boolean; email?: string } = {};
  try {
    authJson = JSON.parse(auth.stdout);
  } catch {
    /* 아래 검사에서 실패 */
  }
  check('fake Claude auth status가 로그인 JSON 반환', auth.code === 0 && authJson.loggedIn === true && !!authJson.email && auth.ms < 10_000, `exit ${auth.code}, ${auth.stdout.trim()}`);

  // fake Claude 기존 작업 실행(stream-json + 파일 쓰기)이 그대로 동작한다
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work, { recursive: true });
  const fakeEvents: RunEvent[] = [];
  await new Promise<void>((resolve) => {
    const run = new ClaudeRun({
      exe: fake,
      cwd: work,
      prompt: '# 작업 CT-001',
      systemAppend: '',
      sessionId: '11111111-1111-1111-1111-111111111111',
      resume: false,
      allow: ['src/**'],
      protect: [],
      maxTurns: 1,
      timeoutMs: 30_000,
      logFile: path.join(tmp, 'fake-run.ndjson'),
      logInfo: { repo: 'test' },
      classify: () => 'allowed',
    });
    run.on('event', (e: RunEvent) => {
      fakeEvents.push(e);
      if (e.type === 'done') resolve();
    });
    run.start();
  });
  const fd = fakeEvents.find((e) => e.type === 'done') as Extract<RunEvent, { type: 'done' }> | undefined;
  check(
    'fake Claude 작업 실행 유지 (성공 + 파일 작성)',
    fd?.outcome === 'success' && fs.existsSync(path.join(work, 'src', 'math.ts')),
    `${fd?.outcome} ${fd?.message?.slice(0, 80) ?? ''}`,
  );

  // 실행 직전 확인: 실제 실행 파일로 ClaudeRun을 만들어도 프로세스를 띄우지 않고 오류로 끝난다
  const events: RunEvent[] = [];
  const done = new Promise<void>((resolve) => {
    const run = new ClaudeRun({
      exe: realLike,
      cwd: tmp,
      prompt: '실행되면 안 됨',
      systemAppend: '',
      sessionId: '00000000-0000-0000-0000-000000000000',
      resume: false,
      allow: [],
      protect: [],
      maxTurns: 1,
      timeoutMs: 10_000,
      logFile: path.join(tmp, 'run.ndjson'),
      logInfo: { repo: 'test' },
      classify: () => 'allowed',
    });
    run.on('event', (e: RunEvent) => {
      events.push(e);
      if (e.type === 'done') resolve();
    });
    run.start();
  });
  await done;
  const d = events.find((e) => e.type === 'done') as Extract<RunEvent, { type: 'done' }> | undefined;
  check('실행 직전 확인: 실제 실행 파일은 띄우지 않고 오류로 끝남', d?.outcome === 'error' && /실제 Claude 실행을 막았어요/.test(d.message ?? ''), `${d?.outcome} ${d?.message?.slice(0, 80)}`);

  // 명시적 허용(유료 실환경 테스트 전용)일 때만 실제 실행 파일을 고른다 (여기서는 고르기만 하고 실행하지 않는다)
  process.env.WF_ALLOW_REAL_CLAUDE = '1';
  process.env.WF_CLAUDE_EXE = realLike;
  check('WF_ALLOW_REAL_CLAUDE=1일 때만 실제 실행 파일 선택 허용 (실행 안 함)', resolveClaudeExe() === realLike);
  delete process.env.WF_ALLOW_REAL_CLAUDE;
  process.env.WF_CLAUDE_EXE = fake;

  // 실제 사용자 인증을 건드리지 않는다
  const lf = await runFix({ kind: 'login', tool: 'claude' }, { claudeExe: fake });
  const lg = await runFix({ kind: 'login', tool: 'gh' }, { ghExe: 'gh.exe' });
  check('테스트 모드에서는 Claude·gh 로그인 창을 열지 않음', !lf.ok && !lg.ok && /테스트 모드/.test(lf.message), lf.message);

  // 유료 실환경 E2E는 명시적 opt-in 없이 실행되지 않는다 (Claude를 부르기 전에 끝남)
  const env = { ...process.env };
  delete env.WF_REAL_CLAUDE_E2E;
  const t0 = Date.now();
  const e2e = spawnSync(process.execPath, [path.join(projectRoot, 'out', 'build', 'scripts', 'e2e.js')], { env, encoding: 'utf8' });
  check('npm run e2e는 WF_REAL_CLAUDE_E2E=1 없이는 아무것도 하지 않고 종료(코드 2)', e2e.status === 2 && /WF_REAL_CLAUDE_E2E=1/.test(e2e.stderr) && Date.now() - t0 < 10_000, `exit ${e2e.status}`);
  check('opt-in 없는 e2e는 테스트 저장소도 만들지 않음', !/PASS|FAIL/.test(e2e.stdout));

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 통과`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
