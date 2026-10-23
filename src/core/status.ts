import { git, refExists } from './git.js';
import type { PackageDef, ProjectConfig } from './workflow.js';

export interface DoneInfo {
  hash: string;
  subject: string;
  /** 작업 브랜치(base 이후)에는 없고, base에 같은 WP·CT trailer Commit이 있어 완료로 본 경우 */
  inBase?: boolean;
}

export const TRAILER_PACKAGE = 'Workflow-Package';
export const TRAILER_TASK = 'Workflow-Task';

export async function resolveBaseRef(root: string, remote: string, base: string): Promise<string | null> {
  for (const ref of [`refs/remotes/${remote}/${base}`, `refs/heads/${base}`]) {
    if (await refExists(root, ref)) return ref;
  }
  return null;
}

export interface TrailerCommit {
  hash: string;
  subject: string;
  /** Workflow-Package trailer 값 (없으면 빈 문자열) */
  wp: string;
  /** Workflow-Task trailer 값 (없으면 빈 문자열) */
  ct: string;
}

/** git log 인자(range 등)의 Commit과 trailer 값 (최신순). */
export async function trailerCommits(root: string, args: string[]): Promise<TrailerCommit[]> {
  const fmt =
    `%H%x1f%s%x1f%(trailers:key=${TRAILER_PACKAGE},valueonly,separator=%x2C)` +
    `%x1f%(trailers:key=${TRAILER_TASK},valueonly,separator=%x2C)%x1e`;
  const r = await git(root, ['log', `--format=${fmt}`, ...args]);
  if (r.code !== 0) return [];
  const out: TrailerCommit[] = [];
  for (const rec of r.stdout.split('\x1e')) {
    const [hash, subject, wp = '', ct = ''] = rec.replace(/^\s+/, '').split('\x1f');
    if (hash) out.push({ hash, subject, wp: wp.trim(), ct: ct.trim() });
  }
  return out;
}

/** base 해시별 조회 결과. 같은 해시의 이력은 바뀌지 않으므로 재사용한다 (항목 수만 제한하고 이력 범위는 제한하지 않는다). */
const baseCache = new Map<string, Map<string, DoneInfo>>();
const BASE_CACHE_MAX = 64;

/**
 * base에 들어가 있는 이 WP의 trailer Commit (CT별 최신). base 전체 이력을 본다.
 * 같은 패치가 cherry-pick 등으로 base에 먼저 들어가 Rebase가 작업 브랜치 쪽 Commit을 생략한 경우의 근거로 쓴다.
 * 파싱한 Workflow-Package·Workflow-Task 값이 정확히 일치할 때만 근거로 보고, 같은 변경(patch-id)만 있는 경우는 근거로 보지 않는다.
 */
export async function baseTrailerDone(root: string, baseRef: string, wp: string): Promise<Map<string, DoneInfo>> {
  const r = await git(root, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  const baseHash = r.code === 0 ? r.stdout.trim() : '';
  const key = `${root}\0${baseHash}\0${wp}`;
  const hit = baseHash ? baseCache.get(key) : undefined;
  if (hit) return hit;
  const done = new Map<string, DoneInfo>();
  // --grep으로 후보를 줄이고, 실제 판단은 파싱한 trailer 값으로 한다.
  for (const c of await trailerCommits(root, ['--fixed-strings', `--grep=${TRAILER_PACKAGE}: ${wp}`, baseHash || baseRef])) {
    if (c.wp === wp && c.ct && !done.has(c.ct)) done.set(c.ct, { hash: c.hash, subject: c.subject, inBase: true });
  }
  if (baseHash) {
    if (baseCache.size >= BASE_CACHE_MAX) baseCache.delete(baseCache.keys().next().value!);
    baseCache.set(key, done);
  }
  return done;
}

/**
 * CT별 완료 Commit. 작업 브랜치에서 base 이후의 trailer Commit이 우선이고,
 * 거기 없는 CT는 base에 같은 WP·CT trailer Commit이 있을 때만 완료(inBase)로 본다.
 */
export async function deriveDone(root: string, pkg: PackageDef, project: ProjectConfig): Promise<Map<string, DoneInfo>> {
  const done = new Map<string, DoneInfo>();
  const branchRef = `refs/heads/${pkg.branch}`;
  if (!(await refExists(root, branchRef))) return done;
  const baseRef = await resolveBaseRef(root, project.remote, pkg.base);
  const range = baseRef ? `${baseRef}..${branchRef}` : branchRef;

  // git log는 최신순이므로 처음 본 Commit이 해당 CT의 최신 Commit이다.
  for (const c of await trailerCommits(root, [range])) {
    if (c.ct && c.wp === pkg.id && !done.has(c.ct)) done.set(c.ct, { hash: c.hash, subject: c.subject });
  }
  if (baseRef && pkg.tasks.some((t) => !done.has(t.id))) {
    for (const [ct, d] of await baseTrailerDone(root, baseRef, pkg.id)) if (!done.has(ct)) done.set(ct, d);
  }
  return done;
}
