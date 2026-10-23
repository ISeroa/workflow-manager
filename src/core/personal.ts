import fs from 'node:fs';
import path from 'node:path';

/**
 * PC마다 다른 개인 경로 (로컬 설정에만 저장, Git에 포함하지 않음).
 * 우선순위: 환경 변수(WF_CLAUDE_EXE, WF_GH_EXE, UE_ROOT) → 여기 지정한 경로 → 자동 탐지.
 * 공용 .workflow/project.yaml은 이 값을 모른다.
 */
export interface PersonalPaths {
  claudeExe?: string;
  ghExe?: string;
  /** 저장소 루트(소문자 절대 경로) → 엔진 폴더 */
  ueRoots: Record<string, string>;
}

let current: PersonalPaths = { ueRoots: {} };

export const repoKey = (root: string) => path.resolve(root).toLowerCase();

export function setPersonalPaths(p: PersonalPaths) {
  current = { ...p, ueRoots: { ...p.ueRoots } };
}

/** 지정했지만 지금 없는 경로는 무시한다 (자동 탐지로 넘어감). */
const existing = (p?: string) => (p && fs.existsSync(p) ? p : undefined);

export function personalClaudeExe(): string | undefined {
  return existing(current.claudeExe);
}

export function personalGhExe(): string | undefined {
  return existing(current.ghExe);
}

export function personalUeRoot(repoRoot: string): string | undefined {
  return existing(current.ueRoots[repoKey(repoRoot)]);
}

export function personalPathsSnapshot(): PersonalPaths {
  return { ...current, ueRoots: { ...current.ueRoots } };
}
