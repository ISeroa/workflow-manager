import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { CheckResult, VerifyEvent } from '../shared/types.js';
import { gitOk, headHash, status, type StatusEntry } from './git.js';
import type { VerifyItem } from './workflow.js';

const TAIL_CHARS = 12_000;

/** 파일별 내용 해시. 크기·수정·변경 시각이 같으면 다시 읽지 않는다 (큰 에셋을 포커스마다 읽지 않기 위해). */
const hashCache = new Map<string, { stamp: string; hash: string }>();

const statStamp = (st: fs.BigIntStats) => `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;

async function contentHash(root: string, rel: string): Promise<string> {
  const abs = path.join(root, rel);
  let st: fs.BigIntStats;
  try {
    st = await fs.promises.lstat(abs, { bigint: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? 'absent' : `unreadable:${code}`;
  }
  if (st.isSymbolicLink()) return `link:${await fs.promises.readlink(abs).catch(() => '')}`;
  // 하위 저장소(submodule 등)는 가리키는 Commit으로 비교한다.
  if (st.isDirectory()) return `dir:${await headHash(abs)}`;
  const stamp = statStamp(st);
  const hit = hashCache.get(abs);
  if (hit?.stamp === stamp) return hit.hash;
  try {
    const h = crypto.createHash('sha1');
    for await (const chunk of fs.createReadStream(abs)) h.update(chunk as Buffer);
    const hash = h.digest('hex');
    // 읽는 도중 바뀌었으면 다음에 다시 읽도록 캐시하지 않는다.
    if (statStamp(await fs.promises.lstat(abs, { bigint: true })) === stamp) hashCache.set(abs, { stamp, hash });
    return hash;
  } catch (e) {
    // 다른 프로그램이 잠근 파일: 크기나 시각이 바뀌면 다른 상태로 본다.
    return `unreadable:${(e as NodeJS.ErrnoException).code}:${stamp}`;
  }
}

export interface TreeState {
  head: string;
  /** HEAD와 변경 파일 내용의 지문. 같은 내용이면 스테이징 여부와 관계없이 같다. */
  fingerprint: string;
  entries: StatusEntry[];
  /** HEAD와 다른 경로별 내용 버전 */
  versions: Map<string, string>;
}

/** 작업 트리의 현재 변경. 화면 갱신용 조회가 사용자의 git 명령과 index.lock을 다투지 않게 한다. */
export async function treeState(root: string): Promise<TreeState> {
  const env = { GIT_OPTIONAL_LOCKS: '0' };
  const [head, entries, raw] = await Promise.all([
    headHash(root),
    status(root, env),
    gitOk(root, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', 'HEAD'], env),
  ]);
  const modes = new Map<string, string>();
  const parts = raw.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) modes.set(parts[i + 1], parts[i].split(' ')[1]);
  for (const e of entries) if (e.x === '?') modes.set(e.path, '100644');

  const versions = new Map<string, string>();
  const h = crypto.createHash('sha1').update(head);
  for (const p of [...modes.keys()].sort()) {
    const v = `${modes.get(p)}:${await contentHash(root, p)}`;
    versions.set(p, v);
    h.update(JSON.stringify([p, v]));
  }
  // 되돌리거나 Commit한 파일의 캐시는 남기지 않는다.
  const live = new Set([...versions.keys()].map((p) => path.join(root, p)));
  for (const abs of hashCache.keys()) if (abs.startsWith(path.join(root, path.sep)) && !live.has(abs)) hashCache.delete(abs);
  return { head, fingerprint: h.digest('hex'), entries, versions };
}

/** 작업 트리 상태 지문. 검증·승인·검토가 지금 내용에 대한 것인지 판단하는 데 쓴다. */
export async function treeFingerprint(root: string): Promise<string> {
  return (await treeState(root)).fingerprint;
}

export async function isClean(root: string): Promise<boolean> {
  return (await gitOk(root, ['status', '--porcelain'])).trim() === '';
}

/** 검증 명령을 순서대로 실행한다. 하나가 실패하면 나머지는 건너뛴다. */
export class VerifyRun extends EventEmitter {
  private child?: ChildProcess;
  private cancelled = false;
  private timedOut = false;
  private log?: fs.WriteStream;

  constructor(
    private readonly o: { cwd: string; items: VerifyItem[]; timeoutMs: number; logFile: string; env?: Record<string, string> },
  ) {
    super();
  }

  private emitEvent(e: VerifyEvent) {
    this.emit('event', e);
  }

  /** 로그 파일을 연다. 열지 못하면 검증을 시작하지 않는다. */
  async open(): Promise<void> {
    fs.mkdirSync(path.dirname(this.o.logFile), { recursive: true });
    const log = fs.createWriteStream(this.o.logFile, { flags: 'a' });
    await new Promise<void>((resolve, reject) => {
      log.once('open', () => resolve());
      log.once('error', reject);
    });
    // 검증 도중 로그를 쓰지 못해도 검증 결과는 끝까지 낸다.
    log.on('error', () => {});
    this.log = log;
  }

  async start(): Promise<void> {
    if (!this.log) await this.open();
    const runItems = this.o.items.filter((i) => i.kind === 'run');
    const results: CheckResult[] = [];
    this.emitEvent({ type: 'started', names: runItems.map((i) => i.name) });

    let stop = false;
    for (let i = 0; i < runItems.length; i++) {
      const item = runItems[i];
      if (stop || this.cancelled) {
        results.push({ name: item.name, command: item.command!, outcome: 'skipped', exitCode: null, durationMs: 0, tail: '' });
        continue;
      }
      this.emitEvent({ type: 'check-start', index: i, name: item.name, command: item.command! });
      const r = await this.runOne(i, item);
      results.push(r);
      this.emitEvent({ type: 'check-done', index: i, result: r });
      if (r.outcome !== 'passed') stop = true;
    }

    const outcome = this.cancelled ? 'cancelled' : results.every((r) => r.outcome === 'passed') ? 'passed' : 'failed';
    this.log?.end(`# done ${outcome}\n`);
    this.emitEvent({ type: 'done', outcome, results, logFile: this.o.logFile });
  }

  cancel() {
    this.cancelled = true;
    this.kill();
  }

  private kill() {
    const pid = this.child?.pid;
    if (pid) execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  }

  private runOne(index: number, item: VerifyItem): Promise<CheckResult> {
    return new Promise((resolve) => {
      const t0 = Date.now();
      let tail = '';
      this.timedOut = false;
      this.log?.write(`\n# [${item.name}] ${item.command}\n`);
      const child = spawn(item.command!, {
        cwd: this.o.cwd,
        shell: true,
        windowsHide: true,
        env: { ...process.env, ...this.o.env, PYTHONIOENCODING: 'utf-8', FORCE_COLOR: '0', NO_COLOR: '1' },
      });
      this.child = child;
      // Windows 기본 도구(cmd, MSBuild 등)는 cp949로 출력하므로 UTF-8로 읽을 수 없으면 cp949로 바꾼다.
      let decoder = new TextDecoder('utf-8', { fatal: true });
      let fallback = false;
      const decode = (d: Buffer) => {
        if (!fallback) {
          try {
            return decoder.decode(d, { stream: true });
          } catch {
            fallback = true;
            decoder = new TextDecoder('euc-kr');
          }
        }
        return decoder.decode(d, { stream: true });
      };
      const onData = (d: Buffer) => {
        const text = decode(d);
        this.log?.write(text);
        tail = (tail + text).slice(-TAIL_CHARS);
        this.emitEvent({ type: 'output', index, text });
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      const timer = setTimeout(() => {
        this.timedOut = true;
        this.kill();
      }, this.o.timeoutMs);
      const finish = (code: number | null, error?: string) => {
        clearTimeout(timer);
        this.child = undefined;
        let outcome: CheckResult['outcome'];
        if (error) outcome = 'error';
        else if (this.cancelled) outcome = 'cancelled';
        else if (this.timedOut) outcome = 'timeout';
        else outcome = code === 0 ? 'passed' : 'failed';
        if (error) tail += `\n${error}`;
        resolve({ name: item.name, command: item.command!, outcome, exitCode: code, durationMs: Date.now() - t0, tail });
      };
      child.on('error', (e) => finish(null, `명령을 실행하지 못했어요: ${e.message}`));
      child.on('close', (code) => finish(code));
    });
  }
}
