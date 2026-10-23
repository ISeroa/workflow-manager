import fs from 'node:fs';
import path from 'node:path';
import type { GitOpState } from '../shared/types.js';
import { git, type GitResult } from './git.js';

/** 대화형 편집기를 띄우지 않게 한다 (continue 중 커밋 메시지 편집 등). */
export const NON_INTERACTIVE_ENV = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' };

async function gitPath(root: string, name: string): Promise<string> {
  const r = await git(root, ['rev-parse', '--git-path', name]);
  const p = r.stdout.trim();
  return path.isAbsolute(p) ? p : path.join(root, p);
}

const readTrim = (p: string) => {
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch {
    return undefined;
  }
};

/** 진행 중인 Git 작업(rebase/merge/cherry-pick/revert)과 충돌 파일. 항상 실제 파일 상태로 판단한다. */
export async function gitOpState(root: string): Promise<GitOpState> {
  const conflictsOf = async () => {
    const r = await git(root, ['diff', '--name-only', '--diff-filter=U']);
    return r.stdout.split(/\r?\n/).filter(Boolean);
  };
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const d = await gitPath(root, dir);
    if (!fs.existsSync(d)) continue;
    // rebase-apply는 git am도 쓴다 (applying 파일). am은 앱에서 계속·취소를 지원하지 않는다.
    if (dir === 'rebase-apply' && fs.existsSync(path.join(d, 'applying'))) {
      return {
        kind: 'am',
        conflicts: await conflictsOf(),
        guide: 'git am(패치 적용)이 진행 중이에요. 앱에서는 계속·취소를 지원하지 않아요. 터미널에서 git am --continue 또는 git am --abort로 마무리한 뒤 [새로고침]하세요.',
      };
    }
    const headName = readTrim(path.join(d, 'head-name'));
    const cur = Number(readTrim(path.join(d, dir === 'rebase-merge' ? 'msgnum' : 'next')));
    const end = Number(readTrim(path.join(d, dir === 'rebase-merge' ? 'end' : 'last')));
    const conflicts = await conflictsOf();
    // 충돌이 없고 스테이징·작업 트리 변경도 없는데 멈춰 있으면, 해결 결과 빈 Commit이 된 경우다.
    // Git은 skip을 제안하지만 앱은 자동으로 건너뛰지 않는다.
    const emptyStop =
      conflicts.length === 0 &&
      (await git(root, ['diff', '--cached', '--quiet', 'HEAD'])).code === 0 &&
      (await git(root, ['diff', '--quiet'])).code === 0;
    return {
      kind: 'rebase',
      backend: dir === 'rebase-merge' ? 'merge' : 'apply',
      branch: headName?.replace(/^refs\/heads\//, ''),
      origHead: readTrim(path.join(d, 'orig-head')),
      onto: readTrim(path.join(d, 'onto')),
      step: Number.isFinite(cur) && Number.isFinite(end) ? { current: cur, total: end } : undefined,
      conflicts,
      emptyStop,
      guide: emptyStop
        ? '충돌을 해결한 결과 이 Commit에 남는 변경이 없어(빈 Commit) Git이 멈췄어요. 앱은 자동으로 건너뛰지 않아요. 건너뛰려면 터미널에서 직접 git rebase --skip을 실행한 뒤 [새로고침]하고, 아니면 [Rebase 취소]하세요.'
        : undefined,
    };
  }
  for (const [file, kind] of [
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
  ] as const) {
    if (fs.existsSync(await gitPath(root, file))) {
      return {
        kind,
        conflicts: await conflictsOf(),
        guide: `git ${kind}이 진행 중이에요. 앱에서는 계속·취소를 지원하지 않아요. 터미널에서 git ${kind} --continue 또는 git ${kind} --abort로 마무리한 뒤 [새로고침]하세요.`,
      };
    }
  }
  return { kind: null, conflicts: [] };
}

export async function isAncestor(root: string, a: string, b: string): Promise<boolean> {
  return (await git(root, ['merge-base', '--is-ancestor', a, b])).code === 0;
}

export async function revParse(root: string, ref: string): Promise<string | undefined> {
  const r = await git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

export interface CommitLine {
  hash: string;
  subject: string;
  email: string;
}

/** range의 Commit 목록 (최신순) */
export async function commitsIn(root: string, range: string[]): Promise<CommitLine[]> {
  const r = await git(root, ['log', '--format=%H%x1f%s%x1f%ae', ...range]);
  if (r.code !== 0) return [];
  return r.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [hash, subject, email] = l.split('\x1f');
      return { hash, subject, email };
    });
}

/** upstream에 같은 변경(patch-id)이 있는 head 쪽 Commit 해시 (git cherry의 '-' 표시). limit이 있으면 limit..head만 본다. */
export async function patchEquivalent(root: string, upstream: string, head: string, limit?: string): Promise<Set<string>> {
  const r = await git(root, ['cherry', upstream, head, ...(limit ? [limit] : [])]);
  const set = new Set<string>();
  for (const l of r.stdout.split(/\r?\n/)) if (l.startsWith('- ')) set.add(l.slice(2).trim());
  return set;
}

export function runRebase(root: string, args: string[]): Promise<GitResult> {
  return git(root, ['rebase', ...args], NON_INTERACTIVE_ENV);
}

/**
 * 확인한 원격 해시를 명시한 force-with-lease Push. 확인 이후 원격이 바뀌었으면 Git이 거부한다.
 * --force는 쓰지 않는다.
 */
export function pushWithLease(root: string, remote: string, branch: string, expectedRemoteHash: string): Promise<GitResult> {
  return git(root, ['push', `--force-with-lease=refs/heads/${branch}:${expectedRemoteHash}`, '-u', remote, `refs/heads/${branch}:refs/heads/${branch}`], {
    GIT_TERMINAL_PROMPT: '0',
  });
}
