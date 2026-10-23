/**
 * PR 제목 규칙. 대상 저장소의 .workflow/project.yaml `pr_title`에서 정한다 (Workflow Manager 자체 규칙이 아님).
 * 범용 규칙 해석기가 아니라, 지원하는 두 형식만 검사한다.
 * - conventional: Conventional Commits 제목 `type(scope): 요약` (scope·`!`는 선택)
 * - plain: 형식 제약 없음 (비어 있지만 않으면 됨). 저장소가 자유 형식임을 명시할 때 쓴다.
 */
export interface PrTitleRule {
  style: 'conventional' | 'plain';
  /** conventional에서 허용하는 type */
  types: string[];
  /** 정하면 scope는 이 중 하나여야 한다 */
  scopes?: string[];
  requireScope: boolean;
}

export const CONVENTIONAL_TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert'];

const CONVENTIONAL = /^([a-z]+)(?:\(([^()\s]+)\))?(!)?: (\S.*)$/;

/** 최종 PR 제목 형식 검사. 규칙이 없으면(미설정) 형식을 검사하지 않는다. */
export function checkPrTitle(title: string, rule?: PrTitleRule): { ok: boolean; reason?: string } {
  const t = title.trim();
  if (!t) return { ok: false, reason: 'PR 제목을 입력하세요.' };
  if (!rule || rule.style === 'plain') return { ok: true };
  const m = t.match(CONVENTIONAL);
  if (!m) return { ok: false, reason: `이 저장소는 Conventional Commits 형식을 써요: type(scope): 요약 (예: feat(monster): 근접 몬스터 수동 전투 구현).` };
  const [, type, scope] = m;
  if (!rule.types.includes(type)) return { ok: false, reason: `type '${type}'는 허용되지 않아요. 허용: ${rule.types.join(', ')}.` };
  if (rule.requireScope && !scope) return { ok: false, reason: '이 저장소는 scope가 필요해요: type(scope): 요약.' };
  if (scope && rule.scopes?.length && !rule.scopes.includes(scope)) return { ok: false, reason: `scope '${scope}'는 허용되지 않아요. 허용: ${rule.scopes.join(', ')}.` };
  return { ok: true };
}

/**
 * WP 요약(제목)으로 PR 제목 초안을 만든다. 규칙에 필요한 값(type)이 없으면 임의로 정하지 않고 missing으로 알린다.
 */
export function suggestPrTitle(summary: string, rule: PrTitleRule | undefined, type?: string, scope?: string): { title: string; missing?: string } {
  if (!rule || rule.style === 'plain') return { title: summary };
  if (!type) return { title: summary, missing: 'type' };
  return { title: `${type}${scope ? `(${scope})` : ''}: ${summary}` };
}
