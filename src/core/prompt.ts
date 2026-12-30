import type { PackageDef, TaskDef } from './workflow.js';

export const SYSTEM_RULES = [
  '너는 워크플로 앱이 실행하는 Commit 작업 하나를 수행한다.',
  '- 수정 범위는 앱의 권한 설정이 강제한다. 작업에 꼭 필요하면 허용 경로 밖 파일도 편집을 시도해도 된다.',
  '  거부되면 사용자에게 승인 요청이 표시되므로, 다른 방법으로 우회하지 말고 무엇이 왜 필요한지 결과 보고에 적어라.',
  '- git, 빌드, 테스트, 셸 명령은 실행할 수 없다. Commit과 검증은 앱과 사용자가 담당한다.',
  '- 참고 파일을 우선 사용하고, 그 밖의 코드는 Grep/Glob으로 필요한 심볼만 찾아 해당 부분만 읽어라. 이미 읽은 파일을 다시 읽지 마라.',
  '- 같은 이유로 거부된 편집이나 실패한 도구 호출을 반복하지 마라.',
  '- 작업을 마치면 변경한 파일, 핵심 결정, 남은 문제만 짧게 보고하라. 코드 전문이나 읽은 내용을 다시 붙이지 마라.',
].join('\n');

export function buildTaskPrompt(pkg: PackageDef, task: TaskDef): string {
  const lines: string[] = [];
  lines.push(`# 작업 ${task.id}: ${task.title}`);
  lines.push('');
  lines.push(`Work Package ${pkg.id}: ${pkg.title}`);
  if (pkg.description) lines.push('', pkg.description);
  lines.push('', '## 목표', task.goal);
  lines.push('', '## 완료 조건', ...task.doneWhen.map((d) => `- ${d}`));
  lines.push('', '## 수정 허용 경로', ...task.allow.map((a) => `- ${a}`));
  if (task.context.length) {
    lines.push('', '## 참고 파일 (필요하면 Read로 읽어라)', ...task.context.map((c) => `- ${c}`));
  }
  lines.push('', `작업 정의 원본: ${task.file}`);
  return lines.join('\n');
}

/** 한도 초기화 후 같은 세션을 이어갈 때. 작업 정의는 세션에 이미 있으므로 반복하지 않는다. */
export function buildResumePrompt(task: TaskDef): string {
  return [
    `## 작업 재개: ${task.id}`,
    '사용량 한도로 실행이 중간에 끊겼고 지금 한도가 초기화됐다. 앞에서 받은 작업 정의와 완료 조건은 그대로다.',
    '이미 수정한 파일은 그대로 남아 있다. 되돌리거나 처음부터 다시 하지 말고 남은 부분만 마쳐라.',
  ].join('\n');
}

export function buildRevisePrompt(text: string): string {
  return ['## 수정 요청', text.trim()].join('\n');
}
