import crypto from 'node:crypto';
import type { ModelUsage, UsageWindow } from '../shared/types.js';
import { resetTimeMs } from './claude.js';

type Obj = Record<string, unknown>;

/** 마지막으로 확인한 사용량. account는 어느 계정의 값인지 비교하기 위한 해시다. */
export interface UsageRecord {
  windows: UsageWindow[];
  limited: boolean;
  at: number;
  source: 'query' | 'event';
  account?: string;
}

export const accountKey = (who: string | undefined) => (who ? crypto.createHash('sha256').update(who).digest('hex').slice(0, 16) : undefined);

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const left = (used: unknown) => (typeof used === 'number' && Number.isFinite(used) ? Math.round(Math.min(100, Math.max(0, 100 - used))) : undefined);

const CLAUDE_LABELS: Record<string, string> = {
  session: '5시간 한도',
  five_hour: '5시간 한도',
  weekly_all: '주간 한도',
  seven_day: '주간 한도',
  seven_day_opus: '주간 한도 (Opus)',
  seven_day_sonnet: '주간 한도 (Sonnet)',
};

/** `/usage`가 돌려준 한도 구간. percent는 사용한 비율, resets_at은 ISO 시각이다. */
export function claudeQueryUsage(limits: Obj[], at: number, account?: string): UsageRecord {
  const windows = limits.map((l) => {
    const t = typeof l.resets_at === 'string' ? Date.parse(l.resets_at) : NaN;
    const kind = String(l.kind ?? '한도');
    const scope = typeof l.scope === 'string' ? l.scope : isObj(l.scope) ? Object.values(l.scope).filter((x) => typeof x === 'string').join(' ') : '';
    const label = CLAUDE_LABELS[kind] ?? (l.group === 'weekly' ? '주간 한도' : kind);
    return { label: scope ? `${label} (${scope})` : label, remaining: left(l.percent), resetsAt: Number.isNaN(t) ? undefined : t };
  });
  return { windows, limited: windows.some((w) => w.remaining === 0), at, source: 'query', account };
}

/** 실행 중 받은 rate_limit_event의 rate_limit_info. 구간 정보가 전혀 없으면 undefined */
export function claudeEventUsage(info: Obj, at: number, account?: string): UsageRecord | undefined {
  const one = typeof info.rateLimitType === 'string' ? { [info.rateLimitType]: info } : {};
  const all = isObj(info.unifiedWindows) && Object.keys(info.unifiedWindows).length ? info.unifiedWindows : one;
  const windows = Object.entries(all).flatMap(([kind, v]) =>
    isObj(v) ? [{ label: CLAUDE_LABELS[kind] ?? kind, remaining: left(typeof v.utilization === 'number' ? v.utilization * 100 : undefined), resetsAt: resetTimeMs(v.resetsAt) }] : [],
  );
  if (!windows.length) return undefined;
  return { windows, limited: info.status === 'rejected' || windows.some((w) => w.remaining === 0), at, source: 'event', account };
}

const span = (mins: unknown) => {
  if (typeof mins !== 'number' || mins <= 0) return '한도 (구간 확인 불가)';
  if (mins === 10_080) return '주간 한도';
  if (mins % 1440 === 0) return `${mins / 1440}일 한도`;
  return mins % 60 === 0 ? `${mins / 60}시간 한도` : `${mins}분 한도`;
};

/** account/rateLimits/read 응답. 돌아온 구간만 옮긴다. */
export function codexUsage(r: Obj, at: number, account?: string): UsageRecord {
  const byId = isObj(r.rateLimitsByLimitId) ? Object.values(r.rateLimitsByLimitId).filter(isObj) : [];
  const snaps = byId.length ? byId : isObj(r.rateLimits) ? [r.rateLimits] : [];
  const windows = snaps.flatMap((s) =>
    [s.primary, s.secondary].filter(isObj).map((w) => {
      const name = snaps.length > 1 ? (s.limitName ?? s.limitId) : s.limitName;
      return { label: name ? `${span(w.windowDurationMins)} (${String(name)})` : span(w.windowDurationMins), remaining: left(w.usedPercent), resetsAt: resetTimeMs(w.resetsAt) };
    }),
  );
  return { windows, limited: r.ordinaryUsageAllowed === false || snaps.some((s) => !!s.rateLimitReachedType) || windows.some((w) => w.remaining === 0), at, source: 'query', account };
}

/** 화면에 보여 줄 값. 초기화 시각이 지난 구간의 예전 수치는 쓰지 않는다. */
export function usageView(rec: UsageRecord | undefined, now: number, fresh: boolean): Pick<ModelUsage, 'state' | 'limited' | 'windows' | 'at' | 'source'> {
  if (!rec?.windows.length) return { state: 'none', limited: fresh && !!rec?.limited, windows: [], at: rec?.at, source: rec?.source };
  const windows = rec.windows.map((w) => (w.resetsAt !== undefined && w.resetsAt <= now ? { label: w.label, expired: true } : w));
  const live = windows.some((w) => !w.expired);
  // 초기화 시각을 모르는 예전 한도 도달은 지금도 그런지 알 수 없다.
  const limited = rec.limited && live && (fresh || windows.some((w) => !w.expired && w.resetsAt !== undefined));
  return { state: !live || windows.every((w) => w.remaining === undefined && w.resetsAt === undefined) ? 'none' : fresh ? 'now' : 'last', limited, windows, at: rec.at, source: rec.source };
}
