import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CLAUDE_LOGIN_REQUIRED,
  FONT_LIMITS,
  PACKAGE_SCOPE,
  type Activity,
  type BranchSwitchView,
  type SectionId,
  type ViewState,
  type ChangedFile,
  type ChangesView,
  type CodexReviewView,
  type CheckResult,
  type ConversationSession,
  type DoctorCheck,
  type FixAction,
  type FixResult,
  type LocalSettings,
  type PathKind,
  type PushPlan,
  type RebaseMode,
  type RebasePlan,
  type ThemeChoice,
  type IpcResult,
  type PackageView,
  type PrView,
  type RunEvent,
  type Snapshot,
  type StackStartPlan,
  type StackView,
  type TaskState,
  type TaskView,
  type VerifyEvent,
  type VerifyView,
  type CompletedWp,
  type GuideStepView,
  type WpPrView,
  type WfApi,
} from '../shared/types';
import { checkPrTitle } from '../shared/prtitle';
import { PieDialog, PieResult } from './Pie';
import { Composer, Conversation } from './Conversation';
import { DesignPanel } from './Design';

declare global {
  interface Window {
    wf: WfApi;
  }
}

type Sel = { wp: string; ct: string };
type RebaseState = { wp: string; mode: RebaseMode; plan?: RebasePlan; loading: boolean };

/** Stacked 상태 표시. 색만이 아니라 기호·문구를 함께 쓴다. */
const STACK_BADGE: Record<StackView['state'], { cls: string; text: string }> = {
  stacked: { cls: 'plain', text: '⧉ Stacked · 선행 PR 대기' },
  'parent-updated': { cls: 'next', text: '↻ 선행 브랜치 갱신됨' },
  included: { cls: 'warn', text: '≈ 선행 변경 포함 · PR Merge 확인 필요' },
  ready: { cls: 'done', text: '✓ Ready to Rebase' },
  conflict: { cls: 'fail', text: '✕ Rebase Conflict' },
  broken: { cls: 'warn', text: '! Stack 확인 필요' },
  rebased: { cls: 'plain', text: '✓ 대상으로 이동 완료' },
};

function StackBadge({ wp, s }: { wp: string; s: StackView }) {
  const b = STACK_BADGE[s.state];
  const title = [
    `최종 대상: ${s.target} (${s.targetRef})`,
    `임시 기반: ${s.parent}${s.parentHash ? ` ${s.parentHash.slice(0, 7)}` : ' (삭제됨)'}`,
    `Stack Anchor: ${s.anchor.slice(0, 7)}`,
    `구현 Commit: ${s.commits}`,
    s.reason ?? '',
    s.parentPr?.number ? `선행 PR #${s.parentPr.number} ${s.parentPr.state ?? ''} → ${s.parentPr.base ?? ''}${s.parentPr.checkedAt ? ` (확인 ${fmtTime(s.parentPr.checkedAt)})` : ''}` : '선행 PR: 아직 연결되지 않음',
    s.parentPr?.note ?? '',
    s.parentPr?.error ? `이번 확인 실패: ${s.parentPr.error}` : '',
    s.backups.length ? `백업: ${s.backups[s.backups.length - 1]}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <span className={`badge ${b.cls}`} title={title} data-testid={`stack-${wp}`}>
      {b.text}
    </span>
  );
}
type DoneEvent = Extract<RunEvent, { type: 'done' }>;
type Live = { names: string[]; current: number; outputs: string[]; results: (CheckResult | undefined)[]; outcome?: string };

const STATE_ICON: Record<TaskState, string> = { done: '✓', next: '▶', pending: '○', running: '◐', review: '!', unverified: '?', merged: '✓' };
const STATE_LABEL: Record<TaskState, string> = {
  done: '커밋 완료',
  next: '다음 작업',
  pending: '대기',
  running: '실행 중',
  review: '검토 필요',
  unverified: '확인 필요',
  merged: 'WP Merge로 완료',
};
const LOST_TEXT = '확인 필요: Rebase 후 완료 기록을 찾지 못함';
export const FILE_STATUS: Record<ChangedFile['status'], string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' };
export const CATEGORY_LABEL = { allowed: '', outOfScope: '범위 밖', protected: '보호 경로 · 직접 작업' };
const OUTCOME_LABEL = { success: '완료', error: '실패', cancelled: '중단됨', timeout: '시간 초과' };
const CHECK_LABEL: Record<CheckResult['outcome'], string> = {
  passed: '통과',
  failed: '실패',
  skipped: '건너뜀',
  cancelled: '중단됨',
  timeout: '시간 초과',
  error: '실행 오류',
};
const LIVE_CHARS = 6000;
/** 창 포커스가 연달아 바뀌어도 변경 목록은 한 번만 다시 읽는다. */
const FOCUS_SYNC_MS = 250;

/** CT별로 작성 중인 입력. subject가 없으면 기본 제목을 쓴다. */
type Draft = { text?: string; attach?: boolean; subject?: string };
/** Commit 전 확인 체크. 확인할 때의 작업 트리 내용(fp)이 지금과 같을 때만 유효하다. */
type Approval = { fp: string; oos: boolean; prot: boolean; binary: boolean; manual: string[] };
const NO_APPROVAL: Approval = { fp: '', oos: false, prot: false, binary: false, manual: [] };
/** PR 준비 여부에 영향을 주는 저장소 상태. 같으면 이전에 조회한 PR 정보를 계속 보여 줘도 된다. */
const prBasis = (s: Snapshot, wp: string) => {
  const p = s.packages.find((x) => x.id === wp);
  return JSON.stringify([s.root, s.branch, s.head, s.clean, s.errors, s.remote, s.gitOp, { ...p, id: wp, pr: [p?.pr?.state ?? 'none', p?.pr?.number] }]);
};
/** 마지막으로 본 뒤 더 바뀐 파일 */
type Marks = { files: Record<string, 'new' | 'changed'>; removed: number };

const key = (wp: string, scope: string) => `${wp}/${scope}`;

/** 글자 크기 설정을 문서 전체에 적용한다 (rem·변수로 비례). */
export function applyFonts(st: Pick<LocalSettings, 'uiFontSize' | 'codeFontSize'>) {
  const s = document.documentElement.style;
  s.setProperty('--ui-size', `${st.uiFontSize}px`);
  s.setProperty('--code-size', `${st.codeFontSize}px`);
}

/** CT 상태 배지. 실행 결과가 실패면 검토 필요 대신 실패로 보여 준다. 색만이 아니라 기호·문구를 함께 쓴다. */
function stateBadge(t: TaskView): { cls: string; text: string } {
  if (t.state === 'review' && t.session?.resume) return { cls: 'warn', text: '⏸ 한도 초기화 대기' };
  if (t.state === 'review' && (t.session?.lastOutcome === 'error' || t.session?.lastOutcome === 'timeout')) {
    return { cls: 'fail', text: `✕ ${OUTCOME_LABEL[t.session.lastOutcome]} · 검토 필요` };
  }
  return { cls: t.state, text: `${STATE_ICON[t.state]} ${STATE_LABEL[t.state]}` };
}

/** 커밋 완료와 Push 완료를 구분한다. 원격이 없으면 Push 정보를 붙이지 않는다. */
function pushNote(t: TaskView): string {
  if (t.state === 'done' && t.inBase) return '이미 base에 포함됨';
  if (t.state !== 'done' || t.pushed === undefined) return '';
  return t.pushed ? 'Push 완료' : 'Push 전';
}

export function StateBadge({ t }: { t: TaskView }) {
  const b = stateBadge(t);
  const p = pushNote(t);
  return (
    <span className={`badge ${b.cls}`} data-testid={`badge-${t.id}`} title={t.state === 'unverified' ? LOST_TEXT : undefined}>
      {b.text}
      {p && <span style={{ fontWeight: 400 }}> · {p}</span>}
    </span>
  );
}

/** ISO 시각을 짧게 (예: 10. 21. 오후 03:30) */
const fmtTime = (iso?: string) =>
  iso ? new Date(iso).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

/** WP의 PR 상태 문구. "CT 커밋 완료"와 구분해 Merge 대기·WP 완료를 따로 쓴다. 색만이 아니라 기호·문구를 함께 쓴다. */
function wpPrLabel(pr: WpPrView): { cls: string; text: string } {
  switch (pr.state) {
    case 'merged':
      return { cls: 'done', text: `✓ WP 완료 · PR #${pr.number} Merged${pr.mergedAt ? ` ${fmtTime(pr.mergedAt)}` : ''}` };
    case 'open':
      return { cls: 'next', text: `⧗ Merge 대기 · PR #${pr.number}` };
    case 'draft':
      return { cls: 'plain', text: `✎ Draft · Merge 대기 · PR #${pr.number}` };
    case 'closed':
      return { cls: 'warn', text: `⊘ 병합 없이 닫힘 · PR #${pr.number}` };
    case 'ambiguous':
      return { cls: 'warn', text: '? PR 연결 확인 필요' };
    default:
      return { cls: 'plain', text: 'PR 없음' };
  }
}

/** 좁은 행(PR 준비 행·완료 WP 요약 행)용 짧은 문구 */
function wpPrShort(pr: WpPrView): { cls: string; text: string } {
  const full = wpPrLabel(pr);
  const short: Record<WpPrView['state'], string> = {
    merged: `✓ Merged #${pr.number}`,
    open: `⧗ Merge 대기 #${pr.number}`,
    draft: `✎ Draft #${pr.number}`,
    closed: `⊘ 닫힘 #${pr.number}`,
    ambiguous: '? 연결 확인',
    none: 'PR 없음',
  };
  return { cls: full.cls, text: short[pr.state] };
}

/** WP PR 상태 배지. 이번 조회가 실패하면 이전 확인 상태 옆에 "확인 불가"를 붙인다 (완료로 추정하지 않음). */
function WpPrBadge({ pr, testId, compact }: { pr: WpPrView; testId?: string; compact?: boolean }) {
  const neverChecked = pr.state === 'none' && !!pr.error;
  const b = neverChecked ? { cls: 'warn', text: '⚠ PR 확인 불가' } : compact ? wpPrShort(pr) : wpPrLabel(pr);
  const title = [
    pr.url,
    pr.title,
    pr.note,
    pr.checkedAt ? `마지막 확인: ${fmtTime(pr.checkedAt)}` : '아직 확인에 성공한 적 없음',
    pr.error ? `이번 확인 실패 (${fmtTime(pr.errorAt)}): ${pr.error}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <span className={`badge ${b.cls}`} title={title} data-testid={testId}>
      {b.text}
      {pr.error && !neverChecked && <span style={{ fontWeight: 400 }}> · ⚠ 확인 불가</span>}
    </span>
  );
}

/** 현재 브랜치에 계획 파일이 없는 완료 WP: 마지막으로 확인한 요약과 PR 링크만 보여 준다 (CT 내용은 만들지 않는다). */
function CompletedSummary({ c, branch }: { c: CompletedWp; branch: string }) {
  return (
    <div data-testid="completed-summary">
      <div className="title-row">
        <h1>
          <span className="ct-id">{c.id}</span>
          {c.title}
        </h1>
        <WpPrBadge pr={c.pr} />
      </div>
      <div className="section">
        <div className="body">
          <dl className="kv">
            <dt>PR</dt>
            <dd>
              {c.pr.url ? (
                <a href="#" onClick={(e) => (e.preventDefault(), window.wf.openExternal(c.pr.url!))} data-testid="completed-pr-link">
                  #{c.pr.number} {c.pr.title}
                </a>
              ) : (
                `#${c.pr.number}`
              )}
            </dd>
            <dt>Merge 시각</dt>
            <dd>{fmtTime(c.pr.mergedAt) || '알 수 없음'}</dd>
            <dt>작업 브랜치</dt>
            <dd className="mono">{c.branch} → {c.base}</dd>
            <dt>마지막 확인</dt>
            <dd>{fmtTime(c.pr.checkedAt)}</dd>
          </dl>
          <p className="muted" data-testid="completed-noplan">
            현재 브랜치({branch})에는 이 WP 계획 파일이 없어 CT 내용을 표시하지 않아요. 위 내용은 마지막으로 확인한 요약이에요.
          </p>
        </div>
      </div>
    </div>
  );
}

const PR_STATE_LABEL = (pr: NonNullable<PrView['existing']>) =>
  pr.state === 'OPEN' ? (pr.isDraft ? 'Draft' : '열림') : pr.state === 'MERGED' ? 'Merged' : '닫힘';

/** 접을 수 있는 상세 영역. 접혀 있어도 summary(파일 수·실패 수 등)는 머리글에 계속 보인다. */
function Section(p: {
  id: SectionId;
  title: string;
  collapsed: Set<SectionId>;
  onToggle: (id: SectionId) => void;
  summary?: React.ReactNode;
  actions?: React.ReactNode;
  testId?: string;
  children: React.ReactNode;
}) {
  const closed = p.collapsed.has(p.id);
  return (
    <div className={`section ${closed ? 'collapsed' : ''}`} data-testid={p.testId} data-section={p.id}>
      <div className="head">
        <button className="fold" onClick={() => p.onToggle(p.id)} aria-expanded={!closed} data-testid={`fold-${p.id}`} title={closed ? '펼치기' : '접기'}>
          {closed ? '▸' : '▾'}
        </button>
        <span className="sec-title" onClick={() => p.onToggle(p.id)} style={{ cursor: 'pointer' }}>{p.title}</span>
        {p.summary}
        <span className="spacer" />
        {p.actions}
      </div>
      {!closed && p.children}
    </div>
  );
}

/** 경과 시간 mm:ss (1시간 이상이면 h:mm:ss) */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtAgo(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}초 전`;
  if (s < 3600) return `${Math.floor(s / 60)}분 ${s % 60}초 전`;
  return `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분 전`;
}

/** 출력이 안 와도 멈춤·실패로 단정하지 않는다. 오래 조용하면 사실만 알린다. */
const QUIET_HINT_MS = 120_000;

/**
 * 상단에 고정해 실제 실행 상태를 보여 준다. 화면 선택과는 별개로, 메인 프로세스가 알려 준 작업만 표시한다.
 * 진행률은 근거가 없어 표시하지 않는다.
 */
export function ActivityBar(p: { list: Activity[]; now: number; onShow?: (a: Activity) => void; onCancel?: (a: Activity) => void; cancelBusy?: boolean }) {
  if (!p.list.length) {
    return (
      <div className="activity idle" data-testid="activity" data-state="idle">
        <span className="badge plain">○ 대기</span>
        <span className="faint">앱에서 실행 중인 작업이 없어요.</span>
      </div>
    );
  }
  return (
    <div className="activity" data-testid="activity" data-state="busy">
      {p.list.map((a) => {
        const quiet = a.lastOutputAt ?? a.startedAt;
        return (
          <div className="activity-item" key={a.id} data-testid={`activity-${a.kind}`}>
            <span className="badge running">◐ {a.label}</span>
            {a.wp && (
              <span className="act-target">
                {a.wp}
                {a.target && ` / ${a.target === PACKAGE_SCOPE ? 'PR 준비' : a.target}`}
              </span>
            )}
            {a.detail && <span className="mono faint">{a.detail}</span>}
            <span data-testid="activity-elapsed">경과 {fmtElapsed(p.now - a.startedAt)}</span>
            {(a.kind === 'claude' || a.kind === 'verify' || a.kind === 'review' || a.kind === 'pie') && (
              <span className="muted" data-testid="activity-output">
                {a.lastOutputAt ? `마지막 출력 ${fmtAgo(p.now - a.lastOutputAt)}` : '아직 출력 없음'}
              </span>
            )}
            {(a.kind === 'claude' || a.kind === 'verify' || a.kind === 'review') && p.now - quiet > QUIET_HINT_MS && (
              <span className="faint">출력이 없어도 작업 중일 수 있어요</span>
            )}
            <span className="spacer" />
            {p.onShow && a.wp && a.target && (
              <button className="small" onClick={() => p.onShow!(a)} data-testid={`activity-show-${a.kind}`}>보기</button>
            )}
            {p.onCancel && a.cancellable && (
              <button className="small danger" onClick={() => p.onCancel!(a)} disabled={p.cancelBusy} data-testid={`activity-cancel-${a.kind}`}>
                {a.kind === 'claude' ? '중단' : a.kind === 'review' ? '검토 취소' : a.kind === 'pie' ? 'PIE 취소' : '검증 중단'}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Stepper(p: { label: string; value: number; min: number; max: number; def: number; onChange: (v: number) => void; testId: string }) {
  return (
    <span className="stepper" data-testid={p.testId}>
      <span>{p.label}</span>
      <button onClick={() => p.onChange(p.value - 1)} disabled={p.value <= p.min} aria-label={`${p.label} 작게`}>−</button>
      <span className="val">{p.value}px</span>
      <button onClick={() => p.onChange(p.value + 1)} disabled={p.value >= p.max} aria-label={`${p.label} 크게`}>＋</button>
      <button className="small" style={{ marginLeft: 0 }} onClick={() => p.onChange(p.def)} disabled={p.value === p.def}>기본</button>
    </span>
  );
}

async function call<T>(p: Promise<IpcResult<T>>, onError: (m: string) => void): Promise<T | undefined> {
  const r = await p;
  if (!r.ok) {
    onError(r.error);
    return undefined;
  }
  return r.data;
}

function pickDefault(snap: Snapshot): Sel | null {
  const live = snap.packages.filter((p) => !p.merged);
  const pkg = live.find((p) => p.isCurrentBranch) ?? live[0] ?? snap.packages.find((p) => p.isCurrentBranch) ?? snap.packages[0];
  if (!pkg) return null;
  if (pkg.allDone && pkg.isCurrentBranch) return { wp: pkg.id, ct: PACKAGE_SCOPE };
  const t = pkg.tasks.find((x) => x.state !== 'done') ?? pkg.tasks[pkg.tasks.length - 1];
  return t ? { wp: pkg.id, ct: t.id } : null;
}

export function App() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sel, setSel] = useState<Sel | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [logs, setLogs] = useState<Record<string, RunEvent[]>>({});
  const [live, setLive] = useState<Record<string, Live>>({});
  const [manual, setManual] = useState<Record<string, string[]>>({});
  // 아래 값들은 저장소·CT별(viewKey)로 두어 다른 CT의 내용이 섞이지 않게 한다.
  const [changesState, setChangesState] = useState<{ key: string; view: ChangesView; at: number } | null>(null);
  const [changesLoading, setChangesLoading] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [approvals, setApprovals] = useState<Record<string, Approval>>({});
  // 한도 초기화 후 자동 재개 선택. 저장하지 않고, 한 번 실행하면 다시 꺼진다.
  const [autoResume, setAutoResume] = useState<Record<string, boolean>>({});
  const [codexReview, setCodexReview] = useState<Record<string, boolean>>({});
  const [marks, setMarks] = useState<Record<string, Marks>>({});
  const [chat, setChat] = useState<{ key: string; sessions: ConversationSession[] } | null>(null);
  const [chatTick, setChatTick] = useState(0);
  const [pr, setPr] = useState<PrView | null>(null);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  // 사용자가 고치기 전까지는 최신 상태(검증 결과 등)로 다시 만든 제목·본문을 쓴다.
  const [prEdited, setPrEdited] = useState({ title: false, body: false });
  const [prDraft, setPrDraft] = useState(false);
  const [prUrl, setPrUrl] = useState<string | null>(null);
  const [fileSel, setFileSel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [lastCommit, setLastCommit] = useState<{ ct: string; hash: string } | null>(null);
  const [doctor, setDoctor] = useState<DoctorCheck[] | null>(null);
  const [doctorOpen, setDoctorOpen] = useState(false);
  const [doctorBusy, setDoctorBusy] = useState(false);
  const [theme, setTheme] = useState<ThemeChoice>('system');
  const [rebase, setRebase] = useState<RebaseState | null>(null);
  const [stackStart, setStackStart] = useState<{ wp: string; plan?: StackStartPlan; loading: boolean } | null>(null);
  const [rewrite, setRewrite] = useState<{ wp: string; plan: PushPlan } | null>(null);
  const [restoreNotices, setRestoreNotices] = useState<string[]>([]);
  // 하단 "완료한 WP" 묶음 펼침
  const [completedOpen, setCompletedOpen] = useState(false);
  const [prChecking, setPrChecking] = useState(false);
  // "에디터에서 할 일" 카드 펼침 (사용자가 직접 바꾼 것만; 없으면 확인할 시점이고 미확인이면 펼침)과 이동 대상
  const [guideOpen, setGuideOpen] = useState<Record<string, boolean>>({});
  const [guideFocus, setGuideFocus] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<SectionId>>(new Set());
  const [fonts, setFonts] = useState<{ ui: number; code: number }>({ ui: FONT_LIMITS.ui.def, code: FONT_LIMITS.code.def });
  const [viewOpen, setViewOpen] = useState(false);
  // WP별로 마지막으로 확인한 PR 상태 (트리에서 PR 생성 여부를 보여 주는 데만 쓴다)
  const [prSeen, setPrSeen] = useState<Record<string, PrView['existing']>>({});
  const [activities, setActivities] = useState<Activity[]>([]);
  // 브랜치 변경 패널: null이면 닫힘, view가 null이면 확인 중
  const [branchPanel, setBranchPanel] = useState<{ view: BranchSwitchView | null } | null>(null);
  const [designOpen, setDesignOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  // 선택 복원을 마친 저장소. 복원 전에는 선택을 저장하지 않는다.
  const restoredRoot = useRef<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const applySettings = (st: LocalSettings) => {
    setTheme(st.theme);
    setFonts({ ui: st.uiFontSize, code: st.codeFontSize });
    applyFonts(st);
    if (st.notices.length) setRestoreNotices((prev) => [...prev, ...st.notices]);
  };

  /** 저장해 둔 펼침 상태를 복원한다. 지금 계획에 없는 WP는 무시한다. 저장한 적이 없으면 현재 브랜치 WP만 펼친다. */
  const restoreView = (s: Snapshot, v: ViewState | undefined) => {
    const ids = new Set(s.packages.map((p) => p.id));
    setExpanded(new Set(v?.expanded ? v.expanded.filter((id) => ids.has(id)) : s.packages.filter((p) => p.isCurrentBranch).map((p) => p.id)));
    setCompletedOpen(!!v?.completedOpen);
    setCollapsed(new Set(v?.collapsed ?? []));
  };

  /** 저장해 둔 WP/CT 선택을 복원한다. 없어졌으면 해제하고 이유를 알린다. 작업 상태는 snapshot(Git)이 기준이다. */
  const restoreSelection = async (s: Snapshot): Promise<Sel | null> => {
    const st = await call(window.wf.settings(), setError);
    restoreView(s, st?.view);
    if (!st) return pickDefault(s);
    applySettings(st);
    const saved = st.selection;
    if (!saved?.wp) return pickDefault(s);
    const pkg = s.packages.find((p) => p.id === saved.wp);
    const ok = pkg && saved.ct && (saved.ct === PACKAGE_SCOPE || pkg.tasks.some((t) => t.id === saved.ct));
    if (ok) {
      setExpanded((prev) => new Set(prev).add(pkg.id));
      return { wp: saved.wp, ct: saved.ct! };
    }
    if (s.completed.some((c) => c.id === saved.wp)) return { wp: saved.wp, ct: PACKAGE_SCOPE };
    const what = saved.ct ? `${saved.wp}/${saved.ct === PACKAGE_SCOPE ? 'PR 준비' : saved.ct}` : saved.wp;
    setRestoreNotices((prev) => [...prev, `마지막으로 선택한 ${what}을(를) .workflow에서 찾을 수 없어 선택을 해제했어요.`]);
    await window.wf.saveSelection(null);
    return pickDefault(s);
  };

  const pickPath = async (kind: PathKind, clear: boolean) => {
    const st = await call(clear ? window.wf.clearPath(kind) : window.wf.pickPath(kind), setError);
    if (st) {
      applySettings(st);
      await runDoctor();
      if (snap) await refresh();
    }
  };

  const chooseTheme = async (t: ThemeChoice) => {
    setTheme(t);
    const st = await call(window.wf.setTheme(t), setError);
    if (st) applySettings(st);
  };

  const runDoctor = useCallback(async () => {
    setDoctorBusy(true);
    const r = await call(window.wf.doctor(), setError);
    setDoctorBusy(false);
    if (r) {
      setDoctor(r);
      if (r.some((c) => c.status === 'fail')) setDoctorOpen(true);
    }
  }, []);

  // 앱을 켤 때(저장소 선택 전 포함)와 저장소가 바뀔 때 환경 점검을 실행한다.
  useEffect(() => {
    runDoctor();
  }, [snap?.root, runDoctor]);

  const fix = async (action: FixAction): Promise<FixResult | undefined> => {
    const r = await call(window.wf.fix(action), setError);
    // 설치·설정 결과를 반영하려면 다시 점검하고, 저장소 상태(Claude 경로 등)도 새로 읽는다.
    if (r?.ok && action.kind !== 'login') {
      await runDoctor();
      if (snap) await refresh();
    }
    return r;
  };

  const doctorPanel = doctorOpen && (
    <DoctorPanel
      checks={doctor}
      busy={doctorBusy}
      onRerun={async () => {
        await runDoctor();
        if (snap) await refresh();
      }}
      onClose={() => setDoctorOpen(false)}
      onFix={fix}
      onLink={(url) => window.wf.openExternal(url)}
      onPath={pickPath}
    />
  );

  // 시작 직후 자동 재개처럼 갱신이 겹치면 응답 순서가 바뀔 수 있다. 이미 반영한 것보다 먼저 요청한 상태는 버린다.
  const snapAsked = useRef(0);
  const snapApplied = useRef(0);
  const readSnapshot = useCallback(async () => {
    const seq = ++snapAsked.current;
    const r = await window.wf.snapshot();
    const stale = seq < snapApplied.current;
    if (r.ok && !stale) snapApplied.current = seq;
    return { r, stale };
  }, []);

  /**
   * 연결된 PR 상태를 GitHub에서 확인한다. 화면을 막지 않도록 기다리지 않고, 끝나면 목록만 다시 읽는다.
   * 서비스가 중복 호출을 하나로 합친다. 조회 실패는 WP별 기록에 남고 오류 배너로 띄우지 않는다.
   */
  const startPrCheck = useCallback(() => {
    setPrChecking(true);
    window.wf
      .checkPrs()
      .then(async () => {
        const { r, stale } = await readSnapshot();
        if (r.ok && r.data && !stale) setSnap(r.data);
      })
      .finally(() => setPrChecking(false));
  }, [readSnapshot]);

  const refresh = useCallback(async () => {
    const { r, stale } = await readSnapshot();
    const s = await call(Promise.resolve(r), setError);
    setLoaded(true);
    if (s === undefined || stale) return;
    setSnap(s);
    setActivities(s?.activities ?? []);
    if (!s) {
      // 저장소가 없어도 테마와 알림(손상 복구, 마지막 프로젝트 해제)은 반영한다.
      if (restoredRoot.current !== '') {
        restoredRoot.current = '';
        const st = await call(window.wf.settings(), setError);
        if (st) applySettings(st);
      }
      return;
    }
    if (restoredRoot.current !== s.root) {
      const restored = await restoreSelection(s);
      restoredRoot.current = s.root;
      setSel(restored);
      // 앱 시작 후 마지막 프로젝트를 복원하면 PR 상태를 확인한다.
      startPrCheck();
      return;
    }
    setSel((prev) => {
      if (prev && s.packages.some((p) => p.id === prev.wp && (prev.ct === PACKAGE_SCOPE || p.tasks.some((t) => t.id === prev.ct)))) return prev;
      // 계획이 없어도 완료 WP 요약은 계속 볼 수 있다.
      if (prev && s.completed.some((c) => c.id === prev.wp)) return { wp: prev.wp, ct: PACKAGE_SCOPE };
      return pickDefault(s);
    });
  }, [startPrCheck, readSnapshot]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(
    () =>
      window.wf.onRunEvent((msg) => {
        const k = key(msg.wp, msg.ct);
        setLogs((prev) => ({ ...prev, [k]: [...(prev[k] ?? []), msg.event] }));
        if (msg.event.type === 'started') {
          // 실행 전 목록은 더 이상 맞지 않는다. 새 세션이면 이전 세션에서 한 확인과 비교 기준도 버린다.
          const vk = `${snapRef.current?.root}|${k}`;
          const drop = <T,>(prev: Record<string, T>) => {
            const { [vk]: _, ...rest } = prev;
            return rest;
          };
          setChangesState((c) => (c?.key === vk ? null : c));
          setMarks(drop);
          if (!msg.event.resume) {
            setApprovals(drop);
            delete seen.current[vk];
          }
        }
        if (msg.event.type === 'started' || msg.event.type === 'done') setChatTick((n) => n + 1);
        if (msg.event.type === 'done') refresh();
      }),
    [refresh],
  );

  useEffect(
    () =>
      window.wf.onVerifyEvent((msg) => {
        const k = key(msg.wp, msg.scope);
        const e: VerifyEvent = msg.event;
        setLive((prev) => {
          const cur = prev[k];
          if (e.type === 'started') return { ...prev, [k]: { names: e.names, current: -1, outputs: e.names.map(() => ''), results: [] } };
          if (!cur) return prev;
          const next = { ...cur, outputs: [...cur.outputs], results: [...cur.results] };
          if (e.type === 'check-start') next.current = e.index;
          if (e.type === 'output') next.outputs[e.index] = (next.outputs[e.index] + e.text).slice(-LIVE_CHARS);
          if (e.type === 'check-done') next.results[e.index] = e.result;
          if (e.type === 'done') next.outcome = e.outcome;
          return { ...prev, [k]: next };
        });
        // 통합 검증 결과는 snapshot에 없으므로, 이전 검증으로 만든 PR 정보는 여기서 버린다.
        if (e.type === 'done' && msg.scope === PACKAGE_SCOPE) setPr(null);
        if (e.type === 'started' || e.type === 'done') refresh();
      }),
    [refresh],
  );

  // 자동 재개 예약이 생기거나 끝나면 (이 창에서 누른 것이 없어도) 상태를 다시 읽는다.
  useEffect(() => window.wf.onResumeChange(() => void refresh()), [refresh]);
  useEffect(() => window.wf.onPieChange(() => void refresh()), [refresh]);

  // 다른 창에서 바꾼 테마·글자 설정을 반영한다.
  useEffect(
    () =>
      window.wf.onSettings((st) => {
        setTheme(st.theme);
        setFonts({ ui: st.uiFontSize, code: st.codeFontSize });
        applyFonts(st);
      }),
    [],
  );

  // 화면을 새로 그린 뒤에도 이번 실행의 로그를 보이도록 메인 프로세스의 로그로 채운다 (실시간 이벤트가 먼저 왔으면 그대로 둔다).
  useEffect(() => {
    if (!sel || sel.ct === PACKAGE_SCOPE) return;
    const k = key(sel.wp, sel.ct);
    window.wf.runLog(sel.wp, sel.ct).then((r) => {
      if (r.ok && r.data.length) setLogs((prev) => (prev[k] ? prev : { ...prev, [k]: r.data.map((m) => m.event) }));
    });
  }, [sel?.wp, sel?.ct, snap?.root]);

  // 실행 상태는 메인 프로세스가 알려 주는 값만 쓴다. 경과 시간 표시를 위해 실행 중일 때만 1초마다 다시 그린다.
  useEffect(() => window.wf.onActivity(setActivities), []);
  useEffect(() => {
    if (!activities.length) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [activities.length]);

  const pkg: PackageView | undefined = useMemo(() => snap?.packages.find((p) => p.id === sel?.wp), [snap, sel]);
  const isPrSel = sel?.ct === PACKAGE_SCOPE;
  const task: TaskView | undefined = useMemo(() => (isPrSel ? undefined : pkg?.tasks.find((t) => t.id === sel?.ct)), [pkg, sel, isPrSel]);
  const selKey = sel ? key(sel.wp, sel.ct) : '';
  const viewKey = snap && sel ? `${snap.root}|${selKey}` : '';
  const changes = task?.state === 'review' && changesState?.key === viewKey ? changesState.view : null;
  const draft: Draft = drafts[viewKey] ?? {};
  const editDraft = (patch: Draft) => setDrafts((prev) => ({ ...prev, [viewKey]: { ...prev[viewKey], ...patch } }));
  const subject = draft.subject ?? changes?.commitSubject ?? '';
  // 내용이 실제로 바뀌면 이전 확인은 저절로 무효가 되고, 포커스 복귀나 새로고침만으로는 풀리지 않는다.
  const savedApproval = approvals[viewKey];
  const approval = changes?.fingerprint && savedApproval?.fp === changes.fingerprint ? savedApproval : NO_APPROVAL;
  const approvalReset = !!changes && !!savedApproval && approval === NO_APPROVAL && (savedApproval.oos || savedApproval.prot || savedApproval.binary || savedApproval.manual.length > 0);
  const approve = (patch: Partial<Approval>) => changes && setApprovals((prev) => ({ ...prev, [viewKey]: { ...approval, ...patch, fp: changes.fingerprint } }));
  const mark = marks[viewKey];
  const markCount = mark ? Object.keys(mark.files).length : 0;
  const taskLog = sel ? logs[selKey] ?? [] : [];
  const lastDone = [...taskLog].reverse().find((e): e is DoneEvent => e.type === 'done');
  const verifyingHere = !!snap?.verifying && !!sel && snap.verifying.wp === sel.wp && snap.verifying.scope === sel.ct;
  const manualChecked = isPrSel ? (manual[viewKey] ?? []) : approval.manual;

  // 비동기 작업이 끝났을 때의 최신 화면 상태를 보기 위한 참조
  const snapRef = useRef(snap);
  snapRef.current = snap;
  const reviewSel = useRef<Sel | null>(null);
  reviewSel.current = task?.state === 'review' ? sel : null;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  /** 마지막으로 화면에 보여 준 변경 (추가로 바뀐 파일을 표시할 때의 비교 기준) */
  const seen = useRef<Record<string, { fingerprint: string; versions: Record<string, string> }>>({});
  const loadSeq = useRef(0);

  /**
   * 변경 목록만 다시 읽는다. 읽는 동안 이전 내용을 그대로 보여 주고, 늦게 온 이전 요청의 결과는 버린다.
   * 전체 상태(snapshot)는 브랜치·HEAD·미커밋 여부가 달라졌을 때만 다시 읽는다.
   */
  const loadChanges = useCallback(
    async (t: Sel, root: string): Promise<ChangesView | undefined> => {
      const seq = ++loadSeq.current;
      setChangesLoading(true);
      const c = await call(window.wf.changes(t.wp, t.ct), setError);
      if (seq !== loadSeq.current) return c;
      setChangesLoading(false);
      if (!c || c.root !== root) return c;
      const vk = `${root}|${key(t.wp, t.ct)}`;
      const versions = Object.fromEntries(c.files.map((f) => [f.path, f.version]));
      const prev = seen.current[vk];
      if (prev && c.fingerprint && prev.fingerprint !== c.fingerprint) {
        const removed = Object.keys(prev.versions).filter((p) => !(p in versions)).length;
        setMarks((all) => {
          const files: Marks['files'] = {};
          for (const p of Object.keys(versions)) {
            const now = !(p in prev.versions) ? 'new' : prev.versions[p] !== versions[p] ? 'changed' : undefined;
            const m = all[vk]?.files[p] ?? now;
            if (m) files[p] = m;
          }
          return { ...all, [vk]: { files, removed: (all[vk]?.removed ?? 0) + removed } };
        });
      }
      if (c.fingerprint) seen.current[vk] = { fingerprint: c.fingerprint, versions };
      setChangesState({ key: vk, view: c, at: Date.now() });
      setFileSel((f) => (c.files.find((x) => x.path === f) ?? c.files.find((x) => f && x.origPath === f) ?? c.files[0])?.path ?? null);
      const s = snapRef.current;
      if (s && s.root === root && (s.branch !== c.branch || s.head !== c.head || s.clean === c.dirty)) refresh();
      return c;
    },
    [refresh],
  );

  // 다른 프로그램에서 작업하고 돌아오면 검토 중인 CT의 변경 목록을 다시 읽는다 (Claude·GitHub는 부르지 않는다).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onFocus = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const s = snapRef.current;
        if (s && reviewSel.current && !busyRef.current) loadChanges(reviewSel.current, s.root);
      }, FOCUS_SYNC_MS);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [loadChanges]);

  // 작업 대화는 세션 로그에서 읽는다. 실행이 시작·끝날 때와 CT를 바꿀 때만 다시 읽는다.
  const chatSeq = useRef(0);
  useEffect(() => {
    const seq = ++chatSeq.current;
    if (!sel || !task) return;
    call(window.wf.conversation(sel.wp, sel.ct), setError).then((sessions) => {
      if (sessions && seq === chatSeq.current) setChat({ key: viewKey, sessions });
    });
  }, [viewKey, task?.state, task?.session?.sessionId, chatTick]);
  const chatSessions = chat?.key === viewKey ? chat.sessions : undefined;

  /** 지금 보여 주는 PR 정보를 조회했을 때의 저장소 상태 (prBasis) */
  const prShownFor = useRef('');

  // 검토 상태면 변경 목록을, PR 화면이면 PR 상태를 불러온다.
  useEffect(() => {
    // PR 확인처럼 PR 준비 조건이 그대로인 갱신이면 새 정보가 올 때까지 기존 정보를 유지한다 (버튼이 잠깐 꺼지지 않게).
    // 조건이 바뀌었으면 이전의 "준비됨"이 남지 않게 비운다. 생성 직전에는 서비스가 다시 검사한다.
    const basis = snap && sel?.ct === PACKAGE_SCOPE ? prBasis(snap, sel.wp) : '';
    if (!basis || prShownFor.current !== basis) setPr(null);
    prShownFor.current = basis;
    // 다른 대상으로 바뀌었으면 진행 중이던 변경 조회 결과는 쓰지 않는다.
    loadSeq.current++;
    setChangesLoading(false);
    if (!sel || !snap) return;
    let alive = true;
    // 계획이 없는 완료 WP(요약만 있음)는 PR 화면을 불러오지 않는다.
    if (sel.ct === PACKAGE_SCOPE && !snap.packages.some((x) => x.id === sel.wp)) return;
    if (sel.ct === PACKAGE_SCOPE) {
      call(window.wf.prView(sel.wp), setError).then((v) => {
        if (!alive) return;
        if (!v) return setPr(null);
        setPr(v);
        setPrSeen((prev) => ({ ...prev, [sel.wp]: v.existing }));
        if (!prEdited.title) setPrTitle(v.title);
        if (!prEdited.body) setPrBody(v.body);
      });
    } else if (task?.state === 'review') {
      loadChanges(sel, snap.root);
    }
    return () => {
      alive = false;
    };
  }, [sel, task?.state, snap]);

  useEffect(() => {
    setPrTitle('');
    setPrBody('');
    setPrEdited({ title: false, body: false });
    setPrUrl(null);
  }, [selKey]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [taskLog.length]);

  // 자동 점검(스모크 테스트)에서 화면 단계를 읽을 수 있게 남긴다.
  useEffect(() => {
    const d = document.body.dataset;
    d.phase = isPrSel ? 'pr' : task ? task.state : 'none';
    d.changes = changes && !changesLoading ? String(changes.files.length) : '';
    d.busy = busy ? '1' : '';
    d.verifying = snap?.verifying ? '1' : '';
    d.ahead = String(snap?.remote?.ahead ?? '');
    d.branch = snap?.branch ?? '';
  }, [task, changes, changesLoading, busy, snap, isPrSel]);

  /** [대신 맡기기]를 누른 PIE 항목 */
  const [pieItem, setPieItem] = useState<{ wp: string; step: string; index: number } | null>(null);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const openRepo = () =>
    act(async () => {
      const s = await call(window.wf.openRepo(), setError);
      if (s) {
        setSnap(s);
        setLogs({});
        setLive({});
        setNotice(null);
        setPrSeen({});
        restoredRoot.current = null;
        const restored = await restoreSelection(s);
        restoredRoot.current = s.root;
        setSel(restored);
        startPrCheck();
      }
    });

  // 선택한 항목이 보이도록 그 WP를 펼친다.
  useEffect(() => {
    if (sel) setExpanded((prev) => (prev.has(sel.wp) ? prev : new Set(prev).add(sel.wp)));
  }, [sel?.wp]);

  // 선택이 바뀌면 저장소별로 저장한다 (복원이 끝난 뒤에만).
  useEffect(() => {
    if (!snap || restoredRoot.current !== snap.root) return;
    window.wf.saveSelection(sel);
  }, [sel, snap?.root]);

  // 펼침 상태도 저장소별로 저장한다 (복원이 끝난 뒤에만).
  useEffect(() => {
    if (!snap || restoredRoot.current !== snap.root) return;
    window.wf.saveView({ expanded: [...expanded], completedOpen, collapsed: [...collapsed] });
  }, [expanded, completedOpen, collapsed, snap?.root]);

  // 선택한 WP가 완료 영역으로 옮겨 가면 그 영역을 펼친다.
  useEffect(() => {
    if (!sel || !snap) return;
    if (snap.completed.some((c) => c.id === sel.wp)) setCompletedOpen(true);
  }, [sel, snap]);

  /** 확인하지 않은 "에디터에서 할 일" (Merge된 WP 제외, 현재 선택과 무관) */
  const guidePending = useMemo(
    () =>
      (snap?.packages ?? []).flatMap((p) =>
        p.merged ? [] : (p.guide ?? []).filter((st) => st.due && !st.complete).map((st) => ({ wp: p.id, step: st })),
      ),
    [snap],
  );

  /** [에디터에서 할 일 보기]: 그 안내 카드가 있는 화면으로 이동해 카드를 펼친다. */
  const showGuide = (wp: string, st: GuideStepView) => {
    setExpanded((prev) => new Set(prev).add(wp));
    setSel({ wp, ct: st.after ?? st.beforeCommit ?? PACKAGE_SCOPE });
    setGuideOpen((prev) => ({ ...prev, [`${wp}/${st.id}`]: true }));
    setGuideFocus(`${wp}/${st.id}`);
  };

  useEffect(() => {
    if (!guideFocus) return;
    const [wp, id] = guideFocus.split('/');
    const t = setTimeout(() => {
      document.querySelector(`[data-testid="guide-${wp}-${id}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      setGuideFocus(null);
    }, 200);
    return () => clearTimeout(t);
  }, [guideFocus, sel]);

  /**
   * 체크 저장 후 서비스가 다시 계산한 카드 상태. 이 상태를 받은 snapshot과 함께 두어, 새 snapshot을 읽으면 자동으로 버려진다.
   * 카드 완료 여부가 그대로인 중간 체크에만 쓴다 (완료 여부가 바뀌면 전체 상태를 다시 읽는다).
   */
  const [guideLive, setGuideLive] = useState<{ snap: Snapshot | null; steps: Record<string, GuideStepView> }>({ snap: null, steps: {} });
  // 저장을 기다리는 동안 다른 경로(PR 확인 등)로 snapshot이 바뀔 수 있어, 결과는 그때의 최신 snapshot에 묶는다.
  const liveSteps = (wp: string, steps: GuideStepView[]) =>
    guideLive.snap === snap ? steps.map((st) => guideLive.steps[`${wp}/${st.id}`] ?? st) : steps;

  const checkGuide = (wp: string, step: string, index: number, checked: boolean) =>
    act(async () => {
      // 저장에 실패하면 화면 상태는 그대로 두고 오류만 보여 준다.
      const r = await call(window.wf.checkGuide(wp, step, index, checked), setError);
      if (!r) return;
      if (!r.completeChanged) {
        // 카드가 계속 미완료(또는 완료)인 중간 체크: 그 카드의 체크와 남은 항목 수만 서비스 결과로 바꾼다.
        const base = snapRef.current;
        setGuideLive((prev) => ({ snap: base, steps: { ...(prev.snap === base ? prev.steps : {}), [`${wp}/${step}`]: r.step } }));
        return;
      }
      // 완료되거나 완료가 풀림: Commit·Push·PR 차단이 달라지므로 전체 상태를 한 번 다시 읽는다.
      await refresh();
      const st = r.step;
      // before_commit 안내를 마치면 에디터에서 저장한 에셋이 보이도록 Git 변경 목록을 바로 다시 읽는다.
      const cur = reviewSel.current;
      if (st.complete && st.beforeCommit && cur?.wp === wp && cur.ct === st.beforeCommit && snapRef.current) {
        const c = await loadChanges(cur, snapRef.current.root);
        if (c) {
          const assets = c.files.filter((f) => isUnrealAsset(f.path)).length;
          setNotice(`${step} 확인 완료. Git 변경 목록을 새로고침했어요 (.uasset/.umap ${assets}개 감지). 변경을 검토하고 Commit하세요.`);
        }
      }
    });

  /** [변경 검토하고 Commit]: 기존 Commit 영역으로 이동한다 (Commit은 사람이 직접 승인). */
  const goCommit = () => {
    setCollapsed((prev) => {
      if (!prev.has('diff')) return prev;
      const next = new Set(prev);
      next.delete('diff');
      return next;
    });
    setTimeout(() => {
      document.querySelector('[data-testid="commit-area"]')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      (document.querySelector('[data-testid="subject"]') as HTMLInputElement | null)?.focus({ preventScroll: true });
    }, 100);
  };

  const copyText = async (text: string) => {
    if ((await call(window.wf.copyText(text), setError)) !== undefined) setNotice(`복사했어요: ${text}`);
  };

  /** 이 화면(CT 상세 또는 PR 준비)에 보여 줄 에디터 안내: 이 시점의 안내 + 이 단계를 막고 있는 안내 (파일 순서) */
  const guideFor = (p: PackageView, ct: string): GuideStepView[] => {
    const steps = p.guide ?? [];
    if (ct === PACKAGE_SCOPE) return steps.filter((st) => st.beforePr || (st.due && !st.complete) || st.after === p.tasks[p.tasks.length - 1]?.id);
    const idx = p.tasks.findIndex((t) => t.id === ct);
    return steps.filter((st) => st.after === ct || st.beforeCommit === ct || (!!st.after && st.due && !st.complete && p.tasks.findIndex((t) => t.id === st.after) < idx));
  };

  /**
   * 왼쪽 트리의 WP 하나. 모든 CT를 원래 파일 순서대로 보여 준다 (커밋 완료 CT는 Commit 해시를 함께 표시).
   * completed(완료 WP 영역)면 시작·Stacked 버튼을 보여 주지 않는다.
   */
  const renderWp = (p: PackageView, completed: boolean) => {
    const isSel = (t: TaskView) => sel?.wp === p.id && sel.ct === t.id;
    const prSeenState = prSeen[p.id];
    const showPr = p.pr && (p.pr.state !== 'none' || p.pr.error);
    const ctRow = (t: TaskView, done: boolean) => (
      <div
        key={t.id}
        className={`ct-row ${done ? 'done-row' : ''} ${isSel(t) ? 'sel' : ''}`}
        onClick={() => setSel({ wp: p.id, ct: t.id })}
        data-testid={`ct-${t.id}`}
        aria-current={isSel(t) ? 'true' : undefined}
        title={`${t.id} ${t.title}${t.hash ? `\nCommit ${t.hash.slice(0, 7)} ${t.subject ?? ''}` : ''}`}
      >
        <span className="label">
          <span className="ct-id">{t.id}</span>
          {t.title}
        </span>
        {done ? (
          <span className="done-meta">
            {t.hash && <span className="mono faint">{t.hash.slice(0, 7)}</span>}
            <StateBadge t={t} />
          </span>
        ) : (
          <StateBadge t={t} />
        )}
      </div>
    );
    return (
      <div className={`wp ${completed ? 'wp-completed' : ''}`} key={p.id} data-testid={`wp-${p.id}`}>
        <div className="wp-row" onClick={() => toggle(p.id)} aria-expanded={expanded.has(p.id)}>
          <span className="icon">{expanded.has(p.id) ? '▾' : '▸'}</span>
          <span className="wp-text">
            <span className="wp-title" title={p.title}>{p.title}</span>
            <span className="row" style={{ gap: '0.2rem 0.6rem' }}>
              <span className="wp-id">{p.id}</span>
              <span className="count" data-testid={`count-${p.id}`}>커밋 완료 {p.doneCount} / 전체 {p.tasks.length}</span>
              {p.isCurrentBranch && <span className="badge plain">⎇ 현재 브랜치</span>}
              {showPr && <WpPrBadge pr={p.pr!} testId={`wpstate-${p.id}`} />}
              {!p.merged && (p.guide ?? []).some((st) => st.due && !st.complete) && (
                <span className="badge warn" data-testid={`guidecount-${p.id}`} title="Unreal Editor에서 확인할 일이 남아 있어요">
                  🛠 에디터 할 일 {(p.guide ?? []).filter((st) => st.due && !st.complete).length}
                </span>
              )}
            </span>
          </span>
        </div>
        {expanded.has(p.id) && (
          <>
            <div className="branch-note">
              <span className="mono" title={p.branch}>{p.branch}</span>
              {!completed && !p.merged && !p.isCurrentBranch && (
                <button className="small" style={{ marginLeft: 0 }} onClick={() => startPackage(p.id)} disabled={!idle} data-testid={`start-${p.id}`}>
                  {p.branchExists ? '브랜치로 전환' : '작업 시작'}
                </button>
              )}
              {!completed && !p.merged && !p.branchExists && (
                <button
                  className="small"
                  style={{ marginLeft: 0 }}
                  onClick={() => openStackStart(p.id)}
                  disabled={!idle}
                  title="선행 PR이 병합되기 전에, 선행 브랜치를 임시 기반으로 이 WP를 시작해요"
                  data-testid={`stack-start-${p.id}`}
                >
                  Start Stacked
                </button>
              )}
              {p.stack && <StackBadge wp={p.id} s={p.stack} />}
            </div>
            {p.tasks.map((t) => ctRow(t, t.state === 'done'))}
            <div
              className={`ct-row pr-row ${sel?.wp === p.id && isPrSel ? 'sel' : ''}`}
              onClick={() => setSel({ wp: p.id, ct: PACKAGE_SCOPE })}
              data-testid={`pr-${p.id}`}
            >
              <span className="label">
                ⇪ PR 준비
                {p.pr?.checkedAt && <span className="faint" style={{ fontSize: '0.86em' }}> · 확인 {fmtTime(p.pr.checkedAt)}</span>}
              </span>
              {showPr ? (
                <WpPrBadge pr={p.pr!} compact />
              ) : prSeenState ? (
                <span className={`badge ${prSeenState.state === 'OPEN' ? 'next' : prSeenState.state === 'MERGED' ? 'done' : 'plain'}`}>
                  PR #{prSeenState.number} {PR_STATE_LABEL(prSeenState)}
                </span>
              ) : p.allDone ? (
                <span className="badge plain">PR 전</span>
              ) : (
                <span className="badge pending">{p.tasks.length - p.doneCount}개 남음</span>
              )}
            </div>
            {p.pr?.state === 'ambiguous' && p.pr.note && (
              <div className="hidden-done warn-text" data-testid={`pr-note-${p.id}`}>
                ? {p.pr.note}
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  const changeFonts = async (f: { ui?: number; code?: number }) => {
    const st = await call(window.wf.setFonts(f), setError);
    if (st) applySettings(st);
  };

  const toggleSection = (id: SectionId) =>
    setCollapsed((prev) => {
      const n = new Set(prev);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });

  const startPackage = (wp: string) =>
    act(async () => {
      const r = await call(window.wf.startPackage(wp), setError);
      if (r) {
        setNotice(r.message);
        setExpanded((prev) => new Set(prev).add(wp));
        const s = await call(window.wf.snapshot(), setError);
        if (s) {
          setSnap(s);
          setSel(pickDefault(s));
        }
      }
    });

  const commitPlan = (wp: string) =>
    act(async () => {
      const r = await call(window.wf.commitPlan(wp), setError);
      if (r) setNotice(`계획 변경을 Commit했어요 (${r.hash.slice(0, 7)}).`);
      await refresh();
    });

  /** 설계 초안을 새 브랜치에 등록하고, 이어서 할 계획 Commit과 첫 CT를 보여 준다. */
  const registerDesign = (id: string, expected: { rev: number; baseHash: string }) =>
    act(async () => {
      const r = await call(window.wf.designRegister(id, expected), setError);
      await refresh();
      if (!r) return;
      setNotice(r.message);
      setExpanded((x) => new Set(x).add(r.wp));
      setSel({ wp: r.wp, ct: 'CT-001' });
      setDesignOpen(false);
    });

  // 다른 WP·CT나 저장소를 고르면 설계 화면을 닫는다.
  useEffect(() => setDesignOpen(false), [sel?.wp, sel?.ct, snap?.root]);

  /** Push 전에 방식을 확인한다. Rebase로 이력이 바뀌었으면 별도 승인 화면을 띄운다. */
  const push = (wp: string) =>
    act(async () => {
      const plan = await call(window.wf.pushPlan(wp), setError);
      if (!plan) return;
      if (plan.mode === 'rewrite') {
        setRewrite({ wp, plan });
        return;
      }
      if (plan.mode === 'blocked') {
        setError(plan.reasons.join('\n'));
        return;
      }
      const r = await call(window.wf.push(wp), setError);
      if (r) {
        setNotice(plan.mode === 'nothing' ? r.output : 'Push했어요.');
        setLastCommit(null);
      }
      await refresh();
    });

  const pushRewrite = (confirmPersonal: boolean) =>
    rewrite &&
    act(async () => {
      const r = await call(window.wf.pushRewrite(rewrite.wp, rewrite.plan.remoteHash!, confirmPersonal), setError);
      setRewrite(null);
      await refresh();
      if (r) setNotice(`이력 덮어쓰기 Push를 했어요 (원격 ${rewrite.plan.remoteHash!.slice(0, 7)} → ${rewrite.plan.localHash.slice(0, 7)}).`);
    });

  const openRebase = (wp: string, mode: RebaseMode = 'base') =>
    act(async () => {
      setRebase({ wp, mode, loading: true });
      const plan = await call(window.wf.rebasePlan(wp, mode), setError);
      setRebase(plan ? { wp, mode, plan, loading: false } : null);
    });

  /** [Start Stacked]: 선행 브랜치를 고르면 Stack Anchor와 선행 PR Commit을 다시 확인한다. */
  const openStackStart = (wp: string, parent?: string) =>
    act(async () => {
      setStackStart((prev) => ({ wp, plan: prev?.wp === wp ? prev.plan : undefined, loading: true }));
      const plan = await call(window.wf.stackStartPlan(wp, parent), setError);
      setStackStart(plan ? { wp, plan, loading: false } : null);
    });

  const confirmStackStart = () =>
    stackStart?.plan?.parent &&
    stackStart.plan.anchor &&
    act(async () => {
      const { wp, parent, anchor } = stackStart.plan!;
      const r = await call(window.wf.startStacked(wp, parent!, anchor!), setError);
      setStackStart(null);
      if (r) {
        setNotice(r.message);
        setExpanded((prev) => new Set(prev).add(wp));
      }
      const s = await call(window.wf.snapshot(), setError);
      if (s) {
        setSnap(s);
        setSel(pickDefault(s));
      }
    });

  const startRebase = () =>
    rebase?.plan &&
    act(async () => {
      const pl = rebase.plan!;
      const r = await call(window.wf.rebaseStart(rebase.wp, { headHash: pl.headHash, baseHash: pl.baseHash, upstream: pl.upstream }, rebase.mode), setError);
      setRebase(null);
      // 화면 상태(충돌 패널, 원격 표시)를 먼저 갱신한 뒤 결과를 알린다.
      await refresh();
      if (r) setNotice(r.message);
    });

  const rebaseStep = (kind: 'continue' | 'abort') =>
    act(async () => {
      const r = await call(kind === 'continue' ? window.wf.rebaseContinue() : window.wf.rebaseAbort(), setError);
      await refresh();
      if (r) setNotice(r.message);
    });

  const openBranches = async () => {
    setBranchPanel({ view: null });
    const v = await call(window.wf.branches(), setError);
    setBranchPanel(v ? { view: v } : null);
  };

  /** 브랜치 전환 후 계획·상태를 다시 읽고, 선택이 사라졌으면 이유를 알린다. */
  const switchBranch = (name: string) =>
    act(async () => {
      const r = await call(window.wf.switchBranch(name), setError);
      if (!r) {
        await openBranches();
        return;
      }
      setBranchPanel(null);
      const before = sel;
      const s = await call(window.wf.snapshot(), setError);
      if (!s) return;
      setSnap(s);
      setActivities(s.activities);
      const pkgAfter = before && s.packages.find((p) => p.id === before.wp);
      const stillThere = pkgAfter && (before!.ct === PACKAGE_SCOPE || pkgAfter.tasks.some((t) => t.id === before!.ct));
      // 계획이 사라진 브랜치여도 완료 WP는 마지막 확인 요약으로 계속 보여 준다.
      const keepSummary = !!before && !stillThere && s.completed.some((c) => c.id === before.wp);
      const next = stillThere ? before : keepSummary ? { wp: before!.wp, ct: PACKAGE_SCOPE } : pickDefault(s);
      setSel(next);
      const cur = s.packages.find((p) => p.isCurrentBranch);
      if (cur) setExpanded((prev) => new Set(prev).add(cur.id));
      const notes = [r.message];
      if (!s.packages.length) notes.push('이 브랜치에는 .workflow 계획이 없어요.');
      else if (keepSummary) notes.push(`이 브랜치에는 ${before!.wp} 계획이 없어 마지막으로 확인한 완료 요약을 보여요.`);
      else if (before && !stillThere) notes.push(`선택했던 ${before.wp}/${before.ct === PACKAGE_SCOPE ? 'PR 준비' : before.ct}이(가) 이 브랜치의 계획에 없어 선택을 바꿨어요.`);
      if (!cur && s.packages.length) notes.push('이 브랜치는 어떤 WP의 작업 브랜치도 아니에요. 작업을 실행하려면 WP 브랜치로 전환하세요.');
      setNotice(notes.join(' '));
    });

  const fetchRemote = () =>
    act(async () => {
      if ((await call(window.wf.fetch(), setError)) !== undefined) setNotice('원격 상태를 받아왔어요.');
      await refresh();
    });

  const run = () =>
    sel &&
    act(async () => {
      setLastCommit(null);
      setNotice(null);
      setLogs((prev) => ({ ...prev, [selKey]: [] }));
      setLive((prev) => {
        const n = { ...prev };
        delete n[selKey];
        return n;
      });
      if ((await call(window.wf.start(sel.wp, sel.ct, { autoResume: !!autoResume[viewKey], codexReview: !!codexReview[viewKey] }), runError)) !== undefined) resetRunOptions();
      await refresh();
    });

  const resetRunOptions = () => {
    setAutoResume(({ [viewKey]: _, ...rest }) => rest);
    setCodexReview(({ [viewKey]: _, ...rest }) => rest);
  };
  const cancelResume = (id: string) =>
    sel &&
    act(async () => {
      await call(window.wf.cancelResume(sel.wp, sel.ct, id), setError);
      await refresh();
    });

  // 미로그인으로 실행이 막히면 환경 점검을 열어 Claude 로그인 항목을 보여 준다.
  const runError = (m: string) => {
    setError(m);
    if (m.startsWith(CLAUDE_LOGIN_REQUIRED)) {
      setDoctorOpen(true);
      runDoctor();
    }
  };

  // 실패한 세션은 보관하고 새 세션으로 다시 실행한다. 이전 로그는 화면에도 남겨 두고 새 세션 로그를 이어 붙인다.
  const restart = (sessionId: string) =>
    sel &&
    act(async () => {
      setLastCommit(null);
      setNotice(null);
      setLive((prev) => {
        const n = { ...prev };
        delete n[selKey];
        return n;
      });
      if ((await call(window.wf.restart(sel.wp, sel.ct, sessionId, { autoResume: !!autoResume[viewKey], codexReview: !!codexReview[viewKey] }), runError)) !== undefined) {
        resetRunOptions();
        setNotice('이전 세션은 보관하고 새 세션으로 다시 실행했어요.');
      }
      await refresh();
    });

  // 화면이 다시 그려지기 전에 두 번 눌러도 한 번만 보낸다 (서비스도 동시 실행을 막는다).
  const sending = useRef(false);
  const revise = async (allowPaths: string[] = []) => {
    if (!sel || sending.current) return;
    sending.current = true;
    const vk = viewKey;
    const text = allowPaths.length ? '' : (draft.text ?? '');
    const attachFailureLog = !allowPaths.length && !!draft.attach && !!failedResult;
    try {
      await act(async () => {
        const r = await call(window.wf.revise(sel.wp, sel.ct, { text, attachFailureLog, allowPaths }), runError);
        // 접수됐을 때만 비운다. 접수를 기다리는 동안 고쳐 쓴 내용은 남긴다.
        if (r !== undefined && !allowPaths.length) {
          setDrafts((prev) => ({ ...prev, [vk]: { ...prev[vk], attach: false, text: (prev[vk]?.text ?? '') === text ? '' : prev[vk]?.text } }));
        }
        await refresh();
      });
    } finally {
      sending.current = false;
    }
  };

  const cancel = () => act(async () => void (await call(window.wf.cancel(), setError)));
  const verify = () =>
    sel &&
    act(async () => {
      await call(window.wf.verify(sel.wp, sel.ct), setError);
      // 검증 중 상태를 바로 반영해 Commit 버튼이 잠깐이라도 열리지 않게 한다.
      await refresh();
    });
  const cancelPie = () => act(async () => void (await call(window.wf.pieCancel(), setError)));
  const cancelCodexReview = () => act(async () => void (await call(window.wf.cancelCodexReview(), setError)));
  const retryCodexReview = () =>
    sel &&
    act(async () => {
      await call(window.wf.retryCodexReview(sel.wp, sel.ct), setError);
      await refresh();
    });
  const cancelVerify = () => act(async () => void (await call(window.wf.cancelVerify(), setError)));

  const commit = () =>
    sel &&
    snap &&
    changes &&
    act(async () => {
      const r = await call(
        window.wf.commit(sel.wp, sel.ct, {
          reviewed: changes.fingerprint,
          subject,
          approveOutOfScope: approval.oos,
          approveProtected: approval.prot,
          ackBinary: approval.binary,
          manualChecked,
        }),
        setError,
      );
      // 검토 이후 바뀐 내용이 있어 거부됐을 수 있으므로 최신 변경을 다시 보여 준다.
      if (!r) await loadChanges(sel, snap.root);
      if (r) {
        setDrafts(({ [viewKey]: _, ...rest }) => rest);
        setMarks(({ [viewKey]: _, ...rest }) => rest);
        delete seen.current[viewKey];
        setLastCommit({ ct: sel.ct, hash: r.hash });
        const s = await call(window.wf.snapshot(), setError);
        if (s) {
          setSnap(s);
          const next = pickDefault(s);
          // 마지막 작업이면 PR 화면으로 넘어가므로 Commit 결과를 알림으로 남긴다.
          if (next?.ct === PACKAGE_SCOPE) setNotice(`${sel.ct} Commit 완료 (${r.hash.slice(0, 7)}). 모든 작업이 끝났어요.`);
          setSel(next);
        }
      }
    });

  const createPr = () =>
    sel &&
    act(async () => {
      const r = await call(window.wf.createPr(sel.wp, { title: prTitle, body: prBody, draft: prDraft, manualChecked }), setError);
      if (r) {
        // 만든 PR이 조회되기 전에 [PR 생성]이 다시 켜지지 않게 한다.
        setPr(null);
        setPrUrl(r.url);
        setNotice(`PR을 만들었어요: ${r.url}`);
      }
      await refresh();
    });

  const toggleManual = (name: string) => {
    const next = manualChecked.includes(name) ? manualChecked.filter((x) => x !== name) : [...manualChecked, name];
    if (isPrSel) setManual((prev) => ({ ...prev, [viewKey]: next }));
    else approve({ manual: next });
  };

  const dismissMarks = () => {
    setMarks(({ [viewKey]: _, ...rest }) => rest);
    if (approvalReset) setApprovals(({ [viewKey]: _, ...rest }) => rest);
  };

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const n = new Set(prev);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });

  const noticeBanner = restoreNotices.length > 0 && (
    <div className="banner warn" data-testid="restore-notices">
      <span className="grow">{restoreNotices.join('\n')}</span>
      <button onClick={() => setRestoreNotices([])}>닫기</button>
    </div>
  );

  if (!loaded) return null;

  if (!snap) {
    return (
      <div className="app" style={{ gridTemplateRows: 'auto 1fr' }}>
        <div>
          {error && <div className="banner error"><span className="grow">{error}</span></div>}
          {noticeBanner}
          {doctorPanel}
        </div>
        <div className="empty">
          <div style={{ fontSize: '1.1rem', color: 'var(--text)' }}>작업할 Git 저장소를 선택하세요</div>
          <div>저장소의 <span className="mono">.workflow/</span> 파일에서 Work Package를 읽어요.</div>
          <button className="primary" onClick={openRepo} data-testid="open-repo">저장소 선택</button>
          <ThemeSwitch value={theme} onChange={chooseTheme} />
          {!doctorOpen && <button onClick={() => (setDoctorOpen(true), runDoctor())}>환경 점검</button>}
        </div>
      </div>
    );
  }

  // 검토 중에는 자동으로 다시 읽은 변경 목록이 snapshot보다 최신이다.
  const clean = changes ? !changes.dirty : snap.clean;
  const dirtyFiles = changes ? changes.files.map((f) => f.path) : snap.dirtyFiles;
  const running = !!snap.running;
  const idle = !busy && !running && !snap.verifying && !snap.gitOp && activities.every((a) => a.kind === 'review' || a.kind === 'pie'); // Codex 검토와 PIE 위임은 작업 트리를 바꾸지 않으므로 다른 작업을 막지 않는다.
  const pieBusy = activities.some((a) => a.kind === 'pie');
  const pieView = pieItem && snap.packages.find((p) => p.id === pieItem.wp)?.guide?.find((s) => s.id === pieItem.step)?.items[pieItem.index];
  const currentPkg = snap.packages.find((p) => p.isCurrentBranch);
  const currentPushGuide = currentPkg?.guide?.find((st) => st.due && !st.complete);
  const rv = snap.remote;
  const manualItems = (isPrSel ? pr?.verify.items : task?.verify)?.filter((i) => i.kind === 'manual') ?? [];
  const manualOk = manualItems.every((i) => manualChecked.includes(i.name));
  const commitDisabled =
    !idle || !changes || changes.blockers.length > 0 || (changes.needsOutOfScopeApproval && !approval.oos) || (changes.protectedFiles.length > 0 && !approval.prot) || (changes.needsBinaryAck && !approval.binary) || !manualOk;
  const failedResult = changes?.verify.fresh ? changes.verify.results?.find((r) => r.outcome !== 'passed' && r.outcome !== 'skipped') : undefined;

  return (
    <div className="app">
      <div className="topbar">
        <span className="repo" title={snap.root}>{snap.root.split(/[\\/]/).pop()}</span>
        <span className="branch">
          <span className="mono muted" title={snap.branch} data-testid="current-branch">⎇ {snap.branch}</span>
          <button className="small" style={{ marginLeft: 0 }} onClick={() => (branchPanel ? setBranchPanel(null) : openBranches())} disabled={busy} data-testid="branch-open">
            브랜치 변경
          </button>
        </span>
        <span className="pill">{snap.mode === 'team' ? 'team' : 'solo'}</span>
        <span className="spacer" />
        {currentPkg && rv && (
          <span className="chip" data-testid="remote">
            <span className={`dot ${!rv.hasRemote || (rv.behind && !rv.rewriteNeeded) ? 'bad' : rv.rewriteNeeded || rv.ahead || !rv.remoteBranch ? 'warn' : ''}`} />
            {!rv.hasRemote
              ? `원격 ${rv.remote} 없음`
              : rv.rewriteNeeded
                ? '이력 덮어쓰기 Push 필요'
                : rv.behind
                ? `원격에 새 Commit ${rv.behind}`
                : rv.ahead
                  ? `Push 필요 ${rv.ahead}`
                  : rv.remoteBranch
                    ? '원격과 같음'
                    : 'Push 전'}
          </span>
        )}
        {currentPkg && rv?.hasRemote && (
          <>
            <button onClick={fetchRemote} disabled={!idle}>원격 확인</button>
            {currentPkg.stack && currentPkg.stack.state !== 'rebased' ? (
              <>
                <StackBadge wp={`top-${currentPkg.id}`} s={currentPkg.stack} />
                <button
                  onClick={() => openRebase(currentPkg.id, 'parent')}
                  disabled={!idle}
                  className={currentPkg.stack.state === 'parent-updated' ? 'primary' : undefined}
                  data-testid="stack-update"
                  title={`Fetch 후 선행 브랜치 ${currentPkg.stack.parent}의 새 Commit 위로 구현 Commit만 옮겨요 (승인 후 Rebase)`}
                >
                  Update from Parent
                </button>
                <button
                  onClick={() => openRebase(currentPkg.id, 'target')}
                  disabled={!idle}
                  className={currentPkg.stack.state === 'ready' ? 'primary' : undefined}
                  data-testid="stack-target"
                  title={`선행 PR이 병합되면 Stack Anchor 이후 구현 Commit만 ${rv.remote}/${currentPkg.stack.target} 위로 옮겨요`}
                >
                  Rebase onto Target
                </button>
              </>
            ) : (
              <button onClick={() => openRebase(currentPkg.id)} disabled={!idle} data-testid="rebase-open" title={`Fetch 후 최신 ${rv.remote}/${currentPkg.base}를 이 브랜치에 반영해요 (승인 후 Rebase)`}>
                최신 base 반영
              </button>
            )}
            {(rv.ahead > 0 || rv.rewriteNeeded) && (
              <button
                onClick={() => push(currentPkg.id)}
                disabled={!idle || !!currentPushGuide}
                title={currentPushGuide ? `에디터에서 할 일 ${currentPushGuide.id}을 먼저 확인하세요.` : `git push -u ${rv.remote} ${currentPkg.branch}`}
                data-testid="push-top"
              >
                Push
              </button>
            )}
          </>
        )}
        <button title={`Claude: ${snap.claudeExe ?? snap.claudeError}\ngh: ${snap.ghExe ?? '없음'}`} onClick={() => (doctorOpen ? setDoctorOpen(false) : (setDoctorOpen(true), runDoctor()))} disabled={doctorBusy} data-testid="doctor-toggle">
          <span className={`dot ${!doctor ? 'warn' : doctor.some((c) => c.status === 'fail') ? 'bad' : doctor.some((c) => c.status === 'warn') ? 'warn' : ''}`} style={{ display: 'inline-block', marginRight: 6 }} />
          환경 점검
        </button>
        <span className="chip" title={dirtyFiles.join('\n')}>
          <span className={`dot ${clean ? '' : 'warn'}`} />
          {clean ? '작업 트리 깨끗' : `미커밋 변경 ${dirtyFiles.length}`}
        </span>
        <ThemeSwitch value={theme} onChange={chooseTheme} />
        <button onClick={() => setViewOpen((v) => !v)} aria-expanded={viewOpen} data-testid="view-toggle">글자 크기</button>
        <button onClick={openRepo} disabled={!idle}>저장소 변경</button>
      </div>

      {pieItem && pieView?.pie && (
        <PieDialog {...pieItem} item={pieView} onClose={() => setPieItem(null)} />
      )}

      <div>
        <ActivityBar
          list={activities}
          now={now}
          onShow={(a) => a.wp && a.target && setSel({ wp: a.wp, ct: a.target })}
          onCancel={(a) => (a.kind === 'claude' ? cancel() : a.kind === 'review' ? cancelCodexReview() : a.kind === 'pie' ? cancelPie() : cancelVerify())}
        />
        {viewOpen && (
          <div className="view-settings" data-testid="view-settings">
            <Stepper label="일반 글자" value={fonts.ui} {...FONT_LIMITS.ui} onChange={(v) => changeFonts({ ui: v })} testId="font-ui" />
            <Stepper label="코드·Diff·로그" value={fonts.code} {...FONT_LIMITS.code} onChange={(v) => changeFonts({ code: v })} testId="font-code" />
            <span className="faint">이 PC에만 저장돼요.</span>
            <span className="spacer" />
            <button onClick={() => setViewOpen(false)}>닫기</button>
          </div>
        )}
        {doctorPanel}
        {branchPanel && <BranchPanel view={branchPanel.view} busy={busy} onSwitch={switchBranch} onRecheck={openBranches} onClose={() => setBranchPanel(null)} />}
        {snap.gitOp && <GitOpPanel op={snap.gitOp} stacked={snap.packages.find((x) => x.stack?.state === 'conflict')?.stack} busy={busy} onContinue={() => rebaseStep('continue')} onAbort={() => rebaseStep('abort')} onRefresh={() => act(refresh)} />}
        {rebase && !snap.gitOp && <RebasePanel state={rebase} busy={busy} onStart={startRebase} onRecheck={() => openRebase(rebase.wp, rebase.mode)} onClose={() => setRebase(null)} />}
        {stackStart && (
          <StackStartPanel
            state={stackStart}
            busy={busy}
            onPick={(parent) => openStackStart(stackStart.wp, parent)}
            onStart={confirmStackStart}
            onClose={() => setStackStart(null)}
          />
        )}
        {rewrite && <RewritePanel plan={rewrite.plan} busy={busy} onPush={pushRewrite} onClose={() => setRewrite(null)} />}
        {guidePending.length > 0 && (
          <div className="banner warn" data-testid="guide-pending">
            <span className="grow">
              🛠 Unreal Editor에서 확인할 일 {guidePending.length}개가 남아 있어요:{' '}
              {guidePending.map((g) => `${g.wp} ${g.step.id} ${g.step.title}${g.step.blocks ? ` (확인 전까지 ${g.step.blocks} 막음)` : ''}`).join(' · ')}
            </span>
            <button onClick={() => showGuide(guidePending[0].wp, guidePending[0].step)} data-testid="guide-show">
              에디터에서 할 일 보기
            </button>
          </div>
        )}
        {noticeBanner}
        {error && (
          <div className="banner error" data-testid="error">
            <span className="grow">{error}</span>
            <button onClick={() => setError(null)}>닫기</button>
          </div>
        )}
        {notice && !error && (
          <div className="banner ok" data-testid="notice">
            <span className="grow">{notice}</span>
            <button onClick={() => setNotice(null)}>닫기</button>
          </div>
        )}
        {snap.errors.length > 0 && (
          <div className="banner warn">
            <span className="grow">{`.workflow 파일 오류\n${snap.errors.join('\n')}`}</span>
          </div>
        )}
        {snap.planOnlyDirty && snap.packages.find((p) => p.id === snap.planOnlyDirty)?.isCurrentBranch && (
          <div className="banner warn">
            <span className="grow">{`${snap.planOnlyDirty} 계획 파일 변경 ${snap.dirtyFiles.length}개가 Commit되지 않았어요. 작업을 실행하려면 먼저 Commit하세요.`}</span>
            <button onClick={() => commitPlan(snap.planOnlyDirty!)} disabled={!idle} data-testid="plan-commit">계획 변경 Commit</button>
          </div>
        )}
      </div>

      <div className="main">
        <div className="tree" onClick={(e) => (e.target as HTMLElement).closest('.ct-row') && setDesignOpen(false)}>
          <div className="tree-head">
            <span className="title">Work Package</span>
            <button className="primary" onClick={() => setDesignOpen(true)} title="Codex와 새 WP를 설계해요" data-testid="design-open">새 WP</button>
            <button onClick={() => setExpanded(new Set(snap.packages.map((p) => p.id)))} data-testid="expand-all" title="모든 WP 펼치기">전체 펼치기</button>
            <button onClick={() => setExpanded(new Set())} data-testid="collapse-all" title="모든 WP 접기">전체 접기</button>
            <button
              onClick={() => {
                act(refresh);
                startPrCheck();
              }}
              disabled={busy}
              title=".workflow를 다시 읽고 연결된 PR 상태를 GitHub에서 확인해요"
              data-testid="tree-refresh"
            >
              새로고침
            </button>
            {(prChecking || snap.prChecking) && <span className="faint" data-testid="pr-checking">PR 확인 중…</span>}
          </div>
          {snap.packages.length === 0 && <div className="faint" style={{ padding: 6 }}>.workflow/changes에 Work Package가 없어요.</div>}
          {snap.packages.filter((p) => !p.merged).map((p) => renderWp(p, false))}
          {snap.completed.length > 0 && (
            <div className="completed-area" data-testid="completed-area">
              <div className="wp-row completed-head" onClick={() => setCompletedOpen((v) => !v)} aria-expanded={completedOpen} data-testid="completed-toggle">
                <span className="icon">{completedOpen ? '▾' : '▸'}</span>
                <span className="wp-text">
                  <span className="wp-title">✓ 완료한 WP ({snap.completed.length})</span>
                  <span className="count">PR Merge가 확인된 WP</span>
                </span>
              </div>
              {completedOpen &&
                snap.completed.map((c) => {
                  const p = snap.packages.find((x) => x.id === c.id);
                  if (p) return renderWp(p, true);
                  return (
                    <div
                      key={c.id}
                      className={`ct-row completed-row ${sel?.wp === c.id ? 'sel' : ''}`}
                      onClick={() => setSel({ wp: c.id, ct: PACKAGE_SCOPE })}
                      data-testid={`completed-${c.id}`}
                      title="현재 브랜치에는 이 WP 계획이 없어요. 마지막으로 확인한 요약을 보여 줘요."
                    >
                      <span className="label">
                        <span className="ct-id">{c.id}</span>
                        {c.title}
                        <span className="faint" style={{ display: 'block', fontSize: '0.86em' }}>
                          PR #{c.pr.number} · Merge {fmtTime(c.pr.mergedAt)} · 계획 없음
                        </span>
                      </span>
                      <WpPrBadge pr={c.pr} compact />
                    </div>
                  );
                })}
            </div>
          )}
        </div>

        <div className="detail">
          {designOpen ? (
            <DesignPanel key={snap.root} repoState={snap} idle={idle} onRegister={registerDesign} onClose={() => setDesignOpen(false)} />
          ) : sel && !pkg && snap.completed.some((c) => c.id === sel.wp) ? (
            <CompletedSummary c={snap.completed.find((c) => c.id === sel.wp)!} branch={snap.branch} />
          ) : !pkg || !sel ? (
            <div className="empty">왼쪽에서 Commit Task를 선택하세요.</div>
          ) : isPrSel ? (
            <PrPanel
              pkg={pkg}
              pr={pr}
              title={prTitle}
              body={prBody}
              draft={prDraft}
              url={prUrl}
              onTitle={(v) => {
                setPrTitle(v);
                setPrEdited((e) => ({ ...e, title: true }));
              }}
              onBody={(v) => {
                setPrBody(v);
                setPrEdited((e) => ({ ...e, body: true }));
              }}
              onDraft={setPrDraft}
              collapsed={collapsed}
              onToggle={toggleSection}
              live={live[selKey]}
              verifying={verifyingHere}
              canVerify={idle && pkg.isCurrentBranch && pkg.allDone && snap.clean}
              onVerify={verify}
              onCancelVerify={cancelVerify}
              manualChecked={manualChecked}
              onToggleManual={toggleManual}
              guide={
                <GuideCards
                  wp={pkg.id}
                  steps={liveSteps(pkg.id, guideFor(pkg, PACKAGE_SCOPE))}
                  merged={pkg.merged}
                  open={guideOpen}
                  onToggle={(k, o) => setGuideOpen((prev) => ({ ...prev, [k]: o }))}
                  onCheck={(step, i, c) => checkGuide(pkg.id, step, i, c)}
                  onCopy={copyText}
                  busy={busy}
                  onDelegate={(step, i) => setPieItem({ wp: pkg.id, step, index: i })}
                  onCancelPie={cancelPie}
                  canDelegate={idle && pkg.isCurrentBranch}
                  pieBusy={pieBusy}
                />
              }
            />
          ) : !task ? (
            <div className="empty">왼쪽에서 Commit Task를 선택하세요.</div>
          ) : (
            <>
              <div className="title-row">
                <h1>
                  <span className="ct-id">{task.id}</span>
                  {task.title}
                </h1>
                <StateBadge t={task} />
              </div>
              <div className="sub-row">
                <span>{pkg.id} {pkg.title}</span>
                {task.hash && (
                  <span title={task.subject}>
                    Commit <span className="mono">{task.hash.slice(0, 7)}</span>
                  </span>
                )}
              </div>

              <GuideCards
                wp={pkg.id}
                steps={liveSteps(pkg.id, guideFor(pkg, task.id))}
                merged={pkg.merged}
                open={guideOpen}
                onToggle={(k, o) => setGuideOpen((prev) => ({ ...prev, [k]: o }))}
                onCheck={(step, i, c) => checkGuide(pkg.id, step, i, c)}
                onCopy={copyText}
                busy={busy}
                onDelegate={(step, i) => setPieItem({ wp: pkg.id, step, index: i })}
                onCancelPie={cancelPie}
                canDelegate={idle && pkg.isCurrentBranch}
                pieBusy={pieBusy}
                changes={task.state === 'review' ? changes : null}
                onGoCommit={goCommit}
              />

              {task.lost && (
                <div className="section lost-section" data-testid="lost">
                  <div className="body">
                    <p className="warn-text" style={{ marginTop: 0 }}><strong>? {LOST_TEXT}</strong></p>
                    <p>
                      Rebase 전에는 <span className="mono">{task.lost.hash.slice(0, 7)}</span>로 완료였지만, 지금 작업 브랜치와 {pkg.base}에서 이 CT의
                      Workflow-Package·Workflow-Task trailer Commit을 찾지 못했어요. 코드가 비슷해도 자동으로 완료 처리하지 않아요.
                    </p>
                    <p className="muted">복구 방법 (터미널에서 직접, 둘 중 하나). 앱은 이 작업을 대신 실행하거나 자동으로 완료 처리하지 않아요.</p>
                    <ul data-testid="lost-guide">
                      <li>
                        <strong>완료 기록만 다시 남기기 (빈 trailer Commit)</strong> — 실제 코드가 이 CT의 완료 조건을 충족하는지 사람이 직접 확인한 뒤에만 쓰세요.
                        차단을 없애려는 용도로 쓰면 안 돼요. 확인 없이 만들면 구현되지 않은 작업이 완료로 기록돼요.
                        <div className="mono">git commit --allow-empty -m "{task.id}: {task.title} (완료 조건 확인)" --trailer "Workflow-Package: {pkg.id}" --trailer "Workflow-Task: {task.id}"</div>
                      </li>
                      <li>
                        <strong>Rebase 되돌리기 (Rebase 전 HEAD로)</strong> — Rebase 뒤에 만든 Commit은 현재 브랜치 이력에서 빠질 수 있어요.
                        먼저 현재 HEAD를 백업하고 이후 Commit을 확인하세요. 기존 wf-backup 브랜치가 최신 작업까지 담고 있다고 가정하지 마세요.
                        <div className="mono">git branch wf-manual-backup/{pkg.branch} HEAD</div>
                        <div className="mono">git log --oneline {task.lost.origHead.slice(0, 12)}..HEAD</div>
                        <div className="mono">git reset --keep {task.lost.origHead}</div>
                      </li>
                    </ul>
                  </div>
                </div>
              )}

              {lastCommit && (
                <div className="section" data-testid="committed">
                  <div className="body row">
                    <span className="badge done">✓ {lastCommit.ct} 커밋 완료</span>
                    <span className="mono faint">{lastCommit.hash.slice(0, 7)}</span>
                    {rv?.hasRemote && rv.ahead > 0 ? (
                      <>
                        <span className="muted">· Push하지 않았어요{snap.mode === 'team' ? ' (team 모드는 Push 후 다음 작업 실행)' : ''}</span>
                        <span className="spacer" />
                        <span className="mono faint">git push -u {rv.remote} {pkg.branch}</span>
                        <button
                          className="primary"
                          onClick={() => push(pkg.id)}
                          disabled={!idle || (pkg.guide ?? []).some((st) => st.due && !st.complete)}
                          title={(pkg.guide ?? []).some((st) => st.due && !st.complete) ? '에디터에서 할 일을 먼저 확인하세요.' : undefined}
                          data-testid="push"
                        >
                          Push
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              )}

              <Section
                id="def"
                title="작업 정의"
                collapsed={collapsed}
                onToggle={toggleSection}
                summary={
                  <span className="faint">
                    허용 경로 {task.allow.length + (task.session?.extraAllow.length ?? 0)} · 검증 {task.verify.length}
                    {task.session?.extraAllow.length ? <span className="warn-text"> · ! 추가 허용 {task.session.extraAllow.length}</span> : null}
                  </span>
                }
                actions={<span className="mono faint">{task.file}</span>}
              >
                <div className="body">
                  <dl className="kv">
                    <dt>목표</dt>
                    <dd>{task.goal}</dd>
                    <dt>완료 조건</dt>
                    <dd><ul>{task.doneWhen.map((d) => <li key={d}>{d}</li>)}</ul></dd>
                    <dt>허용 경로</dt>
                    <dd className="mono">
                      {task.allow.join('  ')}
                      {task.session?.extraAllow.length ? <span className="warn-text">  + 추가 허용 {task.session.extraAllow.join('  ')}</span> : null}
                    </dd>
                    {task.context.length > 0 && (
                      <>
                        <dt>참고 파일</dt>
                        <dd className="mono">{task.context.join('  ')}</dd>
                      </>
                    )}
                    {task.verify.length > 0 && (
                      <>
                        <dt>검증</dt>
                        <dd>
                          <ul>
                            {task.verify.map((v) => (
                              <li key={v.name}>{v.kind === 'run' ? <span title={v.command}>{v.name} <span className="faint">(자동)</span></span> :<span>{v.name} <span className="faint">(사람 확인)</span></span>}</li>
                            ))}
                          </ul>
                        </dd>
                      </>
                    )}
                  </dl>
                </div>
              </Section>

              {task.state === 'review' && task.session?.resume && (
                <div className="section" data-testid="resume-wait">
                  <div className="body row">
                    <span className="badge warn">⏸ 한도 초기화 대기</span>
                    <span>
                      <strong data-testid="resume-at">{fmtTime(new Date(task.session.resume.resumeAt).toISOString())}</strong>에 같은 Claude 세션으로 이어서 실행해요. 그때까지 파일·브랜치·작업
                      정의를 바꾸지 마세요. 앱이 닫혀 있으면 다음에 열 때 확인해요.
                    </span>
                    <span className="spacer" />
                    <button onClick={() => cancelResume(task.session!.resume!.id)} disabled={busy} data-testid="resume-cancel">자동 재개 취소</button>
                  </div>
                </div>
              )}
              {task.state === 'review' && task.session?.resumeNote && (
                <div className="section" data-testid="resume-note">
                  <div className="body warn-text">{task.session.resumeNote}</div>
                </div>
              )}

              {(task.state === 'review' || task.state === 'running' || !!chatSessions?.length) && (
                <Section
                  id="chat"
                  title="작업 대화"
                  collapsed={collapsed}
                  onToggle={toggleSection}
                  testId="chat-section"
                  summary={
                    <>
                      {task.state === 'running' && <span className="badge running">◐ 작업 중</span>}
                      {task.session && <span className="mono faint">세션 {task.session.sessionId.slice(0, 8)}</span>}
                      {!!task.session?.archived && <span className="faint">보관된 이전 세션 {task.session.archived}</span>}
                    </>
                  }
                >
                  <div className="body">
                    <Conversation key={viewKey} sessions={chatSessions} />
                    {(task.state === 'review' || task.state === 'running') && (
                      <Composer
                        text={draft.text ?? ''}
                        onText={(text) => editDraft({ text })}
                        canAttach={!!failedResult}
                        attach={!!draft.attach}
                        onAttach={(attach) => editDraft({ attach })}
                        blocked={
                          task.state === 'running'
                            ? '실행이 끝나면 보낼 수 있어요. 다음 요청은 미리 써 둘 수 있어요.'
                            : !idle
                              ? '진행 중인 작업이 끝나면 보낼 수 있어요.'
                              : undefined
                        }
                        onSend={() => revise()}
                      />
                    )}
                  </div>
                </Section>
              )}

              {(taskLog.length > 0 || task.state === 'running') && (
                <Section
                  id="log"
                  title="Claude 실행 로그"
                  collapsed={collapsed}
                  onToggle={toggleSection}
                  testId="log-section"
                  summary={
                    <>
                      {task.state === 'running' ? (
                        <span className="badge running">◐ 실행 중</span>
                      ) : lastDone ? (
                        <span className={`badge ${lastDone.outcome === 'success' ? 'done' : lastDone.outcome === 'cancelled' ? 'warn' : 'fail'}`}>
                          {lastDone.outcome === 'success' ? '✓' : lastDone.outcome === 'cancelled' ? '!' : '✕'} {OUTCOME_LABEL[lastDone.outcome]}
                        </span>
                      ) : null}
                      {lastDone && lastDone.denials.length > 0 && <span className="badge warn">! 거부 {lastDone.denials.length}</span>}
                      {task.session && <span className="mono faint">세션 {task.session.sessionId.slice(0, 8)} · {task.session.runs}회</span>}
                    </>
                  }
                  actions={
                    <>
                      <button className="small" onClick={() => window.wf.openViewer('log', pkg.id, task.id)} data-testid="open-log-window" title="실행 로그를 읽기 전용 별도 창으로 봐요">
                        별도 창으로 보기
                      </button>
                      {task.state === 'running' && <button className="danger" onClick={cancel} data-testid="cancel">중단</button>}
                    </>
                  }
                >
                  <div className="body">
                    <div className="log" ref={logRef} data-testid="log">
                      {taskLog.map((e, i) => <LogLine key={i} e={e} />)}
                      {task.state === 'running' && <div className="line faint">실행 중…</div>}
                    </div>
                    {lastDone && lastDone.denials.length > 0 && (
                      <div className="denials" data-testid="denials">
                        Claude가 요청했지만 허용되지 않은 작업
                        <ul>
                          {lastDone.denials.map((d, i) => (
                            <li key={i}>
                              <span className="mono">{d.tool} {d.detail}</span> —{' '}
                              {d.kind === 'protected'
                                ? '보호 경로라 수정할 수 없어요'
                                : d.kind === 'outOfScope'
                                  ? '이 작업의 허용 경로 밖이에요'
                                  : d.kind === 'allowed'
                                    ? '허용 경로지만 거부됐어요 (권한 설정 확인 필요)'
                                    : '이 앱은 이 도구를 지원하지 않아요'}
                              {d.kind === 'outOfScope' && d.path && task.state === 'review' && !task.session?.extraAllow.includes(d.path) && (
                                <button className="small" onClick={() => revise([d.path!])} disabled={!idle} data-testid={`allow-${d.path}`}>
                                  이 경로 허용하고 이어서 실행
                                </button>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </Section>
              )}

              {task.state === 'review' && (
                <Section
                  id="diff"
                  title="변경 검토 (Diff)"
                  collapsed={collapsed}
                  onToggle={toggleSection}
                  testId="changes"
                  summary={
                    changes && (
                      <>
                        <span className="faint" data-testid="changes-count">변경 파일 {changes.files.length}</span>
                        {changes.files.some((f) => f.category === 'protected') && (
                          <span className="badge fail">✕ 보호 경로 {changes.files.filter((f) => f.category === 'protected').length}</span>
                        )}
                        {changes.files.some((f) => f.category === 'outOfScope') && (
                          <span className="badge warn">! 범위 밖 {changes.files.filter((f) => f.category === 'outOfScope').length}</span>
                        )}
                        {changes.files.some((f) => f.binary) && <span className="badge warn">! 바이너리 {changes.files.filter((f) => f.binary).length}</span>}
                      </>
                    )
                  }
                  actions={
                    <>
                      {changes && <span className="faint" data-testid="changes-at">{new Date(changesState!.at).toLocaleTimeString()} 갱신</span>}
                      <button className="small" onClick={() => loadChanges(sel, snap.root)} disabled={busy} data-testid="changes-refresh" title="작업 트리의 변경을 다시 읽어요. 이 창으로 돌아올 때도 자동으로 읽어요.">
                        새로고침
                      </button>
                      <button className="small" onClick={() => window.wf.openViewer('diff', pkg.id, task.id)} data-testid="open-diff-window" title="Diff를 읽기 전용 별도 창으로 봐요">
                        별도 창으로 보기
                      </button>
                    </>
                  }
                >
                  {!changes ? (
                    <div className="diff-empty">변경을 불러오는 중…</div>
                  ) : (
                    <>
                      {(markCount > 0 || !!mark?.removed || approvalReset) && (
                        <div className="changes-note" data-testid="changes-note">
                          <span>
                            {[
                              markCount > 0 && `추가 변경사항 ${markCount}건이 반영되었습니다.`,
                              !!mark?.removed && `변경이 없어진 파일 ${mark.removed}건은 목록에서 뺐어요.`,
                              approvalReset && '내용이 바뀌어 이전 확인 체크를 해제했어요. 다시 확인하세요.',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                          </span>
                          <button className="small" onClick={dismissMarks} data-testid="changes-note-close">표시 지우기</button>
                        </div>
                      )}
                      <div className="changes">
                        <div className="files">
                          {changes.files.length === 0 && <div className="faint" style={{ padding: 6 }}>변경 없음</div>}
                          {changes.files.map((f) => (
                            <div key={f.path} className={`file ${fileSel === f.path ? 'sel' : ''}`} onClick={() => setFileSel(f.path)}>
                              <span className="st">{FILE_STATUS[f.status]}</span>
                              <span className="name" title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}>{f.path}</span>
                              {mark?.files[f.path] && <span className="mark" data-testid={`mark-${f.path}`}>{mark.files[f.path] === 'new' ? '[신규]' : '[추가 변경]'}</span>}
                              <span className={`cat cat-${f.category}`}>
                                {f.binary ? '바이너리 ' : ''}
                                {f.extraAllowed ? '추가 허용' : CATEGORY_LABEL[f.category]}
                              </span>
                            </div>
                          ))}
                        </div>
                        <DiffView file={changes.files.find((f) => f.path === fileSel)} />
                      </div>
                    </>
                  )}
                </Section>
              )}

              {task.state === 'review' && (task.verify.length > 0 || changes) && (
                <VerifyPanel
                  collapsed={collapsed}
                  onToggle={toggleSection}
                  title="검증"
                  view={changes?.verify}
                  live={live[selKey]}
                  verifying={verifyingHere}
                  canRun={idle && task.verify.some((v) => v.kind === 'run')}
                  onRun={verify}
                  onCancel={cancelVerify}
                  manualChecked={manualChecked}
                  onToggleManual={toggleManual}
                />
              )}

              {task.state === 'review' && changes?.codexReview && (
                <CodexReviewPanel view={changes.codexReview} collapsed={collapsed} onToggle={toggleSection} onCancel={cancelCodexReview} onRetry={retryCodexReview} busy={busy} />
              )}

              {task.state === 'review' && changes && (
                <div className="section" data-testid="commit-area">
                  {changes.blockers.length > 0 && (
                    <div className="blockers" data-testid="blockers">
                      Commit할 수 없어요
                      <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{changes.blockers.map((b) => <li key={b}>{b}</li>)}</ul>
                    </div>
                  )}
                  <div className="commit-box">
                    <div className="commit-subject">
                      <span className="prefix">{task.id}:</span>
                      <input type="text" value={subject} onChange={(e) => editDraft({ subject: e.target.value })} data-testid="subject" />
                    </div>
                    <div className="trailers">{changes.commitTrailers.join('  ·  ')}</div>
                    {changes.protectedFiles.length > 0 && (
                      <label className="check" style={{ color: 'var(--danger)' }}>
                        <input type="checkbox" checked={approval.prot} onChange={(e) => approve({ prot: e.target.checked })} data-testid="approve-protected" />
                        보호 경로 변경({changes.protectedFiles.join(', ')})은 내가 직접 작업했고 이 Commit에 포함할게요
                      </label>
                    )}
                    {changes.needsOutOfScopeApproval && (
                      <label className="check" style={{ color: 'var(--warn)' }}>
                        <input type="checkbox" checked={approval.oos} onChange={(e) => approve({ oos: e.target.checked })} data-testid="approve-oos" />
                        범위 밖 변경을 확인했고 이 Commit에 포함할게요
                      </label>
                    )}
                    {changes.needsBinaryAck && (
                      <label className="check">
                        <input type="checkbox" checked={approval.binary} onChange={(e) => approve({ binary: e.target.checked })} data-testid="ack-binary" />
                        바이너리 파일(에셋)은 에디터에서 직접 확인했어요
                      </label>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <NextBar
        snap={snap}
        selWp={sel?.wp}
        pkg={pkg}
        task={task}
        isPr={isPrSel}
        pr={pr}
        idle={idle}
        busy={busy}
        lastDone={lastDone}
        changes={changes}
        commitDisabled={commitDisabled}
        manualOk={manualOk}
        prTitleOk={checkPrTitle(prTitle, pr?.titleRule).ok}
        onStartPackage={startPackage}
        onPush={push}
        autoResume={!!autoResume[viewKey]}
        onAutoResume={(v) => setAutoResume((prev) => ({ ...prev, [viewKey]: v }))}
        codexReview={!!codexReview[viewKey]}
        onCodexReview={(v) => setCodexReview((prev) => ({ ...prev, [viewKey]: v }))}
        onRun={run}
        onRestart={restart}
        onCommit={commit}
        onCreatePr={createPr}
      />
    </div>
  );
}

/** 로컬 브랜치 전환. 차단 사유(실행 중, 미커밋 변경, 진행 중 Git 작업)가 있으면 이유와 파일을 보여 주고 막는다. */
function BranchPanel(p: { view: BranchSwitchView | null; busy: boolean; onSwitch: (name: string) => void; onRecheck: () => void; onClose: () => void }) {
  const v = p.view;
  const [pick, setPick] = useState<string | null>(null);
  const target = pick ?? '';
  return (
    <div className="doctor" data-testid="branch-panel">
      <div className="row">
        <strong>브랜치 변경</strong>
        <span className="faint">로컬 브랜치로만 전환해요. 브랜치 생성·삭제나 자동 stash는 하지 않아요.</span>
        <span className="spacer" />
        <button onClick={p.onRecheck} disabled={p.busy}>다시 확인</button>
        <button onClick={p.onClose} disabled={p.busy}>닫기</button>
      </div>
      {!v ? (
        <div className="faint">브랜치를 확인하는 중…</div>
      ) : (
        <>
          {v.blockers.length > 0 && (
            <div className="err-text" data-testid="branch-blockers">
              {v.blockers.map((b) => (
                <div key={b}>✕ {b}</div>
              ))}
              {v.dirtyFiles.length > 0 && (
                <ul className="plain mono" data-testid="branch-dirty">
                  {v.dirtyFiles.slice(0, 20).map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                  {v.dirtyFiles.length > 20 && <li>… 외 {v.dirtyFiles.length - 20}개</li>}
                </ul>
              )}
            </div>
          )}
          <div className="branch-list" role="radiogroup" aria-label="로컬 브랜치">
            {v.branches.map((b) => (
              <label key={b.name} className={`check branch-item ${b.name === v.current ? 'current' : ''}`}>
                <input
                  type="radio"
                  name="branch"
                  checked={target === b.name}
                  disabled={b.name === v.current}
                  onChange={() => setPick(b.name)}
                  data-testid={`branch-${b.name}`}
                />
                <span className="mono">{b.name}</span>
                {b.name === v.current && <span className="badge plain">⎇ 현재</span>}
                {b.wp && <span className="faint">{b.wp}</span>}
              </label>
            ))}
          </div>
          <div className="row">
            <span className="faint">전환 후 계획·CT 상태·검증 결과를 그 브랜치 기준으로 다시 읽어요.</span>
            <span className="spacer" />
            <button className="primary" onClick={() => p.onSwitch(target)} disabled={p.busy || !target || v.blockers.length > 0} data-testid="branch-switch">
              {target ? `${target}(으)로 전환` : '브랜치를 고르세요'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

const REBASE_TITLE: Record<RebaseMode, string> = {
  base: '최신 base 반영 (Rebase)',
  parent: 'Update from Parent (선행 브랜치 갱신 반영)',
  target: 'Rebase onto Target (구현 Commit만 최종 대상으로)',
};

function RebasePanel(p: { state: RebaseState; busy: boolean; onStart: () => void; onRecheck: () => void; onClose: () => void }) {
  const plan = p.state.plan;
  const mode = p.state.mode;
  return (
    <div className="doctor" data-testid="rebase-panel">
      <div className="row">
        <strong>{REBASE_TITLE[mode]}</strong>
        {plan && <span className="mono faint">{plan.branch} ← {plan.baseRef} {plan.baseHash.slice(0, 7)}</span>}
        <span className="spacer" />
        <button onClick={p.onRecheck} disabled={p.busy}>다시 확인</button>
        <button onClick={p.onClose} disabled={p.busy}>닫기</button>
      </div>
      {p.state.loading || !plan ? (
        <div className="faint">원격에서 최신 상태를 받아오는 중…</div>
      ) : (
        <>
          {mode === 'base' ? (
            <div>
              {plan.baseRef}에 새 Commit <strong>{plan.behind}</strong>개가 있어요. 이 브랜치의 Commit {plan.rewrite.length}개를 그 위로 다시 쌓아요 (해시가 바뀌어요).
            </div>
          ) : (
            <div>
              Stack Anchor <span className="mono">{plan.upstream?.slice(0, 7)}</span> 이후의 구현 Commit <strong>{plan.rewrite.length}</strong>개만{' '}
              <span className="mono">{plan.baseRef}</span> 위로 옮겨요 (해시가 바뀌어요). 옮길 Commit:
            </div>
          )}
          {plan.rewrite.length > 0 && (
            <ul className="plain mono">
              {plan.rewrite.map((c) => (
                <li key={c.hash}>{c.hash.slice(0, 7)} {c.subject}</li>
              ))}
            </ul>
          )}
          {plan.warnings.map((w) => (
            <div key={w} className="warn-text">! {w}</div>
          ))}
          {plan.blockers.length > 0 && (
            <div className="err-text" data-testid="rebase-blockers">
              {plan.blockers.map((b) => (
                <div key={b}>✕ {b}</div>
              ))}
            </div>
          )}
          <div className="row">
            <span className="faint">충돌이 나면 멈추고, 외부 에디터에서 해결한 뒤 [계속]하거나 [Rebase 취소]할 수 있어요. 자동 Push는 하지 않아요.</span>
            <span className="spacer" />
            <button className="primary" onClick={p.onStart} disabled={p.busy || plan.blockers.length > 0} data-testid="rebase-start">
              승인하고 Rebase
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** 이 CT 앞에 확인이 끝나지 않은 after 안내가 있으면 그 안내 (Merge된 WP 제외) */
const guideBlocking = (pkg: PackageView, ct: string) => {
  if (pkg.merged) return undefined;
  const idx = pkg.tasks.findIndex((t) => t.id === ct);
  return (pkg.guide ?? []).find((st) => !!st.after && st.due && !st.complete && pkg.tasks.findIndex((t) => t.id === st.after) < idx);
};

/** "에디터에서 할 일" 수행 시점 문구 */
const guideWhen = (st: GuideStepView) => (st.after ? `${st.after} 커밋 완료 후` : st.beforeCommit ? `${st.beforeCommit} Commit 전` : 'PR 생성 전');

/** Unreal 에셋·맵 파일 (before_commit 안내 카드에 감지 결과로 보여 줌) */
const isUnrealAsset = (p: string) => /\.(uasset|umap)$/i.test(p);
const FILE_STATUS_LABEL: Record<ChangedFile['status'], string> = { added: '추가', modified: '수정', deleted: '삭제', renamed: '이름 변경' };

/**
 * "Unreal Editor에서 할 일" 카드. 사람이 계획 문서(editor-guide.yaml)에 쓴 안내를 보여 주고, 항목별로 확인 체크를 받는다.
 * 체크는 확인 기록일 뿐 빌드·검증·Commit·Push를 실행하거나 통과 처리하지 않는다.
 */
function GuideCards(p: {
  wp: string;
  steps: GuideStepView[];
  merged: boolean;
  open: Record<string, boolean>;
  onToggle: (key: string, open: boolean) => void;
  onCheck: (step: string, index: number, checked: boolean) => void;
  onCopy: (text: string) => void;
  busy: boolean;
  /** pie 설정이 있는 항목의 [대신 맡기기] */
  onDelegate: (step: string, index: number) => void;
  onCancelPie: () => void;
  canDelegate: boolean;
  pieBusy: boolean;
  /** 이 CT의 현재 Git 변경 (before_commit 안내 카드에 에셋 감지 결과로 보여 줌) */
  changes?: ChangesView | null;
  /** [변경 검토하고 Commit]: 기존 Commit 영역으로 이동 */
  onGoCommit?: () => void;
}) {
  if (!p.steps.length) return null;
  return (
    <>
      {p.steps.map((st) => {
        const key = `${p.wp}/${st.id}`;
        const left = st.items.filter((i) => !i.checked).length;
        const isOpen = p.open[key] ?? ((st.due && !st.complete) || (!!st.beforeCommit && st.due));
        const status = st.passed
          ? { cls: 'done', text: `✓ ${st.beforeCommit} Commit됨` }
          : !st.due
          ? { cls: 'pending', text: `○ ${guideWhen(st)}에 확인` }
          : st.complete
            ? { cls: 'done', text: '✓ 확인 완료' }
            : { cls: 'warn', text: `! 미확인 ${left}/${st.items.length}` };
        return (
          <div className="section guide-card" key={key} data-testid={`guide-${p.wp}-${st.id}`} data-open={isOpen ? 'true' : 'false'}>
            <div
              className="head guide-head"
              role="button"
              tabIndex={0}
              aria-expanded={isOpen}
              onClick={() => p.onToggle(key, !isOpen)}
              onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), p.onToggle(key, !isOpen))}
              data-testid={`guide-toggle-${st.id}`}
            >
              <span className="icon">{isOpen ? '▾' : '▸'}</span>
              <span className="sec-title">🛠 에디터에서 할 일 · {st.title}</span>
              <span className="faint">{st.id} · {guideWhen(st)}</span>
              <span className="spacer" />
              <span className={`badge ${status.cls}`} data-testid={`guide-status-${st.id}`}>{status.text}</span>
            </div>
            {!isOpen && st.blocks && !p.merged && (
              <div className="body guide-block warn-text" data-testid={`guide-block-${st.id}`}>
                확인 전까지 {st.blocks}을(를) 막아요.{st.stale ? ` ${st.stale}` : ''}
              </div>
            )}
            {isOpen && (
              <div className="body">
                {st.stale && <div className="warn-text" data-testid={`guide-stale-${st.id}`}>! {st.stale}</div>}
                {st.blocks && !p.merged && <div className="warn-text">확인 전에는 진행할 수 없어요: {st.blocks}.</div>}
                {st.passed && <div className="faint">{st.beforeCommit}가 Commit돼 더 확인할 필요가 없어요.</div>}
                {!st.due && !st.passed && (
                  <div className="faint">
                    {st.beforeCommit ? `${st.beforeCommit}를 실행해 Commit 준비 단계가 되면 확인할 수 있어요.` : `${guideWhen(st)}에 확인할 수 있어요.`}
                  </div>
                )}
                <ol className="guide-items">
                  {st.items.map((it, i) => (
                    <li key={i} data-testid={`guide-item-${st.id}-${i}`}>
                      {it.target && (
                        <div className="row guide-target">
                          <span className="muted">대상</span>
                          <span className="mono">{it.target}</span>
                          <button className="small" onClick={() => p.onCopy(it.target!)} data-testid={`guide-copy-${st.id}-${i}`} title="대상 경로 복사">
                            복사
                          </button>
                        </div>
                      )}
                      <div>
                        <span className="muted">할 일</span> {it.action}
                      </div>
                      <div>
                        <span className="muted">기대 결과</span> {it.expected}
                      </div>
                      {it.restartEditor && <div className="warn-text">⟳ 에디터 종료 → 일반 빌드 → 에디터 재실행이 필요해요.</div>}
                      {it.pie && !st.passed && !p.merged && (
                        <div className="row">
                          <button className="small" onClick={() => p.onDelegate(st.id, i)} disabled={p.busy || !st.due || !p.canDelegate || p.pieBusy} data-testid={`pie-open-${st.id}-${i}`}>
                            대신 맡기기
                          </button>
                          <span className="faint">{p.pieBusy ? 'PIE 위임이 진행 중이에요.' : 'Claude나 Codex가 PIE를 실행해 결과를 보여 줘요.'}</span>
                        </div>
                      )}
                      {it.pieRun && <PieResult key={it.pieRun.id} wp={p.wp} step={st.id} index={i} run={it.pieRun} onCancel={p.onCancelPie} />}
                      <label className="check">
                        <input
                          type="checkbox"
                          checked={it.checked}
                          disabled={p.busy || !st.due || p.merged}
                          onChange={(e) => p.onCheck(st.id, i, e.target.checked)}
                          data-testid={`guide-check-${st.id}-${i}`}
                        />
                        에디터에서 직접 확인했어요
                      </label>
                    </li>
                  ))}
                </ol>
                {st.beforeCommit && st.due && p.changes && (
                  <div className="guide-assets" data-testid={`guide-assets-${st.id}`}>
                    <div className="muted">감지된 에셋 변경 (.uasset/.umap)</div>
                    {p.changes.files.some((f) => isUnrealAsset(f.path)) ? (
                      <ul>
                        {p.changes.files
                          .filter((f) => isUnrealAsset(f.path))
                          .map((f) => (
                            <li key={f.path} data-testid={`guide-asset-${f.path}`}>
                              <span className="badge plain">{FILE_STATUS[f.status]} {FILE_STATUS_LABEL[f.status]}</span>{' '}
                              <span className="mono">{f.origPath ? `${f.origPath} → ${f.path}` : f.path}</span>
                              {f.category !== 'allowed' && !f.extraAllowed && <span className="warn-text"> · {CATEGORY_LABEL[f.category]}</span>}
                            </li>
                          ))}
                      </ul>
                    ) : (
                      <div className="faint">아직 감지된 .uasset/.umap 변경이 없어요. 에디터에서 저장했는지 확인하세요.</div>
                    )}
                  </div>
                )}
                {st.beforeCommit && st.complete && p.changes && p.onGoCommit && (
                  <div className="row">
                    <button className="primary" onClick={p.onGoCommit} data-testid={`guide-go-commit-${st.id}`}>
                      변경 검토하고 Commit
                    </button>
                    <span className="faint">자동으로 Commit하지 않아요. 바이너리·보호 경로 확인 체크도 그대로 필요해요.</span>
                  </div>
                )}
                <div className="faint">체크는 사람의 확인 기록이에요. 빌드·검증·Commit·Push를 대신하지 않고, 보호 경로 정책도 그대로예요.</div>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

/** PR 제목 아래 안내: 대상 저장소 규칙, 지금 제목의 검사 결과, 규칙이 없을 때의 단서. */
function PrTitleGuide({ pr, title }: { pr: PrView | null; title: string }) {
  if (!pr) return null;
  const rule = pr.titleRule;
  const check = checkPrTitle(title, rule);
  const ruleText = !rule
    ? '규칙 미설정 (형식 검사 없음)'
    : rule.style === 'plain'
      ? '자유 형식 (project.yaml pr_title: plain)'
      : `Conventional Commits: type(scope): 요약 · type ${rule.types.join('/')}${rule.scopes ? ` · scope ${rule.scopes.join('/')}` : ''}${rule.requireScope ? ' · scope 필수' : ''}`;
  return (
    <div className="pr-title-guide" data-testid="pr-title-guide">
      <div id="pr-title-rule" className="faint" data-testid="pr-title-rule">
        제목 규칙(대상 저장소): {ruleText}
      </div>
      {title.trim() && !check.ok && (
        <div className="err-text" role="alert" data-testid="pr-title-error">
          ✕ {check.reason}
        </div>
      )}
      {title.trim() && check.ok && rule && rule.style === 'conventional' && (
        <div className="ok-text" data-testid="pr-title-ok">
          ✓ 규칙에 맞아요
        </div>
      )}
      {pr.titleNote && (
        <div className="warn-text" data-testid="pr-title-note">
          ! {pr.titleNote}
        </div>
      )}
      {pr.titleHints.map((h) => (
        <div key={h} className="faint" data-testid="pr-title-hint">
          · {h}
        </div>
      ))}
    </div>
  );
}

/** [Start Stacked] 확인: 선행 브랜치 선택 → Stack Anchor·선행 PR Commit 확인 → 승인 */
function StackStartPanel(p: {
  state: { wp: string; plan?: StackStartPlan; loading: boolean };
  busy: boolean;
  onPick: (parent: string) => void;
  onStart: () => void;
  onClose: () => void;
}) {
  const plan = p.state.plan;
  return (
    <div className="doctor" data-testid="stack-panel">
      <div className="row">
        <strong>Start Stacked</strong>
        <span className="faint">선행 PR 브랜치를 임시 기반으로 {p.state.wp}를 시작해요</span>
        <span className="spacer" />
        <button onClick={p.onClose} disabled={p.busy}>닫기</button>
      </div>
      {!plan ? (
        <div className="faint">원격에서 브랜치 목록을 받아오는 중…</div>
      ) : (
        <>
          <dl className="kv">
            <dt>최종 대상</dt>
            <dd className="mono">{plan.target}</dd>
            <dt>임시 기반</dt>
            <dd>
              <select value={plan.parent ?? ''} onChange={(e) => e.target.value && p.onPick(e.target.value)} disabled={p.busy || p.state.loading} data-testid="stack-parent">
                <option value="">선행 브랜치 선택…</option>
                {plan.candidates.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
              {plan.parentRef && <span className="mono faint"> {plan.parentRef}</span>}
            </dd>
            <dt>구현 브랜치</dt>
            <dd className="mono">{plan.branch}</dd>
            {plan.anchor && (
              <>
                <dt>Stack Anchor</dt>
                <dd className="mono" data-testid="stack-anchor">{plan.anchor.slice(0, 7)}</dd>
              </>
            )}
          </dl>
          {plan.parentCommits.length > 0 && (
            <>
              <div>선행 PR에만 있는 Commit {plan.parentCommits.length}개 (이 Commit들은 나중에 옮기지 않아요):</div>
              <ul className="plain mono">
                {plan.parentCommits.slice(0, 20).map((c) => (
                  <li key={c.hash}>{c.hash.slice(0, 7)} {c.subject}</li>
                ))}
              </ul>
            </>
          )}
          {plan.warnings.map((w) => (
            <div key={w} className="warn-text">! {w}</div>
          ))}
          {plan.blockers.length > 0 && (
            <div className="err-text" data-testid="stack-blockers">
              {plan.blockers.map((b) => (
                <div key={b}>✕ {b}</div>
              ))}
            </div>
          )}
          <div className="row">
            <span className="spacer" />
            <button className="primary" onClick={p.onStart} disabled={p.busy || p.state.loading || plan.blockers.length > 0 || !plan.anchor} data-testid="stack-start">
              승인하고 Stacked 시작
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function GitOpPanel(p: { op: NonNullable<Snapshot['gitOp']>; stacked?: StackView; busy: boolean; onContinue: () => void; onAbort: () => void; onRefresh: () => void }) {
  const { op } = p;
  if (op.kind !== 'rebase') {
    return (
      <div className="banner error" data-testid="gitop-panel">
        <span className="grow">
          진행 중인 Git {op.kind} 작업이 있어 앱 작업을 막았어요{op.conflicts.length ? ` (충돌: ${op.conflicts.join(', ')})` : ''}. {op.guide}
        </span>
        <button onClick={p.onRefresh} disabled={p.busy}>새로고침</button>
      </div>
    );
  }
  return (
    <div className="doctor gitop" data-testid="gitop-panel">
      <div className="row">
        <strong>{p.stacked ? `✕ Rebase Conflict · Stacked (임시 기반 ${p.stacked.parent})` : '✕ Rebase 진행 중'}</strong>
        <span className="mono faint">
          {op.branch} {op.step ? `· ${op.step.current}/${op.step.total}` : ''} {op.onto ? `· onto ${op.onto.slice(0, 7)}` : ''}
        </span>
        <span className="spacer" />
        <button onClick={p.onRefresh} disabled={p.busy} data-testid="gitop-refresh">새로고침</button>
        <button onClick={p.onAbort} disabled={p.busy} className="danger" data-testid="rebase-abort">Rebase 취소</button>
        <button className="primary" onClick={p.onContinue} disabled={p.busy || op.conflicts.length > 0 || !!op.emptyStop} data-testid="rebase-continue">계속</button>
      </div>
      {op.conflicts.length ? (
        <>
          <div>충돌 파일 {op.conflicts.length}개 — 외부 에디터에서 해결하고 <span className="mono">git add</span>로 스테이징한 뒤 [새로고침] → [계속]을 누르세요.</div>
          <ul className="plain mono" data-testid="conflict-files">
            {op.conflicts.map((c) => (
              <li key={c}>✕ {c}</li>
            ))}
          </ul>
        </>
      ) : (
        op.emptyStop ? (
          <div className="warn-text" data-testid="empty-stop">! {op.guide}</div>
        ) : (
          <div className="ok-text">✓ 해결되지 않은 충돌 파일이 없어요. [계속]을 누르면 남은 Commit을 이어서 쌓아요.</div>
        )
      )}
      <div className="faint">[Rebase 취소]는 git rebase --abort로 Rebase 전 상태({op.origHead?.slice(0, 7)})로 돌아가요. 충돌 중에는 CT 실행·Commit·Push를 막아요.</div>
    </div>
  );
}

function RewritePanel(p: { plan: PushPlan; busy: boolean; onPush: (confirmPersonal: boolean) => void; onClose: () => void }) {
  const { plan } = p;
  // 작성자·이력 검사는 최소 조건일 뿐이라, 개인 브랜치인지는 사용자가 직접 확인한다.
  const [personal, setPersonal] = useState(false);
  return (
    <div className="doctor gitop" data-testid="rewrite-panel">
      <div className="row">
        <strong>! 이력 덮어쓰기 Push</strong>
        <span className="mono faint">{plan.remote}/{plan.branch}: {plan.remoteHash?.slice(0, 7)} → {plan.localHash.slice(0, 7)}</span>
        <span className="spacer" />
        <button onClick={p.onClose} disabled={p.busy}>취소</button>
        <button className="primary" onClick={() => p.onPush(personal)} disabled={p.busy || !personal} data-testid="rewrite-push">이력 덮어쓰기 Push</button>
      </div>
      <label className="check err-text">
        <input type="checkbox" checked={personal} onChange={(e) => setPersonal(e.target.checked)} data-testid="rewrite-personal" />
        이 브랜치는 다른 팀원이 사용하거나 이 브랜치를 기반으로 작업하지 않는 내 개인 작업 브랜치예요
      </label>
      <div className="faint">앱은 덮어써질 Commit이 내가 만든 것이고 내 이력에 있는지만 검사해요. 다른 사람이 이 브랜치를 받아 두었거나 그 위에 작업했는지는 알 수 없어요.</div>
      <div>이미 Push한 브랜치의 이력이 Rebase로 바뀌었어요. 원격의 Commit {plan.replaced.length}개가 Rebase된 Commit으로 바뀌어요.</div>
      <ul className="plain mono">
        {plan.replaced.map((c) => (
          <li key={c.hash}>{c.hash.slice(0, 7)} {c.subject} · {c.email}</li>
        ))}
      </ul>
      <div className="warn-text">! 혼자 쓰는 작업 브랜치일 때만 진행하세요. 확인한 원격 해시({plan.remoteHash?.slice(0, 7)})를 명시한 --force-with-lease로 Push하므로, 그사이 원격이 바뀌었으면 아무것도 덮어쓰지 않고 실패해요.</div>
    </div>
  );
}

const THEME_LABEL: Record<ThemeChoice, string> = { system: '시스템', light: '라이트', dark: '다크' };

function ThemeSwitch({ value, onChange }: { value: ThemeChoice; onChange: (t: ThemeChoice) => void }) {
  return (
    <div className="seg" role="radiogroup" aria-label="테마" data-testid="theme-switch">
      {(['system', 'light', 'dark'] as ThemeChoice[]).map((t) => (
        <button key={t} role="radio" aria-checked={value === t} className={value === t ? 'on' : ''} onClick={() => onChange(t)} data-testid={`theme-${t}`}>
          {THEME_LABEL[t]}
        </button>
      ))}
    </div>
  );
}

function DoctorPanel(p: {
  checks: DoctorCheck[] | null;
  busy: boolean;
  onRerun: () => Promise<void>;
  onClose: () => void;
  onFix: (a: FixAction) => Promise<FixResult | undefined>;
  onLink: (url: string) => void;
  onPath: (kind: PathKind, clear: boolean) => Promise<void>;
}) {
  const [working, setWorking] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, FixResult>>({});
  const [identity, setIdentity] = useState({ open: false, name: '', email: '' });

  const doFix = async (name: string, action: FixAction) => {
    setWorking(name);
    const r = await p.onFix(action);
    setWorking(null);
    if (r) setResults((prev) => ({ ...prev, [name]: r }));
    if (r?.ok && action.kind === 'git-identity') setIdentity({ open: false, name: '', email: '' });
  };

  const checks = p.checks ?? [];
  const okCount = checks.filter((c) => c.status === 'ok').length;
  return (
    <div className="doctor" data-testid="doctor">
      <div className="row">
        <strong>환경 점검</strong>
        <span className="faint">{p.busy ? '점검 중…' : p.checks ? `${okCount}/${checks.length} 정상` : ''}</span>
        <span className="spacer" />
        <button onClick={() => p.onRerun()} disabled={p.busy || !!working} data-testid="doctor-rerun">다시 점검</button>
        <button onClick={p.onClose}>닫기</button>
      </div>
      {checks.map((c) => {
        const r = results[c.name];
        const isWorking = working === c.name;
        const act = c.action;
        return (
          <div key={c.name} className={`doctor-item d-${c.status}`} data-testid={`doctor-${c.name}`}>
            <span className="icon">{c.status === 'ok' ? '✓' : c.status === 'warn' ? '!' : '✕'}</span>
            <span className="doctor-name">{c.name}</span>
            <span className="doctor-detail">
              {c.detail}
              {c.fix && c.status !== 'ok' && <span className="doctor-fix"> → {c.fix}</span>}
              {r && <div className={r.ok ? 'ok-text' : 'err-text'}>{r.message}</div>}
              {r?.output && !r.ok && <pre className="check-out">{r.output}</pre>}
              {act?.action.kind === 'git-identity' && identity.open && c.status !== 'ok' && (
                <div className="identity-form">
                  <input type="text" placeholder="GitHub 아이디" value={identity.name} onChange={(e) => setIdentity({ ...identity, name: e.target.value })} data-testid="git-name" />
                  <input type="text" placeholder="name@example.com" value={identity.email} onChange={(e) => setIdentity({ ...identity, email: e.target.value })} data-testid="git-email" />
                  <button className="primary" disabled={!!working} onClick={() => doFix(c.name, { kind: 'git-identity', name: identity.name, email: identity.email })} data-testid="git-identity-save">
                    저장
                  </button>
                </div>
              )}
            </span>
            <span className="doctor-action">
              {c.status !== 'ok' && act && !(act.action.kind === 'git-identity' && identity.open) && (
                <button
                  className="small"
                  disabled={!!working || p.busy}
                  title={act.action.kind === 'winget' ? 'winget으로 공식 패키지를 설치해요 (패키지 약관 동의 포함). 관리자 권한 창이 뜰 수 있어요.' : undefined}
                  onClick={() => (act.action.kind === 'git-identity' ? setIdentity({ ...identity, open: true }) : doFix(c.name, act.action))}
                  data-testid={`fix-${c.name}`}
                >
                  {isWorking ? (act.action.kind === 'winget' ? '설치 중…' : '진행 중…') : act.label}
                </button>
              )}
              {c.status !== 'ok' && c.link && (
                <button className="small" onClick={() => p.onLink(c.link!.url)}>{c.link.label}</button>
              )}
              {c.pathKind && (
                <button className="small" disabled={!!working || p.busy} onClick={() => p.onPath(c.pathKind!, false)} data-testid={`path-${c.pathKind}`} title="자동으로 찾은 경로 대신 직접 지정해요 (이 PC에만 저장)">
                  경로 지정
                </button>
              )}
              {c.pathKind && c.pathCustom && (
                <button className="small" disabled={!!working || p.busy} onClick={() => p.onPath(c.pathKind!, true)} data-testid={`path-clear-${c.pathKind}`}>
                  자동으로
                </button>
              )}
            </span>
          </div>
        );
      })}
      {working && <div className="faint">설치는 1~3분 걸릴 수 있어요. 관리자 권한 확인 창이 뜨면 허용하세요.</div>}
    </div>
  );
}

function VerifyPanel(p: {
  title: string;
  view?: VerifyView;
  live?: Live;
  verifying: boolean;
  canRun: boolean;
  onRun: () => void;
  onCancel: () => void;
  manualChecked: string[];
  onToggleManual: (name: string) => void;
  collapsed: Set<SectionId>;
  onToggle: (id: SectionId) => void;
}) {
  const items = p.view?.items ?? [];
  const runItems = items.filter((i) => i.kind === 'run');
  const manualItems = items.filter((i) => i.kind === 'manual');
  const [open, setOpen] = useState<number | null>(null);
  const liveActive = p.verifying && p.live;
  // 접혀 있어도 실패 여부를 알 수 있게 머리글에 요약한다.
  const shown = runItems.map((_, i) => (liveActive ? p.live!.results[i] : p.view?.results?.[i]));
  const stale = !liveActive && !!p.view?.results && !p.view.fresh;
  const passed = shown.filter((r) => r?.outcome === 'passed').length;
  const failed = shown.filter((r) => r && r.outcome !== 'passed' && r.outcome !== 'skipped').length;
  const manualLeft = manualItems.filter((m) => !p.manualChecked.includes(m.name)).length;
  return (
    <Section
      id="verify"
      title={p.title}
      collapsed={p.collapsed}
      onToggle={p.onToggle}
      testId="verify"
      summary={
        <>
          {p.verifying ? (
            <span className="badge running">◐ 검증 실행 중</span>
          ) : runItems.length > 0 && !shown.some(Boolean) ? (
            <span className="badge pending">○ 실행 전</span>
          ) : null}
          {failed > 0 && <span className={`badge ${stale ? 'plain' : 'fail'}`} data-testid="verify-failed">✕ 실패 {failed}</span>}
          {passed > 0 && <span className={`badge ${stale ? 'plain' : 'done'}`}>✓ 통과 {passed}/{runItems.length}</span>}
          {stale && <span className="badge warn">! 낡음 (이후 변경됨)</span>}
          {manualLeft > 0 && <span className="badge review">! 사람 확인 {manualLeft}</span>}
          {p.view?.at && !p.verifying && <span className="faint">{new Date(p.view.at).toLocaleTimeString()}</span>}
        </>
      }
      actions={
        p.verifying ? (
          <button className="danger" onClick={p.onCancel} data-testid="verify-cancel">검증 중단</button>
        ) : (
          runItems.length > 0 && <button onClick={p.onRun} disabled={!p.canRun} data-testid="verify-run">검증 실행</button>
        )
      }
    >
      <div className="body">
        {!p.view && <div className="faint">불러오는 중…</div>}
        {p.view?.note && !p.verifying && <p className="warn-text" style={{ marginTop: 0 }} data-testid="verify-note">{p.view.note}</p>}
        {p.view && runItems.length === 0 && manualItems.length === 0 && <div className="faint">정의된 검증이 없어요.</div>}
        {runItems.map((item, i) => {
          const liveResult = liveActive ? p.live!.results[i] : undefined;
          const stored = !liveActive ? p.view?.results?.[i] : undefined;
          const r = liveResult ?? stored;
          const isRunning = liveActive && p.live!.current === i && !liveResult;
          const out = liveActive ? p.live!.outputs[i] : r?.tail ?? '';
          const stale = !!stored && !p.view?.fresh;
          const showOut = isRunning || open === i || (!!r && r.outcome !== 'passed' && r.outcome !== 'skipped' && !stale);
          return (
            <div key={item.name} className="check-item">
              <div className="check-row" onClick={() => setOpen(open === i ? null : i)}>
                <span className={`icon ${isRunning ? 's-running' : !r ? 's-pending' : stale ? 's-pending' : r.outcome === 'passed' ? 's-done' : 'err-text'}`}>
                  {isRunning ? '◐' : !r ? '○' : r.outcome === 'passed' ? '✓' : r.outcome === 'skipped' ? '–' : '✕'}
                </span>
                <span className="check-name">{item.name}</span>
                <span className="mono faint check-cmd" title={item.command}>{item.command}</span>
                <span className={`check-status ${stale ? 'faint' : r && r.outcome !== 'passed' ? 'err-text' : 'muted'}`}>
                  {isRunning ? '실행 중…' : r ? `${CHECK_LABEL[r.outcome]}${r.durationMs ? ` · ${(r.durationMs / 1000).toFixed(1)}s` : ''}${stale ? ' (낡음)' : ''}` : '실행 전'}
                </span>
              </div>
              {showOut && out && <pre className="check-out">{out.split(/\r?\n/).slice(-200).join('\n')}</pre>}
            </div>
          );
        })}
        {manualItems.length > 0 && (
          <div className="manual">
            {manualItems.map((m) => (
              <label key={m.name} className="check">
                <input type="checkbox" checked={p.manualChecked.includes(m.name)} onChange={() => p.onToggleManual(m.name)} data-testid={`manual-${m.name}`} />
                {m.name} <span className="faint">(사람 확인)</span>
              </label>
            ))}
          </div>
        )}
        {p.view?.logFile && !p.verifying && <div className="faint mono small-text">전체 로그: {p.view.logFile}</div>}
      </div>
    </Section>
  );
}

const SEVERITY = { high: { cls: 'fail', text: '높음' }, medium: { cls: 'warn', text: '중간' }, low: { cls: 'plain', text: '낮음' } } as const;

/** Codex 자동 코드 검토 결과. 참고용이며 Commit 조건을 바꾸지 않는다. '발견 사항 없음'과 '검토 실패'를 구분해 보여 준다. */
function CodexReviewPanel(p: { view: CodexReviewView; collapsed: Set<SectionId>; onToggle: (id: SectionId) => void; onCancel: () => void; onRetry: () => void; busy: boolean }) {
  const v = p.view;
  const findings = v.findings ?? [];
  const old = !v.fresh;
  const badge = {
    waiting: { cls: 'pending', text: '○ 대기' },
    skipped: { cls: 'plain', text: '– 검토하지 않음' },
    running: { cls: 'running', text: '◐ 검토 중' },
    done: findings.length ? { cls: 'warn', text: `! 발견 사항 ${findings.length}` } : { cls: 'done', text: '✓ 발견 사항 없음' },
    error: { cls: 'fail', text: '✕ 검토 실패' },
    cancelled: { cls: 'plain', text: '– 중단됨' },
  }[v.status];
  return (
    <Section
      id="review"
      title="Codex 코드 검토"
      collapsed={p.collapsed}
      onToggle={p.onToggle}
      testId="codex-review"
      summary={
        <>
          <span className={`badge ${old && v.status !== 'running' ? 'plain' : badge.cls}`} data-testid="codex-review-status">{badge.text}</span>
          {old && <span className="badge warn" data-testid="codex-review-stale">! 낡음 (이후 변경됨)</span>}
          {v.at && v.status !== 'running' && <span className="faint">{new Date(v.at).toLocaleTimeString()}</span>}
        </>
      }
      actions={
        v.status === 'running' ? (
          <button className="danger" onClick={p.onCancel} data-testid="codex-review-cancel">검토 취소</button>
        ) : (
          v.canRetry && <button onClick={p.onRetry} disabled={p.busy} title="Codex에 같은 내용을 한 번 더 요청해요" data-testid="codex-review-retry">다시 검토</button>
        )
      }
    >
      <div className="body review-body">
        {old && <div className="warn-text">검토를 시작한 뒤 파일이나 작업 정의가 바뀌었어요. 지금 내용에 대한 결과가 아니에요.</div>}
        {v.status === 'running' && <div className="faint">Codex가 변경을 읽기 전용으로 검토하고 있어요.</div>}
        {v.reason && (
          <div className={v.status === 'error' ? 'err-text' : 'muted'} data-testid="codex-review-reason">
            {v.reason}
            {v.status === 'error' && ' Claude 변경과 검증 결과는 그대로예요. 변경을 직접 검토하세요.'}
          </div>
        )}
        {v.summary && <div data-testid="codex-review-summary">{v.summary}</div>}
        {findings.map((f, i) => (
          <div className="finding" key={i} data-testid="codex-finding">
            <div className="row">
              <span className={`badge ${SEVERITY[f.severity].cls}`}>{SEVERITY[f.severity].text}</span>
              <strong>{f.title}</strong>
              <span className="mono faint">{f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '위치 확인 안 됨'}</span>
            </div>
            <div className="finding-evidence">{f.evidence}</div>
          </div>
        ))}
        {!!v.binaries?.length && <div className="faint">바이너리라 검토하지 않은 파일: {v.binaries.join(', ')}</div>}
        {v.status === 'done' && <div className="faint">참고용 결과예요. 코드 수정이나 Commit은 자동으로 하지 않아요.</div>}
      </div>
    </Section>
  );
}

function PrPanel(p: {
  pkg: PackageView;
  pr: PrView | null;
  /** PR 전에 확인할 에디터 안내 카드 */
  guide?: React.ReactNode;
  title: string;
  body: string;
  draft: boolean;
  url: string | null;
  onTitle: (v: string) => void;
  onBody: (v: string) => void;
  onDraft: (v: boolean) => void;
  live?: Live;
  verifying: boolean;
  canVerify: boolean;
  onVerify: () => void;
  onCancelVerify: () => void;
  manualChecked: string[];
  onToggleManual: (name: string) => void;
  collapsed: Set<SectionId>;
  onToggle: (id: SectionId) => void;
}) {
  const { pkg, pr } = p;
  return (
    <>
      <div className="title-row">
        <h1>
          <span className="ct-id">PR 준비</span>
          {pkg.title}
        </h1>
        {pr?.existing ? (
          <span className={`badge ${pr.existing.state === 'OPEN' ? 'next' : pr.existing.state === 'MERGED' ? 'done' : 'plain'}`} data-testid="pr-state">
            ⇪ PR #{pr.existing.number} {PR_STATE_LABEL(pr.existing)}
          </span>
        ) : (
          pr && <span className="badge plain" data-testid="pr-state">PR 생성 전</span>
        )}
      </div>
      <div className="sub-row">
        <span>{pkg.id}</span>
        <span>커밋 완료 {pkg.doneCount} / 전체 {pkg.tasks.length}</span>
      </div>

      {(p.url || pr?.existing) && (
        <div className="section" data-testid="pr-link">
          <div className="body row">
            <span>PR</span>
            <a href="#" onClick={(e) => { e.preventDefault(); window.wf.openExternal(p.url ?? pr!.existing!.url); }}>{p.url ?? pr!.existing!.url}</a>
          </div>
        </div>
      )}

      <div className="section">
        <div className="head"><span className="sec-title">포함 작업</span> <span className="faint">커밋 완료 {pkg.doneCount} / 전체 {pkg.tasks.length}</span></div>
        <div className="body">
          {pkg.tasks.map((t) => (
            <div key={t.id} className="row" style={{ flexWrap: 'nowrap', padding: '0.15rem 0' }}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><span className="muted">{t.id}</span> {t.title}</span>
              <span className="spacer" />
              {t.hash && <span className="mono faint">{t.hash.slice(0, 7)}</span>}
              <StateBadge t={t} />
            </div>
          ))}
        </div>
      </div>

      {p.guide}

      {pkg.merged ? (
        <div className="section" data-testid="pr-merged-note">
          <div className="body">
            ✓ PR #{pkg.pr?.number}이 Merge돼 이 WP는 완료됐어요{pkg.pr?.mergedAt ? ` (${fmtTime(pkg.pr.mergedAt)})` : ''}. 검증·PR 생성은 하지 않아요. 후속 작업은 새 WP로 진행하세요.
          </div>
        </div>
      ) : (
        <>
      <VerifyPanel
        collapsed={p.collapsed}
        onToggle={p.onToggle}
        title="통합 검증"
        view={pr?.verify}
        live={p.live}
        verifying={p.verifying}
        canRun={p.canVerify}
        onRun={p.onVerify}
        onCancel={p.onCancelVerify}
        manualChecked={p.manualChecked}
        onToggleManual={p.onToggleManual}
      />

      {pr && pr.blockers.length > 0 && (
        <div className="section">
          <div className="blockers" data-testid="pr-blockers">
            PR을 만들 수 없어요
            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{pr.blockers.map((b) => <li key={b}>{b}</li>)}</ul>
          </div>
        </div>
      )}

      <div className="section">
        <div className="head">PR 내용 <span className="mono faint">{pr?.repo ? `${pr.repo} · ` : ''}{pkg.branch} → {pkg.base}</span></div>
        <div className="body pr-form">
          <input type="text" value={p.title} onChange={(e) => p.onTitle(e.target.value)} placeholder="PR 제목" data-testid="pr-title" aria-describedby="pr-title-rule" />
          <PrTitleGuide pr={pr} title={p.title} />
          <textarea value={p.body} onChange={(e) => p.onBody(e.target.value)} rows={10} data-testid="pr-body" />
          <label className="check">
            <input type="checkbox" checked={p.draft} onChange={(e) => p.onDraft(e.target.checked)} />
            Draft PR로 만들기
          </label>
        </div>
      </div>
        </>
      )}
    </>
  );
}

export function LogLine({ e }: { e: RunEvent }) {
  switch (e.type) {
    case 'started':
      return <div className="line faint">{e.auto ? '— 한도 초기화 후 같은 세션으로 자동 재개 —' : e.resume ? '— 같은 세션으로 추가 작업 —' : `— 새 세션 ${e.sessionId.slice(0, 8)} —`}</div>;
    case 'init':
      return e.model ? <div className="line faint">모델 {e.model}</div> : null;
    case 'tool':
      return <div className="line tool">· {e.name} {e.target}</div>;
    case 'tool-error':
      return <div className="line err">  ✕ {e.name}: {e.message}</div>;
    case 'text':
      return <div className="line txt">{e.text}</div>;
    case 'stderr':
      return <div className="line err">{e.text}</div>;
    case 'done':
      return (
        <div className={`line ${e.outcome === 'success' ? 'tool' : 'err'}`}>
          ■ {OUTCOME_LABEL[e.outcome]}
          {e.numTurns !== undefined && ` · ${e.numTurns}턴`}
          {e.costUsd !== undefined && ` · $${e.costUsd.toFixed(3)}`}
          {e.message && ` · ${e.message}`}
        </div>
      );
  }
}

export function DiffView({ file }: { file?: ChangedFile }) {
  if (!file) return <div className="diff-empty">파일을 선택하세요.</div>;
  if (file.binary) return <div className="diff-empty">바이너리 파일이에요. 에디터에서 직접 확인하세요.</div>;
  if (!file.diff.trim()) return <div className="diff-empty">표시할 텍스트 변경이 없어요.</div>;
  return (
    <div className="diff" data-testid="diff">
      {file.diff.split('\n').map((l, i) => {
        let c = '';
        if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ') || l.startsWith('index ')) c = 'meta';
        else if (l.startsWith('+')) c = 'add';
        else if (l.startsWith('-')) c = 'del';
        else if (l.startsWith('@@')) c = 'hunk';
        return <div key={i} className={`l ${c}`}>{l || ' '}</div>;
      })}
    </div>
  );
}

function NextBar(p: {
  snap: Snapshot;
  selWp?: string;
  pkg?: PackageView;
  task?: TaskView;
  isPr: boolean;
  pr: PrView | null;
  idle: boolean;
  busy: boolean;
  lastDone?: DoneEvent;
  changes: ChangesView | null;
  commitDisabled: boolean;
  manualOk: boolean;
  prTitleOk: boolean;
  onStartPackage: (wp: string) => void;
  onPush: (wp: string) => void;
  autoResume: boolean;
  onAutoResume: (v: boolean) => void;
  codexReview: boolean;
  onCodexReview: (v: boolean) => void;
  onRun: () => void;
  onRestart: (sessionId: string) => void;
  onCommit: () => void;
  onCreatePr: () => void;
}) {
  const { snap, pkg, task } = p;
  const rv = snap.remote;
  let text = '';
  let button: React.ReactNode = null;
  const runOptions = (
    <>
    <label className="check" title="사용량 한도에 걸리면 초기화된 뒤 같은 Claude 세션으로 이어서 실행해요. 이번 실행에만 적용돼요.">
      <input type="checkbox" checked={p.autoResume} onChange={(e) => p.onAutoResume(e.target.checked)} disabled={!p.idle} data-testid="auto-resume" />
      한도 초기화 후 자동 재개
    </label>
    <label className="check" title="자동 검증을 모두 통과하면 Codex가 변경을 읽기 전용으로 검토해요. 코드 수정이나 Commit은 하지 않아요. 이번 실행에만 적용돼요.">
      <input type="checkbox" checked={p.codexReview} onChange={(e) => p.onCodexReview(e.target.checked)} disabled={!p.idle} data-testid="codex-review-option" />
      Codex 자동 검토
    </label>
    </>
  );

  if (snap.gitOp) {
    text =
      snap.gitOp.kind === 'rebase'
        ? snap.gitOp.conflicts.length
          ? `Rebase 충돌 ${snap.gitOp.conflicts.length}개를 해결하고 스테이징한 뒤 [계속]을 누르세요. 그동안 다른 작업은 막아요.`
          : snap.gitOp.emptyStop
            ? 'Rebase가 빈 Commit에서 멈췄어요. 터미널에서 직접 처리(git rebase --skip 등)하거나 [Rebase 취소]를 누르세요.'
            : 'Rebase가 멈춰 있어요. [계속] 또는 [Rebase 취소]를 누르세요.'
        : `진행 중인 Git ${snap.gitOp.kind} 작업이 있어 다른 작업을 막았어요.`;
  } else if (!pkg) text = snap.completed.some((c) => c.id === p.selWp) ? 'PR Merge로 완료된 WP예요. 후속 작업은 새 WP로 진행하세요.' : 'Work Package를 선택하세요.';
  else if (pkg.merged) text = `${pkg.id}는 PR #${pkg.pr?.number}이 Merge돼 완료된 WP예요. 실행하지 않아요. 후속 작업은 새 WP로 진행하세요.`;
  else if (!pkg.isCurrentBranch) {
    text = pkg.branchExists ? `${pkg.branch} 브랜치로 전환하면 작업할 수 있어요.` : `${pkg.id}를 시작하면 최신 ${pkg.base}에서 ${pkg.branch} 브랜치를 만들어요.`;
    button = (
      <button className="primary" onClick={() => p.onStartPackage(pkg.id)} disabled={!p.idle} data-testid="start-wp">
        {pkg.branchExists ? '브랜치로 전환' : '작업 시작'}
      </button>
    );
  } else if (snap.running) text = 'Claude가 작업 중이에요. 끝나면 변경을 검토할 수 있어요.';
  else if (snap.verifying) text = '검증 명령을 실행하고 있어요.';
  else if (p.isPr) {
    if (p.pr?.existing?.state === 'OPEN') text = `PR #${p.pr.existing.number}이 열려 있어요. Merge는 GitHub에서 직접 하세요.`;
    else if (!pkg.allDone) text = '모든 작업을 Commit해야 PR을 만들 수 있어요.';
    else if (!pkg.merged && (pkg.guide ?? []).some((st) => st.due && !st.complete)) {
      const st = (pkg.guide ?? []).find((x) => x.due && !x.complete)!;
      text = `에디터에서 할 일 ${st.id} "${st.title}"을 확인해야 Push와 PR 생성을 진행할 수 있어요.`;
    }
    else if (rv?.ahead || rv?.rewriteNeeded) {
      text = rv.rewriteNeeded ? 'Rebase로 이력이 바뀌었어요. 이력 덮어쓰기 Push가 필요해요.' : `Push하지 않은 Commit이 ${rv.ahead}개 있어요.`;
      button = <button className="primary" onClick={() => p.onPush(pkg.id)} disabled={!p.idle} data-testid="push-next">Push</button>;
    } else if (p.pr && !p.pr.verify.passed) text = '통합 검증을 실행하세요.';
    else if (p.pr && p.pr.blockers.length) text = 'PR을 만들 수 없는 이유를 해결하세요.';
    else if (!p.manualOk) text = '사람이 확인할 항목을 체크하세요.';
    else if (!p.prTitleOk) text = 'PR 제목이 이 저장소 규칙에 맞지 않아요. 제목 아래 안내를 보고 고치세요.';
    else text = 'PR을 만들 준비가 됐어요. 자동 Merge는 하지 않아요.';
    if (!button && p.pr?.existing?.state !== 'OPEN') {
      button = (
        <button className="primary" onClick={p.onCreatePr} disabled={!p.idle || !p.pr?.ready || !p.manualOk || !p.prTitleOk} data-testid="pr-create">
          PR 생성
        </button>
      );
    }
  } else if (!task) text = 'Commit Task를 선택하세요.';
  else if (guideBlocking(pkg, task.id)) {
    const st = guideBlocking(pkg, task.id)!;
    text = `에디터에서 할 일 ${st.id} "${st.title}"(${st.after} 커밋 후)을 확인해야 ${task.id}를 진행할 수 있어요. 아래 카드에서 항목을 확인하세요.`;
  } else if (task.state === 'done') {
    const own = (pkg.guide ?? []).find((st) => st.after === task.id && st.due && !st.complete);
    text = own ? `이 작업은 Commit됐어요. 이제 에디터에서 할 일 ${own.id} "${own.title}"을 확인하세요.` : '이 작업은 Commit됐어요. 다음 작업을 선택하세요.';
  }
  else if (task.state === 'unverified') text = `${LOST_TEXT}. 이미 구현된 작업이 다시 실행되지 않도록 이 작업과 다음 작업 실행을 막았어요.`;
  else if (task.state === 'pending') {
    const lost = pkg.tasks.find((t) => t.state === 'unverified');
    text = lost ? `앞선 작업 ${lost.id}가 확인 필요 상태라 실행할 수 없어요 (Rebase 후 완료 기록을 찾지 못함).` : '앞선 작업을 먼저 완료하세요.';
  }
  else if (task.state === 'next') {
    if (snap.planOnlyDirty) text = '계획 파일 변경을 먼저 Commit하세요.';
    else if (!snap.clean) text = '커밋하지 않은 변경이 있어 실행할 수 없어요.';
    else if (rv?.rewriteNeeded) {
      text = 'Rebase로 이력이 바뀌었어요. 이력 덮어쓰기 Push를 확인한 뒤 실행해요.';
      button = <button className="primary" onClick={() => p.onPush(pkg.id)} disabled={!p.idle} data-testid="push-next">Push</button>;
    } else if (rv?.behind) text = `원격에 로컬에 없는 Commit이 ${rv.behind}개 있어요. 먼저 받아오세요.`;
    else if (snap.mode === 'team' && rv?.hasRemote && rv.ahead > 0) {
      text = `team 모드: Push하지 않은 Commit ${rv.ahead}개를 Push한 뒤 실행해요.`;
      button = <button className="primary" onClick={() => p.onPush(pkg.id)} disabled={!p.idle} data-testid="push-next">Push</button>;
    } else text = `${task.id}를 Claude에게 맡길 준비가 됐어요.`;
    button ??= (
      <>
        {runOptions}
        <button className="primary" onClick={p.onRun} disabled={!p.idle || !snap.clean} data-testid="run">
          Claude 실행
        </button>
      </>
    );
  } else if (task.state === 'review') {
    const c = p.changes;
    const s = task.session;
    const retry = s?.retry;
    if (s?.resume) text = '사용량 한도에 걸려 초기화를 기다리고 있어요. 직접 이어가려면 [추가 작업]을 보내거나 예약을 취소하세요.';
    else if (s?.resumeNote) text = '자동으로 이어가지 않아요. 위 안내를 확인하고 변경을 검토하거나 추가 작업을 지시하세요.';
    else if (retry && !retry.blockers.length) {
      // 실패한 기록만 남고 변경이 없는 경우(인증 실패 등): 추가 작업(resume)으로는 복구되지 않을 수 있어 새 세션 재실행을 안내한다.
      const how = s!.lastOutcome ? `${OUTCOME_LABEL[s!.lastOutcome]} 상태로 끝났어요` : '끝나지 못했어요';
      text = `Claude 실행이 ${how}. 로그인 문제였다면 환경 점검에서 로그인한 뒤 [새 세션으로 다시 실행]하세요. 이전 세션과 로그는 보관돼요.`;
    } else if (p.lastDone && p.lastDone.outcome !== 'success') text = `Claude 실행이 ${OUTCOME_LABEL[p.lastDone.outcome]} 상태로 끝났어요. 변경을 검토하거나 추가 작업을 지시하세요.`;
    else if (c && c.blockers.length) text = c.blockers[0];
    else if (c && c.protectedFiles.length) text = '보호 경로 변경이 직접 작업한 것인지 확인하고 체크하세요.';
    else if (c && c.needsOutOfScopeApproval) text = '범위 밖 변경을 확인하고 승인하세요.';
    else if (!p.manualOk) text = '사람이 확인할 항목을 체크하세요.';
    else if (c?.codexReview?.status === 'running') text = 'Codex가 변경을 검토하고 있어요. 결과를 기다리거나 지금 Commit을 승인할 수 있어요.';
    else if (c?.codexReview?.fresh && c.codexReview.findings?.length) text = `Codex 발견 사항 ${c.codexReview.findings.length}건을 확인한 뒤 Commit을 승인하세요.`;
    else text = '변경과 검증 결과를 검토한 뒤 Commit을 승인하세요.';
    button = (
      <>
        {retry && !retry.blockers.length && runOptions}
        {retry && (
          <button
            className={retry.blockers.length ? undefined : 'primary'}
            onClick={() => p.onRestart(s!.sessionId)}
            disabled={!p.idle || retry.blockers.length > 0}
            title={retry.blockers.join('\n') || '실패한 세션을 보관하고 새 Claude 세션으로 처음부터 다시 실행해요.'}
            data-testid="restart"
          >
            새 세션으로 다시 실행
          </button>
        )}
        <button className={retry ? undefined : 'primary'} onClick={p.onCommit} disabled={p.commitDisabled} data-testid="commit">
          Commit 승인
        </button>
      </>
    );
  }

  return (
    <div className="nextbar">
      <span className="arrow">→</span>
      <span data-testid="next-text">{text}</span>
      <span className="spacer" />
      {button}
    </div>
  );
}
