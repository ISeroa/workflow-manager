import type { PrTitleRule } from './prtitle.js';
// 메인 프로세스와 화면이 함께 쓰는 타입과 상수.

export type PathCategory = 'allowed' | 'outOfScope' | 'protected';

export type ThemeChoice = 'system' | 'light' | 'dark';

/** 글자 크기(px) 범위와 기본값 */
export const FONT_LIMITS = { ui: { min: 12, max: 22, def: 14 }, code: { min: 11, max: 22, def: 13 } } as const;

/** 상세 화면에서 접을 수 있는 영역 */
export type SectionId = 'def' | 'chat' | 'log' | 'diff' | 'verify' | 'review';

/** 저장소별 화면 펼침 상태 */
export interface ViewState {
  /** 펼친 WP id */
  expanded?: string[];
  /** (이전 버전) 완료 CT 숨기기. 지금은 WP별 완료 묶음(doneOpen)을 쓴다. */
  hideDone?: boolean;
  /** (이전 버전) 커밋 완료 CT 묶음 펼침. 지금은 묶음 없이 모든 CT를 파일 순서로 보여 줘 쓰지 않는다. */
  doneOpen?: string[];
  /** 목록 하단 "완료한 WP" 묶음 펼침 */
  completedOpen?: boolean;
  /** 접어 둔 상세 영역 */
  collapsed?: SectionId[];
}

/** 개인 로컬 설정 (Git에 포함하지 않음) */
export interface LocalSettings {
  theme: ThemeChoice;
  uiFontSize: number;
  codeFontSize: number;
  /** 현재 저장소의 화면 펼침 상태 */
  view?: ViewState;
  /** 사용자가 지정한 실행 파일 경로. 비어 있으면 자동 탐지 */
  claudeExe?: string;
  ghExe?: string;
  /** 현재 저장소에 지정한 Unreal 엔진 폴더 */
  ueRoot?: string;
  /** 현재 저장소에서 마지막으로 선택한 WP/CT */
  selection?: { wp?: string; ct?: string };
  /** 복원 중 해제된 항목, 손상 복구 등 한 번 보여줄 알림 */
  notices: string[];
}

export type PathKind = 'claude' | 'gh' | 'ue';

/** 진행 중인 Git 작업. kind가 null이면 없음. */
export interface GitOpState {
  /** am은 rebase-apply 폴더를 쓰는 패치 적용. rebase 외에는 앱에서 계속·취소를 지원하지 않는다. */
  kind: 'rebase' | 'am' | 'merge' | 'cherry-pick' | 'revert' | null;
  /** rebase 방식: rebase-merge(기본) 또는 rebase-apply(--apply) */
  backend?: 'merge' | 'apply';
  /** rebase 중인 브랜치 (HEAD는 분리 상태) */
  branch?: string;
  origHead?: string;
  onto?: string;
  step?: { current: number; total: number };
  /** 아직 해결되지 않은(unmerged) 파일 */
  conflicts: string[];
  /** 충돌 해결 결과 빈 Commit이 되어 멈춤 (자동 skip하지 않음) */
  emptyStop?: boolean;
  /** 사용자에게 보여 줄 처리 안내 (지원하지 않는 작업, 빈 Commit 등) */
  guide?: string;
}

/** base: 최신 base 반영, parent: Update from Parent, target: Rebase onto Target */
export type RebaseMode = 'base' | 'parent' | 'target';

/**
 * Stacked WP 상태. stacked: 선행 PR 대기, parent-updated: 선행 브랜치에 새 Commit,
 * included: 선행 변경이 대상에 들어 있음(트리 일치)이지만 선행 PR Merge는 아직 확인 못 함,
 * ready: 연결된 선행 PR이 실제 MERGED로 확인됨(Ready to Rebase),
 * conflict: Rebase 충돌, broken: Stack Anchor가 작업 브랜치의 조상이 아님, rebased: 최종 대상으로 옮김 완료
 */
export type StackState = 'stacked' | 'parent-updated' | 'included' | 'ready' | 'conflict' | 'broken' | 'rebased';

export interface StackView {
  state: StackState;
  /** 최종 대상 (예: master)과 실제 ref (예: origin/master) */
  target: string;
  targetRef: string;
  /** 임시 기반(선행) 브랜치와 현재 해시 (삭제됐으면 없음) */
  parent: string;
  parentRef?: string;
  parentHash?: string;
  anchor: string;
  /** Stack Anchor 이후의 구현 Commit 수 */
  commits: number;
  /** included·ready일 때 판단 근거 / broken일 때 이유 */
  reason?: string;
  backups: string[];
  completedAt?: string;
  /** 선행 PR (마지막 확인 값). Rebase onto Target 승인 근거 */
  parentPr?: { number?: number; url?: string; state?: string; base?: string; checkedAt?: string; note?: string; error?: string; errorAt?: string };
}

/** [Start Stacked] 확인 화면 */
export interface StackStartPlan {
  wp: string;
  branch: string;
  target: string;
  /** 선택할 수 있는 선행 브랜치 (로컬·원격) */
  candidates: string[];
  parent?: string;
  parentRef?: string;
  /** 선택한 선행 브랜치의 현재 해시 = 작업 시작 기준 Commit(Stack Anchor) */
  anchor?: string;
  /** 선행 브랜치에만 있고 대상 브랜치에는 아직 없는 Commit (선행 PR 내용) */
  parentCommits: { hash: string; subject: string }[];
  blockers: string[];
  warnings: string[];
}

export interface RebasePlan {
  wp: string;
  mode: RebaseMode;
  branch: string;
  base: string;
  baseRef: string;
  baseHash: string;
  headHash: string;
  /** base에 새로 생긴 Commit 수 */
  behind: number;
  /** 다시 쓰일(해시가 바뀔) 작업 브랜치 Commit */
  rewrite: { hash: string; subject: string }[];
  /** 원격 작업 브랜치 해시 (없으면 미Push) */
  remoteHash?: string;
  /** parent/target: git rebase --onto <baseRef> <upstream> <branch>의 upstream (Stack Anchor) */
  upstream?: string;
  blockers: string[];
  warnings: string[];
}

export interface RebaseResult {
  status: 'done' | 'conflict' | 'aborted';
  message: string;
  state?: GitOpState;
  /** 성공 시 이전/새 HEAD와 재작성 수 */
  from?: string;
  to?: string;
  rewritten?: number;
  archivedSessions?: number;
  clearedVerify?: number;
  /** 시작 전에 만든 백업 브랜치 (Stacked 작업) */
  backup?: string;
}

/** Push 방식 판단. rewrite는 Rebase로 이력이 바뀐 이미 Push한 브랜치 */
export interface PushPlan {
  mode: 'normal' | 'rewrite' | 'blocked' | 'nothing';
  branch: string;
  remote: string;
  localHash: string;
  /** 확인한 원격 브랜치 해시 (rewrite 시 force-with-lease에 명시) */
  remoteHash?: string;
  /** 원격에만 있고 덮어써질 Commit */
  replaced: { hash: string; subject: string; email: string }[];
  reasons: string[];
}

/**
 * unverified: Rebase 전에는 완료였는데 Rebase 후 branch·base 어디에서도 완료 trailer Commit을 찾지 못함 (확인 필요)
 * merged: CT 커밋 기록은 찾지 못했지만 WP의 PR Merge가 확인됨 (예: Squash 후 브랜치 삭제). 다시 실행 대상이 아니다.
 */
export type TaskState = 'done' | 'next' | 'pending' | 'running' | 'review' | 'unverified' | 'merged';

export interface VerifyItemView {
  name: string;
  kind: 'run' | 'manual';
  command?: string;
  text?: string;
}

export interface CheckResult {
  name: string;
  command: string;
  outcome: 'passed' | 'failed' | 'skipped' | 'cancelled' | 'timeout' | 'error';
  exitCode: number | null;
  durationMs: number;
  tail: string;
}

/** 검증 대상: CT id 또는 Work Package 통합 검증 */
export const PACKAGE_SCOPE = 'PR';

/** 검토한 내용과 Commit하려는 내용이 다를 때의 오류 문구 */
export const REVIEW_CHANGED = '검토 이후 변경사항이 추가되었습니다. 최신 변경사항을 확인한 후 다시 Commit해 주세요.';

/** Claude 미로그인으로 실행을 막을 때의 오류 문구 시작. 화면은 이 문구로 환경 점검을 연다. */
export const CLAUDE_LOGIN_REQUIRED = 'Claude에 로그인되어 있지 않아 실행하지 않았어요.';

export interface VerifyView {
  items: VerifyItemView[];
  results?: CheckResult[];
  /** 저장된 결과가 지금 작업 트리 상태에 대한 것인지 */
  fresh: boolean;
  /** 실행 항목이 모두 최신 상태로 통과했는지 (실행 항목이 없으면 true) */
  passed: boolean;
  at?: string;
  logFile?: string;
  /** 자동 검증을 시작하지 못했거나 결과를 인정하지 않은 이유 */
  note?: string;
}

/** Codex 코드 검토의 발견 사항. file·line은 확인할 수 있을 때만 있다. */
export interface CodexFinding {
  severity: 'high' | 'medium' | 'low';
  file?: string;
  line?: number;
  title: string;
  evidence: string;
}

/** CT 자동 코드 검토의 상태와 결과. Commit 조건에는 영향을 주지 않는다. */
export interface CodexReviewView {
  /** waiting: 앞 단계가 끝나면 시작함, skipped: 조건이 맞지 않아 시작하지 않음, done: 결과 있음(발견 사항이 없을 수도 있음), error: 검토 자체가 실패 */
  status: 'waiting' | 'skipped' | 'running' | 'done' | 'error' | 'cancelled';
  /** 지금 작업 트리와 CT 계약에 대한 검토인지 */
  fresh: boolean;
  /** 기다리거나 시작하지 않은 이유, 실패·중단한 이유 */
  reason?: string;
  summary?: string;
  findings?: CodexFinding[];
  /** 내용을 볼 수 없어 검토하지 않은 바이너리 파일 */
  binaries?: string[];
  at?: string;
  /** 결과를 받지 못했고, 같은 내용으로 다시 요청할 수 있음 */
  canRetry?: boolean;
}

export type VerifyEvent =
  | { type: 'started'; names: string[] }
  | { type: 'check-start'; index: number; name: string; command: string }
  | { type: 'output'; index: number; text: string }
  | { type: 'check-done'; index: number; result: CheckResult }
  | { type: 'done'; outcome: 'passed' | 'failed' | 'cancelled'; results: CheckResult[]; logFile: string };

export interface VerifyEventMessage {
  wp: string;
  scope: string;
  event: VerifyEvent;
}

export interface TaskView {
  id: string;
  title: string;
  goal: string;
  doneWhen: string[];
  allow: string[];
  context: string[];
  verify: VerifyItemView[];
  file: string;
  state: TaskState;
  hash?: string;
  subject?: string;
  /** 작업 브랜치에는 완료 Commit이 없고 base에 같은 WP·CT trailer Commit이 있어 완료로 본 경우 (hash는 base 쪽 Commit) */
  inBase?: boolean;
  /** state가 unverified일 때: Rebase 전 완료 근거 Commit과 Rebase 전 HEAD (복구 안내용) */
  lost?: { hash: string; origHead: string };
  /** 완료 Commit이 원격 작업 브랜치에 있는지 (원격 브랜치가 없으면 undefined) */
  pushed?: boolean;
  session?: {
    sessionId: string;
    runs: number;
    lastOutcome?: RunOutcome;
    extraAllow: string[];
    /** 실패한 세션 기록이 남아 있을 때만: [새 세션으로 다시 실행] 가능 여부. blockers가 비어 있으면 가능 (서비스가 실행 직전에 다시 검사) */
    retry?: { blockers: string[] };
    /** 이 CT에서 보관된 이전 세션 수 */
    archived?: number;
    /** 사용량 한도 초기화를 기다리는 자동 재개 예약 */
    resume?: ResumeView;
    /** 자동 재개를 예약하지 않았거나 예약을 끝낸 이유 */
    resumeNote?: string;
  };
}

/** 한도 초기화 후 자동 재개 예약 */
export interface ResumeView {
  /** 예약 id. 취소할 때 화면에서 본 예약인지 확인한다. */
  id: string;
  /** Claude가 알려 준 한도 초기화 시각과 실제로 이어갈 시각 (epoch ms) */
  resetsAt: number;
  resumeAt: number;
}

/** 이번 CT 실행에만 적용하는 선택 */
export interface RunOptions {
  /** 한도 초기화 후 같은 세션으로 자동 재개 */
  autoResume?: boolean;
  /** 자동 검증을 통과하면 Codex로 변경을 검토 (읽기 전용) */
  codexReview?: boolean;
}

/**
 * 실행이 멈춘 원인. limit: 사용량 한도 거절이고 초기화 시각을 앎 (자동 재개 가능), limit-no-reset: 초기화 시각을 모름,
 * credits: 크레딧 구매 필요, auth: 로그인 문제, session: 이어갈 세션을 찾지 못함, error: 그 밖의 오류
 */
export type RunStopReason = 'limit' | 'limit-no-reset' | 'credits' | 'auth' | 'session' | 'max-turns' | 'timeout' | 'cancelled' | 'error';

export interface RemoteView {
  hasRemote: boolean;
  remote: string;
  remoteBranch: boolean;
  /** 원격에 없는 로컬 Commit 수 */
  ahead: number;
  /** 로컬에 없는 원격 Commit 수 */
  behind: number;
  /** 원격과 로컬 이력이 갈라짐 (예: Rebase 후). 이력 덮어쓰기 Push가 필요 */
  rewriteNeeded: boolean;
}

export interface PrInfo {
  number: number;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  title: string;
}

/**
 * WP의 PR 상태 (마지막으로 확인된 값). none: 연결된 PR 없음, draft/open: Merge 대기, merged: WP 완료,
 * closed: 병합 없이 닫힘, ambiguous: 후보가 여럿이거나 WP 표시가 없어 자동 연결하지 않음
 */
export type WpPrState = 'none' | 'open' | 'draft' | 'merged' | 'closed' | 'ambiguous';

export interface WpPrView {
  state: WpPrState;
  repo?: string;
  number?: number;
  url?: string;
  title?: string;
  mergedAt?: string;
  closedAt?: string;
  /** 마지막으로 조회에 성공한 시각 */
  checkedAt?: string;
  /** 마지막 조회가 실패했으면 이유와 시각 (state는 이전 확인 값) */
  error?: string;
  errorAt?: string;
  /** ambiguous일 때 자동 연결하지 않은 이유 */
  note?: string;
  candidates?: { number: number; url: string; state: string }[];
}

/** PR Merge가 확인된 WP. 현재 브랜치에 계획 파일이 없어도 요약과 PR 링크를 보여 준다. */
export interface CompletedWp {
  id: string;
  title: string;
  branch: string;
  base: string;
  pr: WpPrView;
  /** 현재 브랜치의 .workflow에 이 WP 계획이 있는지 */
  inPlan: boolean;
}

export interface PackageView {
  id: string;
  title: string;
  description: string;
  branch: string;
  base: string;
  dirName: string;
  verify: VerifyItemView[];
  tasks: TaskView[];
  doneCount: number;
  allDone: boolean;
  isCurrentBranch: boolean;
  branchExists: boolean;
  /** 선행 브랜치 위에서 시작한 WP면 Stacked 상태 */
  stack?: StackView;
  /** 연결된 PR의 마지막 확인 상태 (연결·확인한 적이 없으면 없음) */
  pr?: WpPrView;
  /** PR Merge가 확인돼 완료된 WP */
  merged: boolean;
  /** editor-guide.yaml이 있으면 "에디터에서 할 일" (파일 순서) */
  guide?: GuideStepView[];
}

export type PieModel = 'claude' | 'codex';
export type PieNetMode = 'standalone' | 'listen_server' | 'dedicated_server';

/** PIE에서 넣어도 되는 입력. 모델은 여기 적힌 id만 고를 수 있다. */
export interface PieInput {
  id: string;
  action: string;
  value: { x?: number; y?: number; z?: number };
  holdMs: number;
}

/** editor-guide.yaml item의 pie 설정 */
export interface PieSpec {
  map: string;
  netMode: PieNetMode;
  /** 서버(또는 단독 실행) 외 클라이언트 수 */
  clients: number;
  inputs: PieInput[];
  steps: string[];
  /** 확인할 조건. on은 관찰할 쪽 (server, client1 …, standalone) */
  expect: { id: string; on: string; text: string }[];
}

/** 관찰할 수 있는 PIE 월드. 순서가 NarshaMCP의 client_id와 같다. */
export const pieSides = (s: Pick<PieSpec, 'netMode' | 'clients'>): string[] =>
  s.netMode === 'standalone' ? ['standalone'] : ['server', ...Array.from({ length: s.clients }, (_, i) => `client${i + 1}`)];

/** 앱이 실제로 수행한 PIE 도구 호출 하나 */
export interface PieEvidence {
  id: string;
  label: string;
  /** 관찰하거나 입력한 쪽. 로그처럼 나눌 수 없으면 없음 */
  side?: string;
  /** 조건의 근거로 쓸 수 있는 관찰인지 (시작·입력은 아님) */
  observe: boolean;
  ok: boolean;
  /** 기다린 조건이 맞지 않았으면 false */
  met?: boolean;
  detail: string;
  at: string;
  capture?: boolean;
}

export type PieVerdict = 'pass' | 'fail' | 'unknown';

export interface PieCondition {
  id: string;
  on: string;
  text: string;
  result: PieVerdict;
  observed?: string;
  /** 확인 불가인 이유 */
  reason?: string;
  evidence: string[];
}

/** PIE 위임 실행 한 번. 결과를 보여 주기만 하고 확인 체크나 Commit·Push 조건을 바꾸지 않는다. */
export interface PieRunView {
  id: string;
  model: PieModel;
  status: 'running' | PieVerdict | 'cancelled';
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  /** 확인하지 못했거나 멈춘 이유 */
  reason?: string;
  /** PIE를 정리하지 못했을 때 사용자가 할 일 */
  cleanup?: string;
  conditions: PieCondition[];
  evidence: PieEvidence[];
  /** 실행한 뒤 안내나 관련 작업이 바뀜 */
  stale?: boolean;
}

/** 실행 전 에디터 상태 */
export interface PieReady {
  ready: boolean;
  /** 지금 실행할 수 없는 이유 */
  reason?: string;
}

export interface UsageWindow {
  label: string;
  /** 남은 비율(%). 없으면 확인 불가 */
  remaining?: number;
  /** 초기화 시각(epoch ms). 없으면 확인 불가 */
  resetsAt?: number;
  /** 초기화 시각이 지나 예전 값을 쓸 수 없음 */
  expired?: boolean;
  /** 이 구간의 한도에 도달함 */
  limited?: boolean;
  /** 이 구간을 확인한 시각. 전체 시각(at)과 다를 때만 있음 */
  at?: number;
}

/** 모델별 사용량. 조회는 모델 요청을 보내지 않는다. */
export interface ModelUsage {
  model: PieModel;
  login: 'in' | 'out' | 'unknown';
  /** 로그인 방식이나 요금제 (계정 이름은 넣지 않는다) */
  account?: string;
  /** now: 방금 조회한 값, last: 마지막으로 확인한 값, none: 확인 불가 */
  state: 'now' | 'last' | 'none';
  limited: boolean;
  windows: UsageWindow[];
  /** 값을 조회했거나 관찰한 시각 */
  at?: number;
  /** query: 사용량 조회, event: Claude 실행 중 받은 한도 알림 */
  source?: 'query' | 'event';
  /** 최신 값을 얻지 못한 이유나 값의 범위 */
  note?: string;
}

export interface GuideItemView {
  target?: string;
  action: string;
  expected: string;
  /** 에디터 종료 → 일반 빌드 → 재실행 필요 */
  restartEditor: boolean;
  /** 사람이 확인했다고 체크함 (유효한 기록만) */
  checked: boolean;
  /** 모델에게 맡길 수 있는 PIE 설정 */
  pie?: PieSpec;
  /** 마지막 위임 실행 */
  pieRun?: PieRunView;
}

export interface GuideStepView {
  id: string;
  title: string;
  /** after: 이 CT 커밋 완료 후 / beforeCommit: 이 CT Commit 준비 단계 / beforePr: PR 생성 전 */
  after?: string;
  beforeCommit?: string;
  /** beforeCommit 대상 CT가 이미 Commit돼 더 확인할 필요가 없음 */
  passed?: boolean;
  beforePr: boolean;
  items: GuideItemView[];
  /** 확인할 시점이 됐는지 (after CT 커밋 완료, beforeCommit: 앞선 CT 완료 + 대상 CT를 실행해 Commit 준비 중, 또는 PR 전: 모든 CT 커밋 완료) */
  due: boolean;
  /** 모든 항목 확인 완료 */
  complete: boolean;
  /** 예전 확인이 무효가 된 이유 (안내 변경, 관련 CT 변경) */
  stale?: string;
  /** due && !complete일 때 막는 것 (예: CT-003 실행, PR 생성) */
  blocks?: string;
}

/**
 * 확인 체크를 저장한 뒤 서비스가 다시 계산한 그 카드의 상태.
 * completeChanged면 카드 완료 여부가 바뀌어 Commit·Push·PR 차단이 달라지므로 화면은 전체 상태를 다시 읽는다.
 */
export interface GuideCheckResult {
  step: GuideStepView;
  completeChanged: boolean;
}

/** 상단 [브랜치 변경]에서 보여 줄 로컬 브랜치와 전환 차단 사유 */
export interface BranchSwitchView {
  current: string;
  /** 로컬 브랜치. 지금 계획(.workflow)의 WP 브랜치면 그 WP id */
  branches: { name: string; wp?: string }[];
  blockers: string[];
  /** 전환을 막는 미커밋 변경 파일 */
  dirtyFiles: string[];
}

/** 이 앱이 지금 실제로 실행 중인 작업 종류 */
export type ActivityKind = 'claude' | 'verify' | 'review' | 'pie' | 'fetch' | 'commit' | 'push' | 'rebase' | 'switch' | 'pr';

/**
 * 메인 프로세스 메모리에만 있는 실행 상태. 저장하지 않으므로 앱을 다시 켜면 비어 있다
 * (저장된 "실행 중" 값을 믿지 않는다). 진행률은 근거가 없어 두지 않는다.
 */
export interface Activity {
  id: number;
  kind: ActivityKind;
  /** 예: "Claude 실행 중" */
  label: string;
  wp?: string;
  /** CT id 또는 PACKAGE_SCOPE */
  target?: string;
  /** 브랜치 이름 등 보조 정보 */
  detail?: string;
  startedAt: number;
  /** 마지막으로 출력이 온 시각. 출력이 없는 작업(Commit 등)은 비어 있다. */
  lastOutputAt?: number;
  /** 앱에서 중단을 지원하는 작업 (Claude, 검증, Codex 검토, PIE 위임) */
  cancellable: boolean;
}

export interface Snapshot {
  root: string;
  branch: string;
  head: string;
  clean: boolean;
  dirtyFiles: string[];
  /** 미커밋 변경이 모두 현재 WP의 계획 파일이면 그 WP id */
  planOnlyDirty?: string;
  errors: string[];
  mode: 'team' | 'solo';
  packages: PackageView[];
  /** PR Merge가 확인된 WP (현재 브랜치 계획에 없는 WP 포함) */
  completed: CompletedWp[];
  /** PR 상태 확인 중 */
  prChecking: boolean;
  remote?: RemoteView;
  /** 진행 중인 Git 작업 (Rebase 충돌 등) */
  gitOp?: GitOpState;
  running?: { wp: string; ct: string };
  verifying?: { wp: string; scope: string };
  /** 지금 앱이 실행 중인 작업 (메모리 기준) */
  activities: Activity[];
  claudeExe?: string;
  claudeError?: string;
  ghExe?: string;
}

export type RunOutcome = 'success' | 'error' | 'cancelled' | 'timeout';

export interface Denial {
  tool: string;
  path?: string;
  detail: string;
  /** 'protected' | 'outOfScope' 는 경로 편집 거부, 'unsupported' 는 앱이 허용하지 않는 도구 */
  kind: PathCategory | 'unsupported';
}

export type RunEvent =
  | { type: 'started'; sessionId: string; resume: boolean; prompt: string; /** 한도 초기화 후 자동 재개 */ auto?: boolean }
  | { type: 'init'; model?: string }
  | { type: 'tool'; name: string; target: string }
  | { type: 'tool-error'; name: string; message: string }
  | { type: 'text'; text: string }
  | { type: 'stderr'; text: string }
  | {
      type: 'done';
      outcome: RunOutcome;
      exitCode: number | null;
      message?: string;
      /** 성공이 아닐 때 멈춘 원인 */
      reason?: RunStopReason;
      /** reason이 limit일 때 한도 초기화 시각 (epoch ms) */
      resetsAt?: number;
      resultText?: string;
      numTurns?: number;
      costUsd?: number;
      denials: Denial[];
      logFile: string;
    };

export interface RunEventMessage {
  wp: string;
  ct: string;
  event: RunEvent;
  /** 메인 프로세스에서 매긴 순번. 별도 창이 버퍼와 실시간 이벤트를 중복 없이 합치는 데 쓴다. */
  seq: number;
}

/** 읽기 전용 별도 창 종류 */
export type ViewerKind = 'log' | 'diff';

export interface ChangedFile {
  path: string;
  origPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  category: PathCategory;
  /** 범위 밖이었지만 사용자가 이 CT에 허용한 경로 */
  extraAllowed: boolean;
  binary: boolean;
  diff: string;
  /** 내용 버전. 같은 경로라도 내용이 바뀌면 달라진다. */
  version: string;
}

export interface ChangesView {
  root: string;
  branch: string;
  head: string;
  /** 커밋하지 않은 변경이 있는지 (Snapshot.clean과 같은 기준) */
  dirty: boolean;
  /**
   * 이 목록이 나타내는 작업 트리 내용의 지문. 확인 체크와 Commit 요청을 이 내용에 묶는다.
   * 읽는 동안 파일이 계속 바뀌어 확정하지 못했으면 빈 문자열 (Commit할 수 없음).
   */
  fingerprint: string;
  files: ChangedFile[];
  blockers: string[];
  needsOutOfScopeApproval: boolean;
  /** 사람이 직접 바꾼 보호 경로 파일 (Claude는 보호 경로를 편집할 수 없다). 확인 체크 후 포함한다. */
  protectedFiles: string[];
  needsBinaryAck: boolean;
  verify: VerifyView;
  /** 이 실행에서 Codex 자동 검토를 골랐거나 남은 검토 결과가 있을 때만 */
  codexReview?: CodexReviewView;
  commitSubject: string;
  commitTrailers: string[];
}

export interface CommitRequest {
  /** 마지막으로 검토한 ChangesView.fingerprint. 지금 내용과 다르면 Commit하지 않는다. */
  reviewed: string;
  subject: string;
  approveOutOfScope: boolean;
  /** 보호 경로 변경을 사람이 직접 했다고 확인 */
  approveProtected: boolean;
  ackBinary: boolean;
  /** 사람이 확인한 manual 검증 항목 이름 */
  manualChecked: string[];
}

export interface ReviseRequest {
  text: string;
  attachFailureLog: boolean;
  /** 이번 CT에 추가로 허용할 범위 밖 경로 */
  allowPaths: string[];
}

/** 사용자가 추가 작업으로 보낸 내용 (앱이 만든 전체 프롬프트가 아님) */
export interface RunRequest {
  text: string;
  /** 실패 로그를 첨부한 검증 이름 */
  attachedCheck?: string;
  allowPaths: string[];
  /** 사용자의 요청이 아니라 한도 초기화 후 앱이 자동으로 이어간 실행 */
  auto?: boolean;
}

/** 작업 대화의 실행 한 번: 요청과 Claude의 결과 */
export interface ConversationTurn {
  id: string;
  /** start: 최초 실행, followup: 같은 세션의 추가 작업 */
  kind: 'start' | 'followup';
  startedAt: string;
  endedAt?: string;
  /** 추가 작업 요청. 요청을 기록하지 않던 이전 버전의 실행이면 없다. */
  request?: RunRequest;
  running?: boolean;
  /** 끝난 기록이 없으면 비어 있다 (앱이 도중에 종료됨 등). */
  outcome?: RunOutcome;
  /** Claude의 최종 응답 */
  response?: string;
  /** 최종 응답이 아니라 끝나기 전에 받은 마지막 응답 */
  partial?: boolean;
  /** 실패·중단 이유 */
  message?: string;
  numTurns?: number;
  costUsd?: number;
}

export interface ConversationSession {
  sessionId: string;
  /** current: 이어서 작업할 수 있는 세션, archived: 새 세션 재실행·Rebase 등으로 보관됨, closed: Commit 등으로 끝난 세션 */
  status: 'current' | 'archived' | 'closed';
  turns: ConversationTurn[];
}

export interface PrView {
  ready: boolean;
  blockers: string[];
  verify: VerifyView;
  existing: PrInfo | null;
  ghError?: string;
  /** PR을 만들 GitHub 저장소 (owner/name) */
  repo?: string;
  title: string;
  body: string;
  base: string;
  branch: string;
  /** 대상 저장소의 PR 제목 규칙 (project.yaml pr_title). 없으면 미설정 */
  titleRule?: PrTitleRule;
  /** 제목 초안에 대한 안내 (규칙 미설정, type 미정 등) */
  titleNote?: string;
  /** 규칙이 미설정일 때 대상 저장소에서 찾은 참고 단서 (자동으로 적용하지 않음) */
  titleHints: string[];
}

export interface PrRequest {
  title: string;
  body: string;
  draft: boolean;
  manualChecked: string[];
}

/** 환경 점검 항목을 앱 안에서 해결하는 동작 */
export type FixAction =
  | { kind: 'winget'; tool: 'git' | 'gh' | 'claude' | 'node' }
  | { kind: 'login'; tool: 'claude' | 'gh' | 'codex' }
  | { kind: 'git-identity'; name?: string; email?: string };

export interface FixResult {
  ok: boolean;
  message: string;
  output?: string;
}

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  fix?: string;
  /** 버튼으로 바로 해결할 수 있으면 그 동작과 버튼 이름 */
  action?: { label: string; action: FixAction };
  /** 버튼 대신 열 수 있는 안내 링크 */
  link?: { label: string; url: string };
  /** 경로를 직접 지정할 수 있는 항목 */
  pathKind?: PathKind;
  /** 개인 지정 경로를 쓰는 중이면 그 경로 */
  pathCustom?: string;
}

/** Codex CLI 설치·로그인 상태 */
export interface CodexStatus {
  exe?: string;
  loggedIn: boolean;
  /** 로그인 방식과 요금제 (계정 이름은 넣지 않는다) */
  account?: string;
  /** 설계에 쓸 모델 */
  model?: string;
  /** 설정된 모델을 쓸 수 없는 이유와 해결 방법 */
  modelError?: string;
  error?: string;
}

/** 설계 대화 한 줄. note는 앱이 남긴 안내 (취소, 오류 등) */
export interface DesignMessage {
  role: 'user' | 'codex' | 'note';
  text: string;
  at: string;
  /** 이 응답으로 초안이 만들어지거나 바뀜 */
  planned?: boolean;
  error?: boolean;
}

/** 실패한 등록 시도. 브랜치가 만들어졌는지와 재시도에 필요한 값 */
export interface DraftAttempt {
  branch: string;
  base: string;
  baseHash: string;
  /** 이 시도가 로컬 브랜치를 만들었음 */
  created: boolean;
  error: string;
  at: string;
}

export interface DesignSummary {
  id: string;
  wp: string;
  title: string;
  updatedAt: string;
  running: boolean;
  hasPlan: boolean;
}

/** 앱에 보관 중인 WP 초안. 등록 전에는 저장소에 아무것도 쓰지 않는다. */
export interface DesignDraft {
  id: string;
  title: string;
  /** 초안 내용이 바뀔 때마다 늘어난다 */
  rev: number;
  wp: string;
  branch: string;
  base: string;
  messages: DesignMessage[];
  /** WP 폴더 기준 경로 → 내용 */
  files: Record<string, string>;
  running: boolean;
  /** 응답 중인 내용과 지금 하는 일 */
  partial?: string;
  activity?: string;
  /** 응답을 받기 전에 앱이 끝남 */
  interrupted?: boolean;
  attempt?: DraftAttempt;
}

export interface DesignEdit {
  /** 화면에서 본 초안 (그 사이 바뀌면 거부) */
  rev: number;
  file?: { name: string; text: string };
  wp?: string;
  branch?: string;
  base?: string;
}

/** 등록 전 검사 결과 */
export interface DesignCheck {
  rev: number;
  base: string;
  /** 새 브랜치를 만들 기준 (예: origin/master)과 Commit */
  baseRef?: string;
  baseHash?: string;
  /** 고를 수 있는 기준 브랜치 */
  bases: string[];
  /** 초안을 고쳐야 하는 문제 */
  errors: string[];
  warnings: string[];
  /** 저장소 상태 때문에 지금 등록할 수 없는 이유 */
  blockers: string[];
  /** 지난 시도에서 만든 브랜치에 이어서 등록함 */
  retry?: boolean;
}

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string };

export interface WfApi {
  openRepo(path?: string): Promise<IpcResult<Snapshot | null>>;
  snapshot(): Promise<IpcResult<Snapshot | null>>;
  startPackage(wp: string): Promise<IpcResult<{ message: string }>>;
  branches(): Promise<IpcResult<BranchSwitchView>>;
  switchBranch(name: string): Promise<IpcResult<{ message: string }>>;
  commitPlan(wp: string): Promise<IpcResult<{ hash: string }>>;
  start(wp: string, ct: string, opts?: RunOptions): Promise<IpcResult<null>>;
  /** 실패한 세션을 보관하고 새 세션으로 다시 실행. expectedSessionId: 화면에서 본 세션 (그 사이 바뀌면 거부) */
  restart(wp: string, ct: string, expectedSessionId: string, opts?: RunOptions): Promise<IpcResult<null>>;
  /** 한도 초기화 후 자동 재개 예약을 취소한다. 수정한 파일·세션·로그는 그대로 둔다. */
  cancelResume(wp: string, ct: string, id: string): Promise<IpcResult<null>>;
  revise(wp: string, ct: string, req: ReviseRequest): Promise<IpcResult<null>>;
  cancel(): Promise<IpcResult<null>>;
  changes(wp: string, ct: string): Promise<IpcResult<ChangesView>>;
  verify(wp: string, scope: string): Promise<IpcResult<null>>;
  cancelVerify(): Promise<IpcResult<null>>;
  /** 결과를 받지 못한 검토를 같은 내용으로 다시 요청한다. */
  retryCodexReview(wp: string, ct: string): Promise<IpcResult<null>>;
  cancelCodexReview(): Promise<IpcResult<null>>;
  commit(wp: string, ct: string, req: CommitRequest): Promise<IpcResult<{ hash: string }>>;
  fetch(): Promise<IpcResult<null>>;
  push(wp: string): Promise<IpcResult<{ output: string }>>;
  prView(wp: string): Promise<IpcResult<PrView>>;
  pushPlan(wp: string): Promise<IpcResult<PushPlan>>;
  /** confirmPersonal: 다른 팀원이 쓰거나 기반으로 작업하지 않는 개인 브랜치라는 사용자 확인 */
  pushRewrite(wp: string, expectedRemoteHash: string, confirmPersonal: boolean): Promise<IpcResult<{ output: string }>>;
  rebasePlan(wp: string, mode?: RebaseMode): Promise<IpcResult<RebasePlan>>;
  rebaseStart(wp: string, expected: { headHash: string; baseHash: string; upstream?: string }, mode?: RebaseMode): Promise<IpcResult<RebaseResult>>;
  stackStartPlan(wp: string, parent?: string): Promise<IpcResult<StackStartPlan>>;
  startStacked(wp: string, parent: string, expectedAnchor: string): Promise<IpcResult<{ message: string }>>;
  rebaseContinue(): Promise<IpcResult<RebaseResult>>;
  rebaseAbort(): Promise<IpcResult<RebaseResult>>;
  createPr(wp: string, req: PrRequest): Promise<IpcResult<{ url: string }>>;
  openExternal(url: string): Promise<IpcResult<null>>;
  doctor(): Promise<IpcResult<DoctorCheck[]>>;
  settings(): Promise<IpcResult<LocalSettings>>;
  setTheme(theme: ThemeChoice): Promise<IpcResult<LocalSettings>>;
  setFonts(fonts: { ui?: number; code?: number }): Promise<IpcResult<LocalSettings>>;
  saveSelection(sel: { wp?: string; ct?: string } | null): Promise<IpcResult<null>>;
  saveView(view: ViewState): Promise<IpcResult<null>>;
  /** "에디터에서 할 일" 항목 확인 체크 (사람의 확인 기록일 뿐 다른 단계를 통과 처리하지 않음) */
  checkGuide(wp: string, step: string, index: number, checked: boolean): Promise<IpcResult<GuideCheckResult>>;
  /** 모델 사용량 조회. 모델 요청을 보내지 않는다. */
  modelUsage(model: PieModel): Promise<IpcResult<ModelUsage>>;
  /** PIE를 맡길 수 있는 에디터 상태인지 확인한다. 에디터는 바꾸지 않는다. */
  pieCheck(wp: string, step: string, index: number): Promise<IpcResult<PieReady>>;
  /** 고른 모델 하나로 PIE 항목을 실행한다. 시작하면 바로 돌아오고 끝나면 onPieChange로 알린다. */
  pieStart(wp: string, step: string, index: number, model: PieModel): Promise<IpcResult<null>>;
  pieCancel(): Promise<IpcResult<null>>;
  /** 위임 실행에서 저장한 캡처 (data URL) */
  pieCapture(wp: string, step: string, index: number, evidence: string): Promise<IpcResult<string>>;
  onPieChange(cb: () => void): () => void;
  /** 텍스트를 클립보드에 복사 (대상 경로 복사) */
  copyText(text: string): Promise<IpcResult<null>>;
  /** 연결된 PR 상태를 GitHub에서 다시 확인한다 (중복 호출은 하나로 합친다) */
  checkPrs(): Promise<IpcResult<{ checked: number; errors: number }>>;
  pickPath(kind: PathKind): Promise<IpcResult<LocalSettings>>;
  clearPath(kind: PathKind): Promise<IpcResult<LocalSettings>>;
  fix(action: FixAction): Promise<IpcResult<FixResult>>;
  codexStatus(): Promise<IpcResult<CodexStatus>>;
  designList(): Promise<IpcResult<DesignSummary[]>>;
  designCreate(): Promise<IpcResult<DesignDraft>>;
  designOpen(id: string): Promise<IpcResult<DesignDraft>>;
  designDelete(id: string): Promise<IpcResult<null>>;
  designSend(id: string, text: string): Promise<IpcResult<DesignDraft>>;
  designCancel(id: string): Promise<IpcResult<null>>;
  designEdit(id: string, edit: DesignEdit): Promise<IpcResult<DesignDraft>>;
  /** 초안과 저장소 상태를 검사한다. 저장소에는 아무것도 쓰지 않는다. */
  designCheck(id: string): Promise<IpcResult<DesignCheck>>;
  /** 확인한 초안(rev)과 기준 Commit으로 새 브랜치를 만들고 WP를 기록한다. */
  designRegister(id: string, expected: { rev: number; baseHash: string }): Promise<IpcResult<{ wp: string; message: string }>>;
  /** 초안의 대화·내용이 바뀌었을 때 */
  onDesignChange(cb: (id: string) => void): () => void;
  onRunEvent(cb: (msg: RunEventMessage) => void): () => void;
  onVerifyEvent(cb: (msg: VerifyEventMessage) => void): () => void;
  onActivity(cb: (list: Activity[]) => void): () => void;
  /** 자동 재개 예약이 생기거나, 실행으로 바뀌거나, 끝났을 때 */
  onResumeChange(cb: () => void): () => void;
  /** 이번 앱 실행에서 메인 프로세스가 받아 둔 CT 실행 로그 (별도 창·새로고침 복원용) */
  runLog(wp: string, ct: string): Promise<IpcResult<RunEventMessage[]>>;
  /** CT의 작업 대화 (세션별, 시간순). 세션 로그 파일에서 복원하므로 앱을 다시 켜도 남는다. */
  conversation(wp: string, ct: string): Promise<IpcResult<ConversationSession[]>>;
  /** 읽기 전용 별도 창 열기 (본창에서만) */
  openViewer(kind: ViewerKind, wp: string, ct: string): Promise<IpcResult<null>>;
  /** 테마·글자 설정이 바뀌면 모든 창에 알린다 */
  onSettings(cb: (st: LocalSettings) => void): () => void;
}
