import { git, refExists } from './git.js';
import { isAncestor } from './rebase.js';

/** 선행 브랜치 이름을 실제 ref로. 원격 추적 ref(최신 Fetch 결과)를 우선한다. */
export async function resolveParentRef(root: string, remote: string, parent: string): Promise<string | undefined> {
  for (const ref of [`refs/remotes/${remote}/${parent}`, `refs/heads/${parent}`]) {
    if (await refExists(root, ref)) return ref;
  }
  return undefined;
}

/**
 * Stack Anchor(선행 브랜치에서 갈라진 지점)의 내용이 target에 이미 들어갔는지.
 * - Merge Commit / Fast-forward: anchor가 target의 조상
 * - Squash / Rebase Merge: anchor를 target에 합쳐도 target 트리가 그대로 (anchor의 변경이 모두 target에 있음)
 * 들어갔으면 판단 근거를, 아니면 undefined를 돌려준다.
 */
export async function anchorMergedInto(root: string, anchor: string, target: string): Promise<string | undefined> {
  if (await isAncestor(root, anchor, target)) return 'Merge: Stack Anchor가 대상 브랜치 이력에 포함됨';
  const r = await git(root, ['merge-tree', '--write-tree', target, anchor]);
  if (r.code !== 0) return undefined;
  const tree = r.stdout.split(/\r?\n/)[0]?.trim();
  const tt = (await git(root, ['rev-parse', '--verify', '--quiet', `${target}^{tree}`])).stdout.trim();
  return tree && tree === tt ?'Squash/Rebase Merge: 선행 브랜치의 변경이 모두 대상 브랜치에 들어 있음' : undefined;
}

/** 백업 브랜치 이름 (로컬 전용, Push하지 않음) */
export function backupBranchName(branch: string, at = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const ts = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  return `wf-backup/${branch}/${ts}`;
}
