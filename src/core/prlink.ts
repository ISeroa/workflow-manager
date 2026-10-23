import type { WpPrState, WpPrView } from '../shared/types.js';
import type { PrDetail } from './gh.js';
import type { PrLinkRecord } from './store.js';

/** gh가 돌려준 PR 상태를 WP PR 상태로. MERGED만 WP 완료다. */
export function prStateOf(d: Pick<PrDetail, 'state' | 'isDraft'>): WpPrState {
  if (d.state === 'MERGED') return 'merged';
  if (d.state === 'CLOSED') return 'closed';
  return d.isDraft ? 'draft' : 'open';
}

/** 본문에 이 WP의 표시(`Workflow-Package: <WP>` 줄)가 있는지. 앱이 만든 PR 본문 끝에 들어간다. */
export function hasWpMarker(body: string | undefined, wp: string): boolean {
  return new RegExp(`^Workflow-Package:\\s*${wp.replace(/[-]/g, '\\-')}\\s*$`, 'm').test(body ?? '');
}

/**
 * head 브랜치로 찾은 후보 중 이 WP의 PR로 볼 수 있는 것.
 * base가 같고 본문에 WP 표시가 있는 PR이 정확히 하나일 때만 연결한다. 브랜치 이름만으로는 연결하지 않는다.
 */
export function pickLinked(cands: PrDetail[], wp: string, branch: string, base: string): { link?: PrDetail; ambiguous?: PrDetail[]; reason?: string } {
  const sameHead = cands.filter((c) => c.headRefName === branch);
  if (!sameHead.length) return {};
  const ok = sameHead.filter((c) => c.baseRefName === base && hasWpMarker(c.body, wp));
  if (ok.length === 1) return { link: ok[0] };
  if (ok.length > 1) return { ambiguous: ok, reason: `${wp} 표시가 있는 PR이 ${ok.length}개예요. 어느 PR이 이 WP인지 정할 수 없어 자동으로 판정하지 않았어요.` };
  return {
    ambiguous: sameHead,
    reason: `${branch} 브랜치의 PR이 있지만 base(${base})와 본문의 'Workflow-Package: ${wp}' 표시가 모두 맞는 PR이 없어 연결하지 않았어요. 이 WP의 PR이면 본문 끝에 그 줄을 추가한 뒤 [새로고침]하세요.`,
  };
}

/** 조회 성공 결과를 기록에 반영한다 (오류는 지운다). */
export function withDetail(rec: PrLinkRecord, repo: string, d: PrDetail, at: string): PrLinkRecord {
  return {
    ...rec,
    state: prStateOf(d),
    repo,
    number: d.number,
    url: d.url,
    prTitle: d.title,
    mergedAt: d.mergedAt ?? undefined,
    closedAt: d.closedAt ?? undefined,
    checkedAt: at,
    error: undefined,
    errorAt: undefined,
    candidates: undefined,
    note: undefined,
  };
}

export function toPrView(rec: PrLinkRecord): WpPrView {
  return {
    state: rec.state,
    repo: rec.repo,
    number: rec.number,
    url: rec.url,
    title: rec.prTitle,
    mergedAt: rec.mergedAt,
    closedAt: rec.closedAt,
    checkedAt: rec.checkedAt,
    error: rec.error,
    errorAt: rec.errorAt,
    candidates: rec.candidates,
    note: rec.note,
  };
}
