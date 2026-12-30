import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { Denial, PathCategory, RunEvent, RunOutcome, RunStopReason } from '../shared/types.js';
import { logFooter, logHeader, type RunLogInfo } from './conversation.js';
import { normalizePath } from './guard.js';
import { personalClaudeExe } from './personal.js';

/** Claude가 쓸 수 있는 내장 도구. 셸·웹 도구는 아예 노출하지 않는다. */
export const CLAUDE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write'];

/**
 * 자동 테스트(WF_TEST=1)에서는 실제(유료) Claude를 쓰지 않는다. 대체 Claude(.js, scripts/fake-claude.js)만 허용하고,
 * 설정이 빠졌다고 실제 Claude로 넘어가지 않고 바로 실패한다. 유료 실환경 테스트는 WF_ALLOW_REAL_CLAUDE=1로만 허용한다.
 */
export function assertClaudeAllowed(exe: string | undefined) {
  if (process.env.WF_TEST !== '1' || process.env.WF_ALLOW_REAL_CLAUDE === '1') return;
  if (exe && exe.toLowerCase().endsWith('.js')) return;
  throw new Error(
    `테스트 모드(WF_TEST=1)에서 실제 Claude 실행을 막았어요${exe ? `: ${exe}` : ''}. WF_CLAUDE_EXE에 scripts/fake-claude.js를 지정하세요 (유료 실환경 테스트는 WF_ALLOW_REAL_CLAUDE=1로 따로 허용).`,
  );
}

/**
 * Claude 실행 명령 구성. 테스트용 대체 Claude(.js)는 Windows에서 직접 spawn할 수 없으므로(EFTYPE)
 * 현재 실행 중인 Node/Electron을 Node 모드로 띄워 실행한다. 그 외 실행 파일은 그대로 쓴다.
 */
export function claudeCommand(exe: string, args: string[]): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (exe.toLowerCase().endsWith('.js')) return { file: process.execPath, args: [exe, ...args], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };
  return { file: exe, args, env: process.env };
}

/** npm의 claude.cmd shim 대신 실제 실행 파일을 찾는다 (shell 없이 spawn하기 위해). */
export function resolveClaudeExe(): string {
  const override = process.env.WF_CLAUDE_EXE;
  if (override) {
    if (!fs.existsSync(override)) throw new Error(`WF_CLAUDE_EXE 경로가 없어요: ${override}`);
    assertClaudeAllowed(override);
    return override;
  }
  // 테스트 모드에서는 개인 지정 경로·자동 탐지로 실제 Claude를 찾지 않는다.
  assertClaudeAllowed(undefined);
  const personal = personalClaudeExe();
  if (personal) return personal;
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  // 공식 설치 프로그램(native)은 %USERPROFILE%\.local\bin, winget은 WinGet\Links에 둔다. PATH에 없을 때를 대비한다.
  if (process.env.USERPROFILE) dirs.push(path.join(process.env.USERPROFILE, '.local', 'bin'));
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  for (const d of dirs) {
    const exe = path.join(d, 'claude.exe');
    if (fs.existsSync(exe)) return exe;
  }
  for (const d of dirs) {
    const cmd = path.join(d, 'claude.cmd');
    if (!fs.existsSync(cmd)) continue;
    const m = fs.readFileSync(cmd, 'utf8').match(/"%dp0%\\([^"]+\.exe)"/i);
    if (m) {
      const exe = path.join(d, m[1]);
      if (fs.existsSync(exe)) return exe;
    }
  }
  throw new Error('claude 실행 파일을 찾지 못했어요. Claude Code를 설치하거나 WF_CLAUDE_EXE 환경 변수를 설정하세요.');
}

/**
 * `/usage`는 CLI가 직접 처리하는 명령이라 모델을 부르지 않는다. 이 명령을 모르는 버전이 문장으로 보내더라도
 * 모델에 닿지 않게 API 주소를 닫힌 포트로 바꾼다 (사용량은 이 주소와 별도로 조회된다. 2.1.341에서 확인).
 */
export function claudeUsage(exe: string, timeoutMs = 30_000): Promise<{ limits: Record<string, unknown>[] } | { error: string }> {
  assertClaudeAllowed(exe);
  const cmd = claudeCommand(exe, ['-p', '/usage', '--restricted', '--strict-mcp-config', '--tools', '', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--max-turns', '1']);
  return new Promise((resolve) => {
    const child = execFile(
      cmd.file,
      cmd.args,
      { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, cwd: os.tmpdir(), maxBuffer: 4 * 1024 * 1024, env: { ...cmd.env, ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } },
      (err, stdout) => {
        for (const line of String(stdout).split('\n')) {
          try {
            const m = JSON.parse(line);
            const limits = m.local_command_run?.command === 'usage' ? m.usage_report?.rate_limits?.limits : undefined;
            if (Array.isArray(limits) && limits.length) return resolve({ limits });
          } catch {
            /* JSON이 아닌 출력 */
          }
        }
        resolve({ error: err?.killed ? 'Claude 사용량 조회가 시간 안에 끝나지 않았어요.' : '이 Claude Code에서 사용량을 읽지 못했어요.' });
      },
    );
    child.stdin?.end();
  });
}

/** `claude auth status` 결과. JSON을 읽지 못하면 종료 코드로 판단한다. 실제 작업(유료 호출)은 하지 않는다. */
export function claudeAuthStatus(exe: string, timeoutMs = 20_000): Promise<{ loggedIn: boolean; who: string; plan?: string; error?: string }> {
  const cmd = claudeCommand(exe, ['auth', 'status']);
  return new Promise((resolve) => {
    execFile(cmd.file, cmd.args, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, env: cmd.env }, (err, stdout, stderr) => {
      try {
        const j = JSON.parse(stdout);
        resolve({ loggedIn: !!j.loggedIn, who: j.email ?? j.authMethod ?? '', plan: j.subscriptionType ?? j.authMethod });
      } catch {
        resolve({ loggedIn: !err, who: '', error: err ? (stderr || err.message).trim() : undefined });
      }
    });
  });
}

export interface ClaudeRunOptions {
  exe: string;
  cwd: string;
  prompt: string;
  systemAppend: string;
  sessionId: string;
  resume: boolean;
  allow: string[];
  protect: string[];
  maxTurns: number;
  model?: string;
  timeoutMs: number;
  logFile: string;
  /** 작업 대화 복원용으로 로그에 함께 남길 정보 */
  logInfo: RunLogInfo;
  classify: (relPath: string) => PathCategory;
  /** 코드 편집이 아닌 실행(PIE 위임)의 전용 인자. 없으면 편집 세션 인자를 쓴다. */
  args?: string[];
}

export function buildClaudeArgs(o: Omit<ClaudeRunOptions, 'exe' | 'cwd' | 'prompt' | 'timeoutMs' | 'logFile' | 'logInfo' | 'classify' | 'args'>): string[] {
  const args = [
    '-p',
    '--restricted',
    '--strict-mcp-config',
    '--tools', CLAUDE_TOOLS.join(','),
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--output-format', 'stream-json',
    '--verbose',
    '--max-turns', String(o.maxTurns),
    '--append-system-prompt', o.systemAppend,
    '--allowedTools', 'Read', 'Glob', 'Grep', ...o.allow.map((g) => `Edit(${g})`),
    '--disallowedTools', ...o.protect.map((g) => `Edit(${g})`),
  ];
  if (o.model) args.push('--model', o.model);
  args.push(o.resume ? '--resume' : '--session-id', o.sessionId);
  return args;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('\n');
  }
  return '';
}

/**
 * rate_limit_event의 resetsAt을 epoch ms로 바꾼다. 공식 스키마에는 단위가 없지만 실제 로그의 값은 초 단위였다.
 * 숫자가 아니거나 0 이하면 undefined.
 */
export function resetTimeMs(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return undefined;
  return v < 1e12 ? v * 1000 : v;
}

const AUTH_ERRORS = ['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold'];

/** Claude 실행 한 번. 'event' 이벤트로 RunEvent를 내보내고, 마지막에 'done' 이벤트를 한 번 보낸다. */
export class ClaudeRun extends EventEmitter {
  private child?: ChildProcess;
  private cancelled = false;
  private timedOut = false;
  private finished = false;
  private stderrTail = '';
  private toolNames = new Map<string, string>();
  /** 마지막으로 받은 한도 상태. 거절 뒤 다시 허용되거나 작업이 이어지면 중단 원인으로 보지 않는다. */
  private limit?: { rejected: boolean; resetsAt?: number; credits: boolean };
  /** 마지막 assistant 메시지의 오류 종류 (SDKAssistantMessageError) */
  private assistantError?: string;
  private result?: { subtype: string; isError: boolean; apiStatus?: number; text?: string; numTurns?: number; costUsd?: number; denials: unknown[] };
  private timer?: NodeJS.Timeout;
  private log?: fs.WriteStream;
  /** 로그가 파일에 모두 쓰이면 끝난다. */
  logClosed: Promise<void> = Promise.resolve();

  constructor(private readonly o: ClaudeRunOptions) {
    super();
  }

  private rel(p: unknown): string {
    if (typeof p !== 'string' || !p) return '';
    const r = path.isAbsolute(p) ? path.relative(this.o.cwd, p) : p;
    return normalizePath(r);
  }

  private describe(input: Record<string, unknown> | undefined): string {
    if (!input) return '';
    if (input.file_path) return this.rel(input.file_path);
    if (input.pattern) return String(input.pattern) + (input.path ? ` @ ${this.rel(input.path)}` : '');
    if (input.command) return String(input.command);
    if (input.path) return this.rel(input.path);
    return JSON.stringify(input).slice(0, 120);
  }

  private emitEvent(e: RunEvent) {
    this.emit('event', e);
  }

  start() {
    fs.mkdirSync(path.dirname(this.o.logFile), { recursive: true });
    // 시작하자마자 작업 대화에 보이도록 머리글은 동기로 먼저 쓴다.
    fs.appendFileSync(this.o.logFile, logHeader(this.o.sessionId, this.o.resume, this.o.logInfo), 'utf8');
    this.log = fs.createWriteStream(this.o.logFile, { flags: 'a' });
    this.logClosed = new Promise((resolve) => this.log!.once('close', () => resolve()));
    const args = this.o.args ?? buildClaudeArgs(this.o);

    this.emitEvent({ type: 'started', sessionId: this.o.sessionId, resume: this.o.resume, prompt: this.o.prompt, auto: this.o.logInfo.request?.auto });
    try {
      // 실행 직전에도 한 번 더 확인한다 (테스트 모드에서 실제 Claude로 넘어가지 않도록).
      assertClaudeAllowed(this.o.exe);
      // WF_CLAUDE_EXE가 .js면 Node로 실행한다 (테스트용 대체 Claude, gh와 같은 방식).
      const cmd = claudeCommand(this.o.exe, args);
      this.child = spawn(cmd.file, cmd.args, {
        cwd: this.o.cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: cmd.env,
      });
    } catch (e) {
      this.finish(null, `Claude를 실행하지 못했어요: ${(e as Error).message}`);
      return;
    }
    this.child.on('error', (e) => this.finish(null, `Claude를 실행하지 못했어요: ${e.message}`));
    this.child.stdin?.on('error', () => {});
    this.child.stdin?.end(this.o.prompt, 'utf8');

    const rl = readline.createInterface({ input: this.child.stdout! });
    rl.on('line', (line) => this.onLine(line));
    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-4000);
      this.log?.write(`[stderr] ${d.endsWith('\n') ? d : `${d}\n`}`);
    });
    // stdout이 끝까지 읽힌 뒤 close가 오므로 result 이벤트를 놓치지 않는다.
    this.child.on('close', (code) => this.finish(code));

    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.kill();
    }, this.o.timeoutMs);
  }

  cancel() {
    this.cancelled = true;
    this.kill();
  }

  private kill() {
    const pid = this.child?.pid;
    if (!pid || this.finished) return;
    // 자식 프로세스까지 종료한다.
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  }

  private onLine(line: string) {
    this.log?.write(line + '\n');
    let m: Record<string, any>;
    try {
      m = JSON.parse(line);
    } catch {
      if (line.trim()) this.emitEvent({ type: 'stderr', text: line });
      return;
    }
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') this.emitEvent({ type: 'init', model: m.model });
        break;
      case 'rate_limit_event': {
        const info = m.rate_limit_info ?? {};
        this.emit('limit', info);
        this.limit = { rejected: info.status === 'rejected', resetsAt: resetTimeMs(info.resetsAt), credits: info.errorCode === 'credits_required' };
        break;
      }
      case 'assistant':
        this.assistantError = typeof m.error === 'string' ? m.error : undefined;
        for (const c of m.message?.content ?? []) {
          if (c.type === 'tool_use') {
            // 거절 뒤에도 모델이 계속 일했으면 그 거절 때문에 멈춘 것이 아니다.
            if (this.limit?.rejected) this.limit = undefined;
            this.toolNames.set(c.id, c.name);
            this.emitEvent({ type: 'tool', name: c.name, target: this.describe(c.input) });
          } else if (c.type === 'text' && c.text?.trim()) {
            this.emitEvent({ type: 'text', text: c.text });
          }
        }
        break;
      case 'user':
        for (const c of Array.isArray(m.message?.content) ? m.message.content : []) {
          if (c.type === 'tool_result' && c.is_error) {
            this.emitEvent({
              type: 'tool-error',
              name: this.toolNames.get(c.tool_use_id) ?? '도구',
              message: textOf(c.content).replace(/<\/?tool_use_error>/g, '').slice(0, 400),
            });
          }
        }
        break;
      case 'result':
        this.result = {
          subtype: String(m.subtype ?? ''),
          isError: Boolean(m.is_error),
          apiStatus: typeof m.api_error_status === 'number' ? m.api_error_status : undefined,
          text: typeof m.result === 'string' ? m.result : Array.isArray(m.errors) ? m.errors.filter((x: unknown) => typeof x === 'string').join('\n') || undefined : undefined,
          numTurns: m.num_turns,
          costUsd: m.total_cost_usd,
          denials: Array.isArray(m.permission_denials) ? m.permission_denials : [],
        };
        break;
    }
  }

  private denials(): Denial[] {
    return (this.result?.denials ?? []).map((d) => {
      const x = d as { tool_name?: string; tool_input?: Record<string, unknown> };
      const tool = x.tool_name ?? '알 수 없음';
      const filePath = x.tool_input?.file_path ?? x.tool_input?.notebook_path;
      if (typeof filePath === 'string' && ['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(tool)) {
        const p = this.rel(filePath);
        return { tool, path: p, detail: p, kind: this.o.classify(p) };
      }
      return { tool, detail: this.describe(x.tool_input), kind: 'unsupported' as const };
    });
  }

  /** 오류로 끝난 원인. 다른 원인이 분명하면 한도 거절을 받았더라도 한도 때문이라고 보지 않는다. */
  private stopReason(): RunStopReason {
    const { subtype = '', apiStatus, text = '' } = this.result ?? {};
    const err = this.assistantError;
    if (subtype === 'error_max_turns') return 'max-turns';
    const said = `${text}\n${this.stderrTail}`;
    if (/No conversation found/i.test(said)) return 'session';
    if ((err && AUTH_ERRORS.includes(err)) || apiStatus === 401 || apiStatus === 403 || /Invalid API key|run \/login/i.test(said)) return 'auth';
    if (err === 'billing_error' || apiStatus === 402 || (this.limit?.rejected && this.limit.credits)) return 'credits';
    if (!this.limit?.rejected || (err && err !== 'rate_limit') || (apiStatus !== undefined && apiStatus !== 429)) return 'error';
    return this.limit.resetsAt ? 'limit' : 'limit-no-reset';
  }

  private finish(code: number | null, spawnError?: string) {
    if (this.finished) return;
    this.finished = true;
    if (this.timer) clearTimeout(this.timer);

    let outcome: RunOutcome;
    let message: string | undefined;
    let reason: RunStopReason | undefined;
    if (spawnError) {
      reason = 'error';
      outcome = 'error';
      message = spawnError;
    } else if (this.cancelled) {
      outcome = reason = 'cancelled';
      message = '사용자가 실행을 중단했어요.';
    } else if (this.timedOut) {
      outcome = reason = 'timeout';
      message = `제한 시간(${Math.round(this.o.timeoutMs / 60000)}분)을 넘겨 실행을 중단했어요.`;
    } else if (code === 0 && this.result && !this.result.isError) {
      outcome = 'success';
    } else {
      outcome = 'error';
      reason = this.stopReason();
      if (this.result?.subtype === 'error_max_turns') message = `최대 턴 수(${this.o.maxTurns})를 넘겨 Claude가 멈췄어요.`;
      else if (this.result) message = `Claude가 오류로 끝났어요 (${this.result.subtype}). ${this.result.text ?? ''}`.trim();
      else message = `Claude가 결과 없이 종료됐어요 (종료 코드 ${code}). ${this.stderrTail.trim().split('\n').slice(-3).join(' ')}`.trim();
    }

    this.log?.end(logFooter(outcome, code, message));
    this.emitEvent({
      type: 'done',
      outcome,
      exitCode: code,
      message,
      reason,
      resetsAt: reason === 'limit' ? this.limit?.resetsAt : undefined,
      resultText: this.result?.text,
      numTurns: this.result?.numTurns,
      costUsd: this.result?.costUsd,
      denials: this.denials(),
      logFile: this.o.logFile,
    });
  }
}
