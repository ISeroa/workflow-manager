import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { CodexStatus } from '../shared/types.js';

type Obj = Record<string, unknown>;

/** 자동 테스트(WF_TEST=1)에서는 실제 Codex를 쓰지 않는다. 대체 Codex(.js, scripts/fake-codex.js)만 허용한다. */
function assertCodexAllowed(exe: string | undefined) {
  if (process.env.WF_TEST !== '1' || exe?.toLowerCase().endsWith('.js')) return;
  throw new Error(`테스트 모드(WF_TEST=1)에서 실제 Codex 실행을 막았어요${exe ? `: ${exe}` : ''}. WF_CODEX_EXE에 scripts/fake-codex.js를 지정하세요.`);
}

/** Codex CLI 실행 파일. npm의 codex.cmd는 shell 없이 실행할 수 없어 함께 설치된 codex.js를 쓴다. */
export function resolveCodexExe(): string {
  const override = process.env.WF_CODEX_EXE;
  if (override) {
    if (!fs.existsSync(override)) throw new Error(`WF_CODEX_EXE 경로가 없어요: ${override}`);
    assertCodexAllowed(override);
    return override;
  }
  assertCodexAllowed(undefined);
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'));
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  for (const name of ['codex.exe', path.join('node_modules', '@openai', 'codex', 'bin', 'codex.js')]) {
    for (const d of dirs) if (fs.existsSync(path.join(d, name))) return path.join(d, name);
  }
  throw new Error('Codex CLI를 찾지 못했어요. Codex CLI를 설치하거나 WF_CODEX_EXE 환경 변수를 설정하세요.');
}

/** 읽기 전용 세션의 조건. thread와 turn 양쪽에 매번 넘긴다. */
const READ_ONLY = { type: 'readOnly', networkAccess: false } as const;

/** 서버가 묻는 승인·입력 요청은 모두 거절한다 (approvalPolicy가 never여도 쓰기나 외부 동작으로 이어지지 않게). */
const REFUSALS: Record<string, unknown> = {
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  'item/permissions/requestApproval': { permissions: {} },
  'mcpServer/elicitation/request': { action: 'decline', content: null, _meta: null },
  'item/tool/requestUserInput': { answers: {} },
};

/** `codex app-server`와의 연결 하나 (stdio JSONL). 'notification'(method, params), 'exit'(이유)를 내보낸다. */
class CodexServer extends EventEmitter {
  private child: ChildProcess;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: Obj) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private stderrTail = '';
  closed = false;
  /** 이 연결에서 시작했거나 이어받은 스레드 */
  readonly threads = new Set<string>();
  /** 이 연결을 쓰고 있는 요청 수 */
  users = 0;
  /** 새 요청에 쓰지 않고, 남은 요청이 끝나면 닫는다. */
  retired = false;

  constructor(readonly exe: string) {
    super();
    assertCodexAllowed(exe);
    const js = exe.toLowerCase().endsWith('.js');
    this.child = spawn(js ? process.execPath : exe, js ? [exe, 'app-server'] : ['app-server'], {
      env: js ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stderr!.on('data', (d) => (this.stderrTail = (this.stderrTail + String(d)).slice(-2000)));
    this.child.stdin!.on('error', () => {}); // 연결이 끊긴 이유는 close에서 알린다.
    readline.createInterface({ input: this.child.stdout! }).on('line', (l) => this.onLine(l));
    this.child.on('error', (e) => this.onClose(`Codex를 실행하지 못했어요: ${e.message}`));
    this.child.on('close', (code) => this.onClose(`Codex 연결이 끊겼어요 (종료 코드 ${code}). ${this.stderrTail.trim().split('\n').slice(-2).join(' ')}`.trim()));
  }

  private onClose(why: string) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
    }
    this.pending.clear();
    this.emit('exit', why);
  }

  private onLine(line: string) {
    let m: { id?: number | string; method?: string; params?: Obj; result?: Obj; error?: { message?: string } };
    try {
      m = JSON.parse(line);
    } catch {
      return; // 프로토콜 밖의 출력
    }
    if (m.method && m.id !== undefined) {
      const answer = REFUSALS[m.method];
      this.write(answer ? { id: m.id, result: answer } : { id: m.id, error: { code: -32601, message: '읽기 전용 세션에서는 지원하지 않는 요청이에요.' } });
      return;
    }
    if (m.method) return void this.emit('notification', m.method, m.params ?? {});
    const p = this.pending.get(Number(m.id));
    if (!p) return;
    this.pending.delete(Number(m.id));
    clearTimeout(p.timer);
    if (m.error) p.reject(new Error(m.error.message ?? 'Codex가 요청을 거절했어요.'));
    else p.resolve(m.result ?? {});
  }

  private write(o: Obj) {
    if (!this.closed) this.child.stdin!.write(`${JSON.stringify(o)}\n`);
  }

  notify(method: string) {
    this.write({ method });
  }

  request(method: string, params: Obj, timeoutMs = 60_000): Promise<Obj> {
    if (this.closed) return Promise.reject(new Error('Codex 연결이 끊겼어요.'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CodexTimeout(`Codex가 응답하지 않아요 (${method}).`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  kill() {
    const pid = this.child.pid;
    if (this.closed || !pid) return;
    this.child.stdin!.end();
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    // 프로세스가 끝나기를 기다리지 않는다. 그 사이 온 요청이 끊는 중인 연결을 다시 쓰지 않게 한다.
    this.onClose('Codex 연결을 끊었어요.');
  }
}

export class CodexCancelled extends Error {}
class CodexTimeout extends Error {}

/** 설정된 모델을 지금 CLI나 계정에서 쓸 수 없음 */
class CodexModelError extends Error {
  constructor(model: string | undefined, usable: string[] = []) {
    super(
      `Codex 설정의 모델${model ? `(${model})` : ''}은 지금 Codex CLI와 계정에서 쓸 수 없어요. 터미널에서 codex update로 CLI를 업데이트하거나 Codex 설정(config.toml)의 model을 바꾼 뒤 다시 시도하세요.${usable.length ? ` 쓸 수 있는 모델: ${usable.join(', ')}.` : ''}`,
    );
  }
}

const ERROR_TEXT: Record<string, string> = {
  unauthorized: 'Codex 로그인이 만료됐어요. Codex에 다시 로그인하세요.',
  usageLimitExceeded: 'Codex 사용량 한도에 걸렸어요. 한도가 초기화된 뒤 다시 시도하세요.',
  rateLimitExceeded: 'Codex 요청이 너무 잦아요. 잠시 뒤 다시 시도하세요.',
  contextWindowExceeded: 'Codex가 한 번에 볼 수 있는 분량을 넘었어요. 설계 대화였다면 새 초안에서 이어가세요.',
  serverOverloaded: 'Codex 서버가 혼잡해요. 잠시 뒤 다시 시도하세요.',
};

function turnError(e: unknown): Error {
  const { message, codexErrorInfo } = (e ?? {}) as { message?: string; codexErrorInfo?: unknown };
  // 서버 오류는 JSON 원문으로 오기도 한다. 사람이 읽을 문장만 꺼낸다.
  let text = message;
  try {
    const inner = (JSON.parse(message ?? '') as { error?: { message?: string; code?: string } }).error;
    if (inner?.code === 'model_not_found') return new CodexModelError(inner.message?.match(/'([^']+)' model/)?.[1]);
    text = inner?.message ?? message;
  } catch {
    /* 일반 문장 */
  }
  const known = typeof codexErrorInfo === 'string' ? ERROR_TEXT[codexErrorInfo] : undefined;
  return new Error([known, text].filter(Boolean).join(' ') || 'Codex가 오류로 끝났어요.');
}

const FILE_NAME = /[\p{L}\p{N}_.-]*[\p{L}\p{N}_]\.(?:hpp|h|cpp|cs|c|md|ya?ml|json|ini|uproject|uplugin|uasset|umap|tsx?|m?js|py|toml|txt)(?![\p{L}\p{N}_])/giu;

/** 도구 사용을 짧게 보여 줄 문구. 명령 원문 대신 확인하는 파일 이름만 보여 준다. */
export function itemLabel(item: Obj): string | undefined {
  if (item.type === 'commandExecution') {
    const names = [...new Set(String(item.command ?? '').match(FILE_NAME) ?? [])];
    if (names.length) return `확인 중: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` 외 ${names.length - 3}개` : ''}`;
    const search = (item.commandActions as Obj[] | undefined)?.find((a) => a.type === 'search' && a.query);
    return search ? `검색 중: ${String(search.query).slice(0, 60)}` : '저장소를 확인하는 중';
  }
  if (item.type === 'reasoning') return '생각하는 중';
  return undefined;
}

export interface TurnRequest {
  threadId?: string;
  cwd: string;
  instructions: string;
  /** 스레드를 새로 만들었을 때(이전 스레드를 잃었을 때 포함) 요청 앞에 붙일 내용 */
  text: (fresh: boolean) => string;
  schema?: Obj;
  /** 이 요청에만 붙이는 앱의 MCP 서버. 있으면 셸을 비롯한 나머지 도구를 끈다 (PIE 위임). */
  mcp?: { name: string; config: Obj };
  signal: AbortSignal;
  onThread: (threadId: string, lost: boolean) => void;
  /** 스레드까지 준비한 뒤 요청을 보내도 되는지 다시 확인한다. 던지면 turn/start를 보내지 않는다. */
  ready?: () => Promise<void>;
  /** 요청을 보내기 바로 앞에서 동기로 부른다. 여기서 돌아오면 요청이 나간 것으로 본다. 던지면 보내지 않는다. */
  claim?: () => void;
  /** 지금까지 받은 응답 원문 */
  onText: (text: string) => void;
  onActivity: (label: string) => void;
}

/** 앱의 MCP 서버만 남기고 끄는 설정. 사용자의 MCP 서버·앱·웹 검색은 isolation()이 끈다. */
function onlyMcp(m: NonNullable<TurnRequest['mcp']>): Obj {
  const off = ['shell_tool', 'unified_exec', 'view_image', 'image_generation', 'multi_agent', 'goals', 'hooks', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser'];
  return {
    ...Object.fromEntries(off.map((f) => [`features.${f}`, false])),
    // 앱이 범위를 정한 도구라 부를 때마다 승인을 묻지 않는다. 연결하지 못하면 도구 없이 진행하지 않고 실패한다.
    [`mcp_servers.${m.name}`]: { ...m.config, required: true, default_tools_approval_mode: 'approve', startup_timeout_sec: 30, tool_timeout_sec: 180 },
  };
}

/** WP 설계와 CT 코드 검토가 함께 쓰는 읽기 전용 Codex. 서버는 처음 필요할 때 켜고, 끊기면 다음 요청에서 다시 연결한다. */
export class CodexClient {
  private server?: Promise<CodexServer>;
  /** 연결을 쓰고 있는 요청과 상태 확인 수 */
  private active = 0;
  /** 아직 닫지 않은 연결. 새 요청에 쓰지 않는 것도 들어 있다. */
  private open = new Set<CodexServer>();

  private connect(): Promise<CodexServer> {
    if (this.server) return this.server;
    const p = (async () => {
      const s = new CodexServer(resolveCodexExe());
      this.open.add(s);
      s.once('exit', () => {
        this.open.delete(s);
        if (this.server === p) this.server = undefined;
      });
      try {
        await s.request('initialize', { clientInfo: { name: 'workflow_manager', title: 'Workflow Manager', version: '0.1.0' }, capabilities: null });
        s.notify('initialized');
      } catch (e) {
        s.kill();
        throw e;
      }
      return s;
    })();
    this.server = p;
    p.catch(() => {
      if (this.server === p) this.server = undefined;
    });
    return p;
  }

  /** 연결을 빌려 쓴다. 응답하지 않는 연결은 새 요청에서 빼고, 함께 쓰던 다른 요청이 모두 끝나면 닫는다. */
  private async use<T>(fn: (s: CodexServer) => Promise<T>): Promise<T> {
    const s = await this.connect();
    s.users++;
    try {
      return await fn(s);
    } finally {
      s.users--;
      if (s.retired && !s.users) s.kill();
    }
  }

  private async retire(s: CodexServer) {
    s.retired = true;
    const p = this.server;
    if (p && (await p.catch(() => undefined)) === s && this.server === p) this.server = undefined;
  }

  /** 설치·로그인 상태와 설정된 모델을 쓸 수 있는지. 모델은 부르지 않는다. */
  async status(cwd?: string): Promise<CodexStatus> {
    let exe: string;
    try {
      exe = resolveCodexExe();
    } catch (e) {
      return { loggedIn: false, error: (e as Error).message };
    }
    this.active++;
    let badModel = false;
    try {
      return await this.use(async (s) => {
        const r = await s.request('account/read', { refreshToken: false }, 20_000);
        const account = r.account as { type?: string; planType?: string } | null;
        const out: CodexStatus = { exe, loggedIn: !!account || r.requiresOpenaiAuth === false, account: account ? [account.type, account.planType].filter(Boolean).join(' · ') : undefined };
        if (!out.loggedIn) return out;
        try {
          out.model = await this.usableModel(s, await this.config(s, cwd), account);
        } catch (e) {
          if (!(e instanceof CodexModelError)) throw e;
          out.modelError = e.message;
          badModel = true;
        }
        return out;
      });
    } catch (e) {
      return { exe, loggedIn: false, error: (e as Error).message };
    } finally {
      this.active--;
      if (badModel) this.release();
    }
  }

  /** 로그인 상태와 사용량 한도. 모델은 부르지 않고, 초기화 크레딧을 쓰는 메서드도 부르지 않는다. */
  async usage(): Promise<{ loggedIn: boolean; who?: string; plan?: string; limits?: Obj; error?: string }> {
    this.active++;
    try {
      return await this.use(async (s) => {
        const r = await s.request('account/read', { refreshToken: false }, 20_000);
        const a = r.account as { type?: string; planType?: string; email?: string } | null;
        if (!a && r.requiresOpenaiAuth !== false) return { loggedIn: false };
        const out = { loggedIn: true, who: a?.email ?? a?.type, plan: a ? [a.type, a.planType].filter(Boolean).join(' · ') : undefined };
        try {
          return { ...out, limits: await s.request('account/rateLimits/read', {}, 20_000) };
        } catch (e) {
          return { ...out, error: (e as Error).message };
        }
      });
    } finally {
      this.active--;
    }
  }

  /** CLI를 업데이트한 뒤 다시 확인할 때 새 버전으로 연결하도록, 진행 중인 요청이 없으면 서버를 내린다. */
  private release() {
    if (!this.active) this.dispose();
  }

  private async config(s: CodexServer, cwd?: string): Promise<Obj> {
    return ((await s.request('config/read', { includeLayers: false, cwd: cwd ?? null })).config as Obj | undefined) ?? {};
  }

  /**
   * 이 저장소에서 쓸 모델. ChatGPT 로그인이면 서버가 주는 목록에 있는지 확인하고, 없으면 요청을 보내기 전에 막는다.
   * API 키나 다른 제공자는 목록에 없는 모델도 쓸 수 있어 확인하지 않는다. 목록을 받지 못했을 때도 막지 않는다.
   */
  private async usableModel(s: CodexServer, config: Obj, account: { type?: string } | null): Promise<string | undefined> {
    const model = (config.model as string | null) ?? undefined;
    if (account?.type !== 'chatgpt' || (config.model_provider && config.model_provider !== 'openai')) return model;
    const all: { id: string; model: string; hidden?: boolean; isDefault?: boolean }[] = [];
    try {
      let cursor: string | null = null;
      do {
        const r: Obj = await s.request('model/list', { includeHidden: true, cursor }, 20_000);
        all.push(...((r.data as typeof all | undefined) ?? []));
        cursor = (r.nextCursor as string | null | undefined) ?? null;
      } while (cursor);
    } catch (e) {
      if (s.closed) throw e;
      return model;
    }
    if (!model) return all.find((m) => m.isDefault)?.model;
    if (all.length && !all.some((m) => m.model === model || m.id === model)) throw new CodexModelError(model, all.filter((m) => !m.hidden).map((m) => m.model));
    return model;
  }

  /** 사용자의 Codex 설정에 있는 MCP 서버·앱·플러그인·hook은 샌드박스 밖에서 쓰기를 할 수 있어 읽기 전용 세션에서는 모두 끈다. */
  private isolation(config: Obj): Obj {
    const servers = Object.keys((config.mcp_servers as Obj | undefined) ?? {});
    return {
      'features.apps': false,
      'features.plugins': false,
      'features.hooks': false,
      web_search: 'disabled',
      ...Object.fromEntries(servers.map((n) => [`mcp_servers.${/^[\w-]+$/.test(n) ? n : JSON.stringify(n)}.enabled`, false])),
    };
  }

  private async openThread(s: CodexServer, o: TurnRequest, config: Obj, model: string | undefined): Promise<{ id: string; fresh: boolean; lost: boolean }> {
    if (o.threadId && s.threads.has(o.threadId)) return { id: o.threadId, fresh: false, lost: false };
    const common = { cwd: o.cwd, approvalPolicy: 'never', sandbox: 'read-only', developerInstructions: o.instructions, config: { ...this.isolation(config), ...(o.mcp ? onlyMcp(o.mcp) : {}) }, model };
    let r: Obj | undefined;
    let lost = false;
    if (o.threadId) {
      try {
        r = await s.request('thread/resume', { ...common, threadId: o.threadId, excludeTurns: true }, Number(process.env.WF_CODEX_START_MS ?? 60_000));
      } catch (e) {
        // 기록이 없거나 읽을 수 없는 스레드만 저장해 둔 초안으로 새로 시작한다. 잠깐의 오류로 대화를 버리지 않는다.
        if (s.closed || e instanceof CodexTimeout || !/rollout|thread not found/i.test((e as Error).message)) throw e;
        lost = true;
      }
    }
    const fresh = !r;
    r ??= await s.request('thread/start', { ...common, serviceName: 'workflow_manager' });
    const sandbox = r.sandbox as { type?: string; networkAccess?: boolean } | undefined;
    if (sandbox?.type !== 'readOnly' || sandbox.networkAccess || r.approvalPolicy !== 'never') {
      throw new Error('Codex를 읽기 전용으로 열지 못해 요청을 시작하지 않았어요. Codex 관리 설정을 확인하세요.');
    }
    const id = (r.thread as { id: string }).id;
    s.threads.add(id);
    return { id, fresh, lost };
  }

  /** 요청 한 번. 마지막 응답 원문을 돌려준다. */
  async turn(o: TurnRequest): Promise<string> {
    this.active++;
    let badModel = false;
    try {
      return await this.use((s) => this.runTurn(s, o));
    } catch (e) {
      badModel = e instanceof CodexModelError;
      throw e;
    } finally {
      this.active--;
      if (badModel) this.release();
    }
  }

  private async runTurn(s: CodexServer, o: TurnRequest): Promise<string> {
    const stop = () => {
      if (o.signal.aborted) throw new CodexCancelled('요청을 취소했어요.');
    };
    stop();
    const acc = await s.request('account/read', { refreshToken: false });
    if (!acc.account && acc.requiresOpenaiAuth !== false) throw new Error('Codex에 로그인되어 있지 않아요. Codex에 로그인한 뒤 다시 시도하세요.');
    const config = await this.config(s, o.cwd);
    const model = await this.usableModel(s, config, acc.account as { type?: string } | null);
    stop();
    const thread = await this.openThread(s, o, config, model);
    o.onThread(thread.id, thread.lost);
    stop();
    await o.ready?.();
    stop();
    if (s.closed) throw new Error('Codex 연결이 끊겼어요.');
    // 아래에서 turn/start를 쓸 때까지 비동기 작업을 넣지 않는다.
    o.claim?.();

    const idleMs = Number(process.env.WF_CODEX_IDLE_MS ?? 10 * 60_000);
    return new Promise<string>((resolve, reject) => {
      const texts = new Map<string, string>();
      let last = '';
      let turnId: string | undefined;
      let interrupting = false;
      let idle: NodeJS.Timeout;
      let force: NodeJS.Timeout | undefined;
      let ended = false;
      const end = (fn: () => void) => {
        ended = true;
        clearTimeout(idle);
        clearTimeout(force);
        s.off('notification', onNote);
        s.off('exit', onExit);
        o.signal.removeEventListener('abort', abort);
        fn();
      };
      /** 서버에서는 계속 진행 중일 수 있는 요청을 포기한다. 같은 연결의 다른 요청은 끊지 않는다. */
      const giveUp = (e: Error) => {
        if (turnId && !interrupting) s.request('turn/interrupt', { threadId: thread.id, turnId }, 10_000).catch(() => {});
        void this.retire(s).then(() => end(() => reject(e)));
      };
      const touch = () => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          giveUp(new Error('Codex가 오랫동안 응답하지 않아 요청을 멈췄어요. 다시 시도하세요.'));
        }, idleMs);
      };
      const onExit = (why: string) => end(() => reject(o.signal.aborted ? new CodexCancelled('요청을 취소했어요.') : new Error(why)));
      const onAbort = () => {
        if (interrupting || !turnId) return; // turn id를 받으면 그때 중단한다.
        interrupting = true;
        s.request('turn/interrupt', { threadId: thread.id, turnId }, 10_000).catch(() => {});
      };
      const abort = () => {
        onAbort();
        // 중단 요청에 답하지 않으면 기다리지 않고 끝낸다.
        force ??= setTimeout(() => giveUp(new CodexCancelled('요청을 취소했어요.')), 8000);
      };
      /** turn id를 받기 전에 온 알림. 어느 요청의 것인지 알 수 있을 때까지 미룬다. */
      let early: [string, Obj][] = [];
      const onNote = (method: string, p: Obj) => {
        if (ended || p.threadId !== thread.id) return;
        if (!turnId) return void early.push([method, p]);
        // 같은 스레드에서 앞선 요청이 늦게 보낸 내용은 이번 답이 아니다.
        if ((p.turnId ?? (p.turn as Obj | undefined)?.id ?? turnId) !== turnId) return;
        touch();
        const item = p.item as Obj | undefined;
        if (method === 'item/started' && item) {
          const label = itemLabel(item);
          if (label) o.onActivity(label);
        } else if (method === 'item/agentMessage/delta') {
          const id = String(p.itemId);
          texts.set(id, (texts.get(id) ?? '') + String(p.delta ?? ''));
          o.onText(texts.get(id)!);
        } else if (method === 'item/completed' && item?.type === 'agentMessage') {
          last = String(item.text ?? '');
          o.onText(last);
        } else if (method === 'error' && p.willRetry) {
          o.onActivity(`다시 연결하는 중: ${turnError(p.error).message}`);
        } else if (method === 'turn/completed') {
          const t = p.turn as { status?: string; error?: unknown };
          if (t.status === 'completed') end(() => resolve(last));
          else if (t.status === 'interrupted') end(() => reject(new CodexCancelled('요청을 취소했어요.')));
          else end(() => reject(turnError(t.error)));
        }
      };
      s.on('notification', onNote);
      s.on('exit', onExit);
      o.signal.addEventListener('abort', abort);
      touch();
      s.request('turn/start', {
        threadId: thread.id,
        input: [{ type: 'text', text: o.text(thread.fresh), text_elements: [] }],
        cwd: o.cwd,
        // 이어받은 스레드에 예전 모델이 남아 있어도 지금 설정을 따른다.
        model,
        approvalPolicy: 'never',
        sandboxPolicy: READ_ONLY,
        outputSchema: o.schema,
      }, Number(process.env.WF_CODEX_START_MS ?? 60_000)).then(
        (r) => {
          turnId = (r.turn as { id: string }).id;
          if (o.signal.aborted) onAbort();
          const queued = early;
          early = [];
          for (const [m, p] of queued) onNote(m, p);
        },
        (e: Error) => {
          // 답이 늦을 뿐 서버에서는 계속 진행 중일 수 있다.
          if (e instanceof CodexTimeout) giveUp(o.signal.aborted ? new CodexCancelled('요청을 취소했어요.') : e);
          else end(() => reject(e));
        },
      );
    });
  }

  dispose() {
    void this.server?.then((s) => s.kill()).catch(() => {});
    this.server = undefined;
    for (const s of [...this.open]) s.kill();
  }
}
