import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLAUDE_LOGIN_REQUIRED,
  PACKAGE_SCOPE,
  REVIEW_CHANGED,
  type Activity,
  type ActivityKind,
  type BranchSwitchView,
  type ChangedFile,
  type ChangesView,
  type CodexReviewView,
  type ConversationSession,
  type DesignCheck,
  type DesignDraft,
  type CompletedWp,
  type GuideCheckResult,
  type GuideStepView,
  type CommitRequest,
  type GitOpState,
  type ModelUsage,
  type PackageView,
  type PieModel,
  type PieReady,
  type PieRunView,
  type PushPlan,
  type RebaseMode,
  type RebasePlan,
  type RebaseResult,
  type PrRequest,
  type PrView,
  type RemoteView,
  type ReviseRequest,
  type RunEvent,
  type RunEventMessage,
  type RunOptions,
  type RunRequest,
  type RunStopReason,
  type Snapshot,
  type StackStartPlan,
  type StackView,
  type TaskView,
  type VerifyEvent,
  type VerifyEventMessage,
  type VerifyView,
} from '../shared/types.js';
import { ClaudeRun, claudeAuthStatus, claudeUsage, resolveClaudeExe } from './claude.js';
import { readSessionLog } from './conversation.js';
import { DesignManager } from './design.js';
import { checkDraftFiles, packageFields, writeDraftFiles, type DraftRecord } from './drafts.js';
import { findPr, gh, githubRepoFromUrl, listPrsForHead, resolveGh, viewPr, type PrDetail } from './gh.js';
import { pickLinked, toPrView, withDetail } from './prlink.js';
import { currentBranch, git, gitOk, headHash, refExists, status, type StatusEntry } from './git.js';
import { ALWAYS_PROTECTED, hasBinaryExtension, looksBinary, makeClassifier, normalizePath } from './guard.js';
import { repoKey } from './personal.js';
import { buildResumePrompt, buildRevisePrompt, buildTaskPrompt, SYSTEM_RULES } from './prompt.js';
import { buildReviewInput, parseReview, REVIEW_INSTRUCTIONS, REVIEW_SCHEMA } from './review.js';
import { baseTrailerDone, deriveDone, resolveBaseRef, trailerCommits, TRAILER_PACKAGE, TRAILER_TASK, type DoneInfo } from './status.js';
import { checkPrTitle, suggestPrTitle } from '../shared/prtitle.js';
import { anchorMergedInto, backupBranchName, resolveParentRef } from './stack.js';
import { LocalStore, type CodexReviewRecord, type ParentPrRecord, type PieRunRecord, type PrLinkRecord, type ResumeWait, type SessionRecord, type StackRecord } from './store.js';
import { commitsIn, gitOpState, isAncestor, patchEquivalent, pushWithLease, revParse, runRebase } from './rebase.js';
import { claudePieArgs, lockEditor, PIE_INSTRUCTIONS, PIE_SERVER, PieHost, piePrompt, PieSession } from './pie.js';
import { accountKey, claudeEventUsage, claudeQueryUsage, codexUsage, mergeUsage, usageView } from './usage.js';
import { detectUnreal } from './unreal.js';
import { treeFingerprint, treeState, VerifyRun, type TreeState } from './verify.js';
import { loadWorkflow, type GuideStep, type PackageDef, type TaskDef, type VerifyItem, type Workflow } from './workflow.js';

/** 사용자에게 그대로 보여줄 수 있는 오류 */
export class UserError extends Error {}
/** 잠시 뒤 다시 하면 될 수 있는 오류. 자동 재개는 예약을 끝내지 않고 미룬다. */
class RetryableError extends UserError {}

const PIE_BUSY = '이미 진행 중인 PIE 위임이 있어요. 끝나거나 취소한 뒤 다시 맡기세요.';

/** Codex에 검토 요청을 보내지 않고 멈춤. 검토 실패와 구분해 이유만 보여 준다. */
class ReviewSkipped extends Error {}
const CODEX_AGAIN = '검증을 다시 실행해 통과하면 검토해요.';
const CODEX_STALE = `검증을 통과한 뒤 파일·브랜치·작업 정의가 바뀌어 Codex에 요청하지 않았어요. ${CODEX_AGAIN}`;
const CODEX_TAKEN = '다른 앱 창에서 이 변경의 검토를 이미 요청해 여기서는 요청하지 않았어요. 결과는 그 창에서 확인하세요.';

const MAX_DIFF_CHARS = 200_000;
const PROJECT_FILE = '.workflow/project.yaml';
const FAILURE_LOG_LINES = 80;
/** 초기화 시각 직후에는 아직 거절될 수 있어 조금 더 기다린다. */
const resumeMarginMs = () => Number(process.env.WF_RESUME_MARGIN_MS ?? 15_000);
/** 이보다 먼 초기화 시각은 잘못된 값으로 본다 (가장 긴 한도도 주 단위다). */
const RESUME_MAX_WAIT_MS = 60 * 86_400_000;
/** 절전이나 시계 변경 뒤에도 늦지 않게 예약을 다시 확인하는 최대 간격 */
const RESUME_POLL_MS = 30_000;
/** 일시적인 확인 실패나 PC 시계 차이로 다시 시도할 간격. 다 쓰면 예약을 끝낸다. */
const RESUME_RETRY_STEPS = [1, 2, 5, 10, 15];
const resumeRetryMs = (n: number) => RESUME_RETRY_STEPS[n] * Number(process.env.WF_RESUME_RETRY_MS ?? 60_000);
/** 방금 지난 초기화 시각으로 볼 범위. 이보다 오래됐으면 잘못된 값으로 본다. */
const RESUME_PAST_MS = 60 * 60_000;

/** 자동 재개를 선택했지만 예약하지 않은 이유. 성공과 사용자 중단은 따로 알리지 않는다. */
const NO_RESUME_REASON: Partial<Record<RunStopReason, string>> = {
  'limit-no-reset': '사용량 한도에 걸렸지만 초기화 시각을 받지 못했어요',
  credits: '사용량 한도에 걸렸고 이어가려면 크레딧이 필요해요',
  auth: 'Claude 로그인 문제로 멈췄어요. [환경 점검]에서 로그인을 확인하세요',
  session: 'Claude가 이어갈 세션을 찾지 못했어요',
  'max-turns': '최대 턴 수를 넘겨 멈췄어요',
  timeout: '제한 시간을 넘겨 멈췄어요',
  error: '한도가 아닌 오류로 멈췄어요',
};
const MANUAL_NEXT = '수정한 파일과 로그는 그대로 있어요. 변경을 검토한 뒤 [추가 작업]이나 [새 세션으로 다시 실행]으로 이어가세요.';

/** 선행 PR이 실제 MERGED이고 기록된 선행 브랜치·최종 대상과 맞게 확인된 상태인지 (마지막 확인 값 기준) */
const parentPrConfirmed = (rec: StackRecord) =>
  !!rec.parentPr?.number && rec.parentPr.state === 'MERGED' && rec.parentPr.head === rec.parent && rec.parentPr.base === rec.target;

/**
 * PR 제목 규칙이 정해지지 않았을 때 보여 줄 참고 단서. 규칙을 해석하거나 자동으로 적용하지 않는다.
 * - commitlint·commitizen 설정 파일이 있는지
 * - base의 최근 Commit 제목 중 Conventional 형식 비율 (앱이 만든 CT·wf Commit은 제외)
 */
async function prTitleHints(root: string, baseRef: string): Promise<string[]> {
  const hints: string[] = [];
  const files = ['commitlint.config.js', 'commitlint.config.cjs', 'commitlint.config.mjs', 'commitlint.config.ts', '.commitlintrc', '.commitlintrc.json', '.commitlintrc.yml', '.commitlintrc.yaml', '.commitlintrc.js', '.czrc', '.cz.toml'];
  const found = files.filter((f) => fs.existsSync(path.join(root, f)));
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { commitlint?: unknown; config?: { commitizen?: unknown } };
    if (pj.commitlint) found.push('package.json의 commitlint');
    if (pj.config?.commitizen) found.push('package.json의 config.commitizen');
  } catch {
    /* package.json이 없거나 읽을 수 없음 */
  }
  if (found.length) hints.push(`커밋 규칙 설정이 있어요: ${found.join(', ')}. 내용을 확인해 project.yaml pr_title을 정하세요.`);
  const r = await git(root, ['log', '-30', '--format=%s', baseRef]);
  const subjects = r.code === 0 ? r.stdout.split(/\r?\n/).filter((x) => x && !/^CT-\d{3}: /.test(x) && !/^wf: /.test(x)) : [];
  if (subjects.length) {
    const conv = subjects.filter((x) => /^[a-z]+(\([^()\s]+\))?!?: \S/.test(x)).length;
    hints.push(`${baseRef}의 최근 Commit ${subjects.length}개 중 ${conv}개가 Conventional Commits 형식이에요 (참고용).`);
  }
  return hints;
}

/** 확인되지 않은 에디터 안내로 막을 때의 문구 */
const guideBlockText = (st: GuideStepView, what: string) =>
  `에디터에서 할 일 ${st.id} "${st.title}"(${st.after ? `${st.after} 커밋 후` : st.beforeCommit ? `${st.beforeCommit} Commit 전` : 'PR 생성 전'})을 확인해야 ${what}. 앱의 [에디터에서 할 일 보기]에서 항목을 확인하세요.${st.stale ? ` (${st.stale})` : ''}`;

/** refs/remotes/origin/x → origin/x, refs/heads/x → x */
const shortRef = (ref: string) => ref.replace(/^refs\/(remotes|heads)\//, '');

/**
 * 화면과 테스트가 공통으로 쓰는 워크플로 동작.
 * 'run-event'로 Claude 실행 과정을, 'verify-event'로 검증 과정을 내보낸다.
 */
export class WorkflowService extends EventEmitter {
  private root?: string;
  private wf?: Workflow;
  private active?: { wp: string; ct: string; sessionId: string; run: ClaudeRun };
  /** 자동 재개 예약을 다시 확인할 타이머 */
  private resumeTimer?: NodeJS.Timeout;
  private resuming = false;
  private disposed = false;
  /** 다른 앱 프로세스가 먼저 실행한 예약. 저장된 상태를 덮어쓰지 않고 이 창에서만 끝난 것으로 본다. */
  private takenWaits = new Set<string>();
  /** 마지막 실행의 로그가 파일에 모두 쓰일 때까지 (작업 대화가 마지막 응답을 빠뜨리지 않게) */
  private logClosed: Promise<void> = Promise.resolve();
  private verifying?: { wp: string; scope: string; run: VerifyRun };
  /** 진행 중인 Codex 코드 검토. 읽기만 하므로 다른 작업을 막지 않는다. */
  private reviewing?: { root: string; wp: string; ct: string; id: string; abort: AbortController; actId?: number; sent?: boolean };
  /** 진행 중인 PIE 위임. 작업 트리를 바꾸지 않으므로 다른 작업을 막지 않는다. */
  private pieRun?: { root: string; id: string; abort: AbortController; why?: string; cancelled?: boolean; done: Promise<void> };
  private claudeExe?: string;
  private claudeError?: string;
  /** 마지막으로 확인한 Claude 계정 (해시). 실행 중 받은 한도 알림이 어느 계정의 값인지 남긴다. */
  private claudeAccount?: string;

  /** 앱 안의 WP 설계 (Codex 대화와 초안). 저장소에 쓰는 일은 registerDraft만 한다. */
  readonly design: DesignManager;

  constructor(readonly store: LocalStore) {
    super();
    this.design = new DesignManager(store.dir);
  }

  get repoRoot(): string | undefined {
    return this.root;
  }

  /** 프로그램을 설치한 뒤 실행 파일 위치를 다시 찾게 한다. */
  resetTools() {
    this.claudeExe = undefined;
    this.claudeError = undefined;
  }

  // ───────────────────────── 실행 상태 ─────────────────────────
  // 앱이 지금 실제로 실행 중인 작업. 메모리에만 두고 저장하지 않는다 (재실행 후 남은 "실행 중"을 믿지 않기 위해).

  private acts = new Map<number, Activity>();
  private actSeq = 0;
  private actTimer?: NodeJS.Timeout;
  private actEmittedAt = 0;
  /** 진행 중인 Git 변경 작업 (Commit·Push·Rebase 등). 동시에 하나만 허용한다. */
  private gitBusy?: string;
  /** Claude 실행 직전 검사(로그인 확인 등) 중 */
  private preparing = false;

  // 이번 실행에서 받은 CT별 Claude 실행 로그. 여러 창이 같은 내용을 보도록 메인 프로세스에 둔다.
  private runLogs = new Map<string, RunEventMessage[]>();
  private runSeq = 0;
  private static readonly RUN_LOG_MAX = 5000;

  runLog(wp: string, ct: string): RunEventMessage[] {
    return [...(this.runLogs.get(`${wp}/${ct}`) ?? [])];
  }

  get activities(): Activity[] {
    return [...this.acts.values()].map((a) => ({ ...a }));
  }

  private emitActivity() {
    if (this.actTimer) clearTimeout(this.actTimer);
    this.actTimer = undefined;
    this.actEmittedAt = Date.now();
    this.emit('activity', this.activities);
  }

  private beginActivity(a: Omit<Activity, 'id' | 'startedAt'>): number {
    const id = ++this.actSeq;
    this.acts.set(id, { ...a, id, startedAt: Date.now() });
    this.emitActivity();
    return id;
  }

  private endActivity(id: number) {
    if (this.acts.delete(id)) this.emitActivity();
  }

  /** 출력이 올 때마다 기록하되, 화면 알림은 1초에 한 번으로 줄인다. */
  private touchActivity(id: number) {
    const a = this.acts.get(id);
    if (!a) return;
    a.lastOutputAt = Date.now();
    const wait = 1000 - (Date.now() - this.actEmittedAt);
    if (wait <= 0) this.emitActivity();
    else this.actTimer ??= setTimeout(() => this.emitActivity(), wait);
  }

  /** Git 변경 작업을 실행 상태에 올리고, 다른 Git 변경 작업과 겹치지 않게 한다. */
  private async gitTask<T>(kind: ActivityKind, label: string, info: { wp?: string; target?: string; detail?: string }, fn: () => Promise<T>): Promise<T> {
    if (this.gitBusy) throw new UserError(`다른 Git 작업(${this.gitBusy})이 진행 중이에요. 끝난 뒤 다시 시도하세요.`);
    // 앞선 검사를 하는 사이에 자동 재개나 검증이 시작됐으면 작업 트리·HEAD를 바꾸지 않는다.
    if (kind === 'commit' || kind === 'switch' || kind === 'rebase') this.requireIdle();
    if (kind === 'switch' || kind === 'rebase') this.stopReview('브랜치나 이력을 바꾸는 작업을 시작해 검토를 중단했어요.');
    this.gitBusy = label;
    const id = this.beginActivity({ kind, label, ...info, cancellable: false });
    try {
      if (kind === 'switch' || kind === 'rebase') await this.stopPie('브랜치나 이력을 바꾸는 작업을 시작해 PIE 위임을 멈췄어요.');
      return await fn();
    } finally {
      this.gitBusy = undefined;
      this.endActivity(id);
    }
  }

  private busy(): string | null {
    if (this.active) return 'Claude가 실행 중이에요.';
    if (this.preparing) return 'Claude 실행을 준비 중이에요.';
    if (this.verifying) return '검증이 실행 중이에요.';
    if (this.gitBusy) return `${this.gitBusy}이에요.`;
    return null;
  }

  /** 진행 중인 Git 작업(충돌 중 Rebase 등)이 있으면 일반 작업을 막는다. */
  private async requireNoGitOp(root: string) {
    const op = await gitOpState(root);
    if (!op.kind) return;
    if (op.kind === 'rebase') {
      throw new UserError(
        op.emptyStop
          ? `Rebase가 빈 Commit에서 멈춰 있어요. ${op.guide}`
          : 'Rebase가 진행 중이에요. 충돌을 해결하고 [계속]하거나 [Rebase 취소]한 뒤 다시 시도하세요.',
      );
    }
    throw new UserError(op.guide ?? `진행 중인 Git ${op.kind} 작업이 있어요. 터미널에서 마무리(또는 --abort)한 뒤 다시 시도하세요.`);
  }

  private requireIdle() {
    const b = this.busy();
    if (b) throw new UserError(b);
  }

  async openRepo(dir: string): Promise<Snapshot> {
    this.requireIdle();
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new UserError(`폴더가 없어요: ${dir}`);
    const r = await git(dir, ['rev-parse', '--show-toplevel']);
    if (/ENOENT/.test(r.stderr)) throw new UserError('Git이 설치되어 있지 않아요. 환경 점검에서 Git을 설치하세요.');
    if (r.code !== 0) throw new UserError(`Git 저장소가 아니에요: ${dir}`);
    const next = path.resolve(r.stdout.trim());
    // 확인하는 사이에 자동 재개 등이 시작됐으면 저장소를 바꾸지 않는다.
    this.requireIdle();
    if (next !== this.root) {
      await this.stopPie('다른 저장소를 열어 PIE 위임을 멈췄어요.');
      this.requireIdle();
    }
    // 다른 저장소의 로그가 섞이지 않게 저장소가 바뀌면 로그 버퍼를 비운다.
    if (next !== this.root) {
      this.runLogs.clear();
      this.stopReview('다른 저장소를 열어 검토를 중단했어요.');
    }
    this.root = next;
    this.store.lastRepo = this.root;
    const snap = await this.snapshot();
    // 앱을 닫아 둔 사이 시각이 지난 예약도 여기서 이어간다.
    this.armResume();
    return snap;
  }

  private requireRoot(): string {
    if (!this.root) throw new UserError('먼저 저장소를 선택하세요.');
    return this.root;
  }

  private reload(): Workflow {
    this.wf = loadWorkflow(this.requireRoot());
    return this.wf;
  }

  private pkgOf(wp: string): PackageDef {
    const pkg = (this.wf ?? this.reload()).packages.find((p) => p.id === wp);
    if (!pkg) throw new UserError(`${wp} 정의를 찾지 못했어요.`);
    return pkg;
  }

  private find(wp: string, ct: string): { pkg: PackageDef; task: TaskDef } {
    const pkg = this.pkgOf(wp);
    const task = pkg.tasks.find((t) => t.id === ct);
    if (!task) throw new UserError(`${wp}/${ct} 작업 정의를 찾지 못했어요.`);
    return { pkg, task };
  }

  private protectedFor(pkg: PackageDef): string[] {
    return [...ALWAYS_PROTECTED, ...this.wf!.project.protected, ...pkg.protected];
  }

  private allowFor(root: string, pkg: PackageDef, task: TaskDef): string[] {
    const extra = this.store.getSession(root, pkg.id, task.id)?.extraAllow ?? [];
    return [...task.allow, ...extra];
  }

  // ───────────────────────── 상태 ─────────────────────────

  async remoteView(root: string, branch: string): Promise<RemoteView> {
    const remote = this.wf!.project.remote;
    const hasRemote = (await git(root, ['remote', 'get-url', remote])).code === 0;
    const remoteRef = `refs/remotes/${remote}/${branch}`;
    const remoteBranch = hasRemote && (await refExists(root, remoteRef));
    let ahead = 0;
    let behind = 0;
    let rewriteNeeded = false;
    if (await refExists(root, `refs/heads/${branch}`)) {
      // 원격 브랜치가 로컬 이력에 없으면(예: Rebase 후) 일반 Push가 아니라 이력 덮어쓰기 Push가 필요하다.
      if (remoteBranch) rewriteNeeded = !(await isAncestor(root, remoteRef, `refs/heads/${branch}`)) && !(await isAncestor(root, `refs/heads/${branch}`, remoteRef));
      if (hasRemote) {
        const a = await git(root, ['rev-list', '--count', `refs/heads/${branch}`, '--not', `--remotes=${remote}`]);
        ahead = Number(a.stdout.trim()) || 0;
      }
      if (remoteBranch) {
        const b = await git(root, ['rev-list', '--count', `refs/heads/${branch}..${remoteRef}`]);
        behind = Number(b.stdout.trim()) || 0;
      }
    }
    return { hasRemote, remote, remoteBranch, ahead, behind, rewriteNeeded };
  }

  async snapshot(): Promise<Snapshot> {
    const root = this.requireRoot();
    const wf = this.reload();
    const gitOp = await gitOpState(root);
    await this.reconcileRebase(root);
    if (!this.claudeExe && !this.claudeError) {
      try {
        this.claudeExe = resolveClaudeExe();
      } catch (e) {
        this.claudeError = (e as Error).message;
      }
    }
    const [branch, head, entries] = await Promise.all([currentBranch(root), headHash(root), status(root)]);

    const hasRemote = (await git(root, ['remote', 'get-url', wf.project.remote])).code === 0;
    const packages: PackageView[] = [];
    const prRecs = this.store.prLinks(root);
    for (const pkg of wf.packages) {
      const done = await deriveDone(root, pkg, wf.project);
      const lost = await this.lostAfterRebase(root, pkg, done);
      const prRec = prRecs[pkg.id];
      // PR Merge 확인은 WP 완료의 근거다. CT trailer를 찾지 못해도(Squash 후 브랜치 삭제 등) 다시 실행 대상으로 돌리지 않는다.
      const merged = prRec?.state === 'merged';
      let nextAssigned = false;
      const tasks: TaskView[] = pkg.tasks.map((t) => {
        const d = done.get(t.id);
        const rec = this.store.getSession(root, pkg.id, t.id);
        let state: TaskView['state'];
        if (d) state = 'done';
        else if (merged) state = 'merged';
        else if (lost.has(t.id)) state = 'unverified';
        else if (this.active?.wp === pkg.id && this.active.ct === t.id) state = 'running';
        else if (rec) state = 'review';
        else if (!nextAssigned) state = 'next';
        else state = 'pending';
        if (!d) nextAssigned = true;
        return {
          id: t.id,
          title: t.title,
          goal: t.goal,
          doneWhen: t.doneWhen,
          allow: t.allow,
          context: t.context,
          verify: t.verify,
          file: t.file,
          state,
          hash: d?.hash,
          subject: d?.subject,
          inBase: d?.inBase || undefined,
          lost: lost.get(t.id),
          session: rec
            ? {
                sessionId: rec.sessionId,
                runs: rec.runs,
                lastOutcome: rec.lastOutcome,
                extraAllow: rec.extraAllow ?? [],
                // 실패(또는 끝나지 못한) 실행 기록만 새 세션 재실행 대상. 실행 중이면 해당 없음.
                retry: state === 'review' && rec.lastOutcome !== 'success' ? { blockers: this.retryBlockers(rec, branch, head, entries.map((e) => e.path)) } : undefined,
                archived: this.store.archivedSessions(root, pkg.id, t.id).length || undefined,
                resume: rec.wait && !this.takenWaits.has(rec.wait.id) ? { id: rec.wait.id, resetsAt: rec.wait.resetsAt, resumeAt: rec.wait.resumeAt } : undefined,
                resumeNote: rec.wait && this.takenWaits.has(rec.wait.id) ? '다른 앱 창에서 이 예약을 이미 실행했어요. 그 창에서 결과를 확인하세요.' : rec.resumeNote,
              }
            : undefined,
        };
      });
      // 커밋 완료와 Push 완료를 구분해 보여 줄 수 있게, 완료 Commit이 원격 작업 브랜치에 있는지 확인한다.
      // 원격이 없으면(solo) Push 정보는 비워 둔다.
      if (done.size && hasRemote) {
        const remoteRef = `refs/remotes/${wf.project.remote}/${pkg.branch}`;
        const remoteBranch = await refExists(root, remoteRef);
        // base에 포함된 CT는 작업 브랜치 Push와 무관하므로 Push 정보를 붙이지 않는다.
        for (const t of tasks) if (t.hash && !t.inBase) t.pushed =remoteBranch && (await isAncestor(root, t.hash, remoteRef));
      }
      const doneCount = tasks.filter((t) => t.state === 'done').length;
      packages.push({
        id: pkg.id,
        title: pkg.title,
        description: pkg.description,
        branch: pkg.branch,
        base: pkg.base,
        dirName: pkg.dirName,
        verify: pkg.verify,
        tasks,
        doneCount,
        allDone: tasks.length > 0 && doneCount === tasks.length,
        isCurrentBranch: pkg.branch === branch,
        branchExists: await refExists(root, `refs/heads/${pkg.branch}`),
        stack: await this.stackView(root, pkg, gitOp),
        pr: prRec ? toPrView(prRec) : undefined,
        merged,
        guide: await this.guideView(root, pkg, done, merged),
      });
    }
    // 완료 WP: 현재 브랜치에 계획이 없어도 마지막 확인 요약으로 보여 준다.
    const completed: CompletedWp[] = Object.values(prRecs)
      .filter((r) => r.state === 'merged')
      .map((r) => {
        const p = wf.packages.find((x) => x.id === r.wp);
        return { id: r.wp, title: p?.title ?? r.title, branch: p?.branch ?? r.branch, base: p?.base ?? r.base, pr: toPrView(r), inPlan: !!p };
      })
      .sort((a, b) => (b.pr.mergedAt ?? '').localeCompare(a.pr.mergedAt ?? ''));

    const current = wf.packages.find((p) => p.branch === branch);
    const planDirty = entries.length > 0 ? wf.packages.find((p) => entries.every((e) => this.inPlanDir(p, e))) : undefined;

    return {
      root,
      branch,
      head,
      clean: entries.length === 0,
      dirtyFiles: entries.map((e) => e.path),
      planOnlyDirty: planDirty?.id,
      errors: wf.errors,
      mode: wf.project.mode,
      packages,
      completed,
      prChecking: !!this.prCheck,
      remote: current ? await this.remoteView(root, branch) : undefined,
      gitOp: gitOp.kind ? gitOp : undefined,
      running: this.active ? { wp: this.active.wp, ct: this.active.ct } : undefined,
      verifying: this.verifying ? { wp: this.verifying.wp, scope: this.verifying.scope } : undefined,
      activities: this.activities,
      claudeExe: this.claudeExe,
      claudeError: this.claudeError,
      ghExe: resolveGh() ?? undefined,
    };
  }

  /** WP 계획 파일 변경인지. 처음 도입할 때 함께 만드는 project.yaml도 계획 변경으로 본다. */
  private inPlanDir(pkg: PackageDef, e: StatusEntry): boolean {
    const prefix = `.workflow/changes/${pkg.dirName}/`;
    const ok = (p: string) => normalizePath(p).startsWith(prefix) || normalizePath(p) === PROJECT_FILE;
    return ok(e.path) && (!e.origPath || ok(e.origPath));
  }

  // ───────────────────────── Work Package 시작·계획 ─────────────────────────

  /** WP 브랜치로 전환한다. 없으면 최신 base에서 만들고 계획 파일을 Commit한다. */
  async startPackage(wp: string): Promise<{ message: string }> {
    const root = this.requireRoot();
    this.requireIdle();
    await this.requireNoGitOp(root);
    const wf = this.reload();
    if (wf.errors.length) throw new UserError(`.workflow 파일 오류를 먼저 고치세요. ${wf.errors[0]}`);
    const pkg = this.pkgOf(wp);
    this.requireNotMerged(root, wp);
    const branch = await currentBranch(root);
    if (branch === pkg.branch) return { message: `이미 ${pkg.branch} 브랜치예요.` };

    const entries = await status(root);
    const foreign = entries.filter((e) => !this.inPlanDir(pkg, e));
    if (foreign.length) {
      throw new UserError(`이 WP 계획 파일 외의 미커밋 변경이 있어 브랜치를 바꿀 수 없어요: ${foreign.slice(0, 5).map((e) => e.path).join(', ')}`);
    }

    return this.gitTask('switch', 'WP 브랜치 준비 중', { wp, detail: pkg.branch }, async () => {
      if (await refExists(root, `refs/heads/${pkg.branch}`)) {
        if (entries.length) throw new UserError(`${pkg.branch} 브랜치가 이미 있어요. 계획 파일 변경을 정리한 뒤 다시 시도하세요.`);
        await gitOk(root, ['switch', pkg.branch]);
        return { message: `${pkg.branch} 브랜치로 전환했어요.` };
      }

      const remote = wf.project.remote;
      const hasRemote = (await git(root, ['remote', 'get-url', remote])).code === 0;
      if (hasRemote) {
        const f = await git(root, ['fetch', remote, '--prune']);
        if (f.code !== 0) throw new UserError(`원격(${remote})에서 최신 상태를 받아오지 못했어요: ${f.stderr.trim()}`);
        if (await refExists(root, `refs/remotes/${remote}/${pkg.branch}`)) {
          const r = await git(root, ['switch', '-c', pkg.branch, '--track', `${remote}/${pkg.branch}`]);
          if (r.code !== 0) throw new UserError(`원격 브랜치를 이어받지 못했어요: ${r.stderr.trim()}`);
          return { message: `원격에 있던 ${pkg.branch} 브랜치를 이어받았어요.` };
        }
      }

      const baseRef = await resolveBaseRef(root, remote, pkg.base);
      if (!baseRef) throw new UserError(`base 브랜치 ${pkg.base}를 찾지 못했어요.`);
      // base(origin/master 등)를 upstream으로 잡지 않는다. 그냥 git push 하면 base로 올라가는 사고를 막는다.
      const sw = await git(root, ['switch', '--no-track', '-c', pkg.branch, baseRef]);
      if (sw.code !== 0) throw new UserError(`브랜치를 만들지 못했어요: ${sw.stderr.trim()}`);
      // 같은 WP의 예전 Stacked 기록이 남아 있으면 지운다 (이번에는 base에서 시작).
      if (this.store.getStack(root, wp)) this.store.setStack(root, wp, undefined);

      let message = `${baseRef.replace(/^refs\/(remotes|heads)\//, '')}에서 ${pkg.branch} 브랜치를 만들었어요.`;
      if ((await status(root)).length) {
        await this.commitPlanFiles(root, pkg, `wf: ${pkg.id} 계획`);
        message += ' 계획 파일을 Commit했어요.';
      }
      return { message };
    });
  }

  // ───────────────────────── WP 설계 초안 → 새 브랜치 등록 ─────────────────────────

  /** 이미 쓰고 있는 WP ID와 그 위치. 병합 전인 다른 브랜치의 계획과 앱에 남은 기록까지 본다. */
  private async usedWpIds(root: string): Promise<Map<string, string>> {
    const used = new Map<string, string>();
    const add = (name: string, where: string) => {
      const id = /^WP-[A-Z0-9]{4}/.exec(name.toUpperCase())?.[0];
      if (id && !used.has(id)) used.set(id, where);
    };
    for (const id of Object.keys(this.store.prLinks(root))) add(id, '앱의 PR 기록');
    const changes = path.join(root, '.workflow', 'changes');
    if (fs.existsSync(changes)) for (const n of fs.readdirSync(changes)) add(n, '현재 작업 폴더');
    const refs = await git(root, ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads', 'refs/remotes']);
    const byHash = new Map(refs.stdout.split(/\r?\n/).filter(Boolean).map((l) => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)]));
    const queue = [...byHash];
    const worker = async () => {
      for (let x = queue.shift(); x; x = queue.shift()) {
        const [hash, ref] = x;
        const r = await git(root, ['ls-tree', '-z', '--name-only', hash, '.workflow/changes/']);
        for (const p of r.stdout.split('\0').filter(Boolean)) add(path.posix.basename(p), `${ref} 브랜치`);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    return used;
  }

  /** 로컬·원격 브랜치 이름. Windows는 대소문자만 다른 ref를 구분하지 못하므로 소문자로 비교한다. */
  private async branchNames(root: string, remote: string): Promise<Map<string, string>> {
    const r = await git(root, ['for-each-ref', '--format=%(refname)', 'refs/heads', `refs/remotes/${remote}`]);
    const names = new Map<string, string>();
    for (const ref of r.stdout.split(/\r?\n/).filter(Boolean)) {
      const local = ref.startsWith('refs/heads/');
      const name = ref.slice(local ? 'refs/heads/'.length : `refs/remotes/${remote}/`.length);
      if (name !== 'HEAD' && !(names.get(name.toLowerCase()) === '로컬')) names.set(name.toLowerCase(), local ? '로컬' : `원격 ${remote}`);
    }
    return names;
  }

  async designCreate(): Promise<DesignDraft> {
    const root = this.requireRoot();
    const wf = this.reload();
    if (wf.errors.length) throw new UserError(`.workflow 파일 오류를 먼저 고치세요. ${wf.errors[0]}`);
    return this.design.create(root, wf, new Set((await this.usedWpIds(root)).keys()));
  }

  designSend(id: string, text: string): DesignDraft {
    const root = this.requireRoot();
    return this.design.send(root, id, text, !!detectUnreal(root).uproject, async () => {
      const b = await this.designBase(root, this.design.store.get(root, id));
      if (!b.ref || !b.hash) throw new UserError(`기준 브랜치 ${b.base}를 찾지 못해 요청을 보내지 않았어요.`);
      return { ref: b.ref, hash: b.hash, here: (await headHash(root)) === b.hash && !(await status(root)).length };
    });
  }

  /** 초안의 새 브랜치를 만들 기준. 설계 요청과 등록 전 검사가 같은 기준을 쓴다. */
  private async designBase(root: string, d: DraftRecord): Promise<{ base: string; baseRef?: string; ref?: string; hash?: string; retry: boolean }> {
    const f = packageFields(d.files);
    const base = f.base || d.base;
    const retry = !!f.branch && (await this.ownAttempt(root, d, f.branch, base));
    const baseRef = await resolveBaseRef(root, this.reload().project.remote, base);
    if (!baseRef) return { base, retry };
    return { base, baseRef, ref: shortRef(baseRef), hash: retry ? d.attempt!.baseHash : ((await revParse(root, baseRef)) ?? undefined), retry };
  }

  /** 지난 등록 시도에서 만든 브랜치가 그때 그대로(기준 Commit, 다른 Commit 없음)인지 */
  private async ownAttempt(root: string, d: DraftRecord, branch: string, base: string): Promise<boolean> {
    const a = d.attempt;
    return !!a?.created && a.branch === branch && a.base === base && (await revParse(root, `refs/heads/${branch}`)) === a.baseHash;
  }

  /** 등록할 수 있는지 검사한다. 저장소에는 아무것도 쓰지 않는다. */
  async designCheck(id: string): Promise<DesignCheck> {
    const root = this.requireRoot();
    const wf = this.reload();
    const { remote } = wf.project;
    const d = this.design.store.get(root, id);
    const f = packageFields(d.files);
    const { base, baseRef, ref, hash, retry } = await this.designBase(root, d);
    const names = await this.branchNames(root, remote);
    const refs = await git(root, ['for-each-ref', '--format=%(refname)', 'refs/heads', `refs/remotes/${remote}`]);
    const bases = [...new Set(refs.stdout.split(/\r?\n/).filter(Boolean).map((r) => r.replace(/^refs\/heads\//, '').replace(`refs/remotes/${remote}/`, '')))]
      .filter((n) => n !== 'HEAD' && !n.startsWith('wf-backup/'))
      .sort((a, b) => Number(b === wf.project.base) - Number(a === wf.project.base) || a.localeCompare(b));
    const out: DesignCheck = { rev: d.rev, base, bases, errors: [], warnings: [], blockers: [] };

    if (!baseRef || !hash) {
      out.errors.push(`기준 브랜치 ${base}를 찾지 못했어요.`);
      return out;
    }
    out.baseRef = ref;
    out.baseHash = hash;
    out.retry = retry || undefined;
    if (base !== wf.project.base) out.warnings.push(`프로젝트의 기본 브랜치(${wf.project.base})가 아닌 ${base}에서 시작해요. 이 WP의 PR도 ${base}로 만들어요.`);

    const seen = d.knownBase;
    if (seen && seen.hash !== hash) out.warnings.push(`Codex는 ${seen.ref} (${seen.hash.slice(0, 7)})를 보고 설계했는데 지금 기준은 ${ref} (${hash.slice(0, 7)})예요. 관련 코드가 바뀌었을 수 있으니 Codex에 다시 확인을 요청하세요.`);

    const r = await checkDraftFiles(root, hash, d.files, !!detectUnreal(root).uproject);
    out.errors.push(...r.errors);
    out.warnings.push(...r.warnings);
    if (f.wp) {
      const where = (await this.usedWpIds(root)).get(f.wp.toUpperCase());
      if (where) out.errors.push(`${f.wp}는 이미 쓰고 있는 WP ID예요 (${where}). 다른 ID를 쓰세요.`);
      else if ((await baseTrailerDone(root, baseRef, f.wp)).size) out.errors.push(`${f.wp}로 완료한 Commit이 ${out.baseRef}에 있어요. 다른 ID를 쓰세요.`);
    }
    if (f.branch) {
      const taken = names.get(f.branch.toLowerCase());
      if (taken && !(retry && taken === '로컬')) out.errors.push(`${taken}에 ${f.branch} 브랜치가 이미 있어요. 기존 브랜치는 다시 쓰지 않으니 다른 이름을 고르세요.`);
    }

    const b = this.busy();
    if (b) out.blockers.push(b);
    if (this.design.isRunning(id)) out.blockers.push('Codex가 응답하는 중이에요.');
    const op = await gitOpState(root);
    if (op.kind) out.blockers.push(op.guide ?? `진행 중인 Git ${op.kind} 작업이 있어요. 먼저 마무리하세요.`);
    const dirty = await status(root);
    if (dirty.length) {
      out.blockers.push(`미커밋 변경 ${dirty.length}개가 있어요 (${dirty.slice(0, 3).map((e) => e.path).join(', ')}${dirty.length > 3 ? ' 등' : ''}). 앱은 변경을 stash하거나 지우지 않아요. Commit하거나 직접 정리한 뒤 등록하세요.`);
    }
    return out;
  }

  /**
   * 확인한 기준 Commit에서 새 브랜치를 만들어 전환하고, 그 뒤에만 WP 폴더를 기록한다.
   * 파일은 .git 안의 임시 폴더에 모두 쓴 뒤 한 번에 옮기므로 반쪽 패키지가 목록에 나타나지 않는다. 계획 Commit은 하지 않는다.
   */
  async designRegister(id: string, expected: { rev: number; baseHash: string }): Promise<{ wp: string; message: string }> {
    const root = this.requireRoot();
    this.requireIdle();
    await this.requireNoGitOp(root);
    return this.gitTask('switch', '새 브랜치에 WP 등록 중', {}, async () => {
      const { remote } = this.reload().project;
      const branch0 = await currentBranch(root);
      const head0 = await headHash(root);
      if ((await git(root, ['remote', 'get-url', remote])).code === 0) {
        const f = await git(root, ['fetch', remote, '--prune'], { GIT_TERMINAL_PROMPT: '0' });
        if (f.code !== 0) throw new UserError(`원격(${remote})의 브랜치를 확인하지 못해 등록하지 않았어요. 초안은 그대로 있어요. ${f.stderr.trim().split('\n').pop()}`);
      }
      const d = this.design.store.get(root, id);
      if (d.rev !== expected.rev) throw new UserError('미리 본 뒤 초안이 바뀌었어요. 다시 확인한 뒤 등록하세요.');
      const check = await this.designCheck(id);
      // busy()에는 지금 실행 중인 이 등록 작업이 잡히므로 뺀다.
      const problems = [...check.errors, ...check.blockers.filter((x) => x !== this.busy())];
      if (problems.length) throw new UserError(problems.join('\n'));
      if (!check.baseHash || check.baseHash !== expected.baseHash) throw new UserError(`확인한 이후 기준 브랜치 ${check.baseRef}가 갱신됐어요. 새 기준을 확인한 뒤 다시 등록하세요.`);
      const baseHash = check.baseHash;
      const { wp, branch } = packageFields(d.files);

      // 원격 추적 설정에 없는 브랜치까지 이름이 겹치는지 원격에 직접 확인한다.
      if ((await git(root, ['remote', 'get-url', remote])).code === 0) {
        const r = await git(root, ['ls-remote', '--heads', remote], { GIT_TERMINAL_PROMPT: '0' });
        if (r.code !== 0) throw new UserError(`원격(${remote})의 브랜치를 확인하지 못해 등록하지 않았어요. 초안은 그대로 있어요.`);
        if (r.stdout.toLowerCase().split(/\r?\n/).some((l) => l.endsWith(`\trefs/heads/${branch.toLowerCase()}`))) {
          throw new UserError(`원격 ${remote}에 ${branch} 브랜치가 이미 있어요. 다른 이름을 고르세요.`);
        }
      }
      const same = (await currentBranch(root)) === branch0 && (await headHash(root)) === head0 && !(await status(root)).length;
      if (!same || (await gitOpState(root)).kind) throw new UserError('확인하는 사이 저장소 상태가 바뀌어 등록하지 않았어요. 다시 확인하세요.');

      let created = !!check.retry;
      try {
        if (check.retry) {
          if (branch0 !== branch) await gitOk(root, ['switch', '--no-guess', branch]);
        } else {
          // 기준 브랜치를 upstream으로 잡지 않는다. 그냥 git push 하면 기준 브랜치로 올라가는 사고를 막는다.
          const sw = await git(root, ['switch', '--no-track', '-c', branch, baseHash]);
          created = (await revParse(root, `refs/heads/${branch}`)) === baseHash;
          if (sw.code !== 0) throw new Error(`브랜치를 만들지 못했어요: ${(sw.stderr || sw.stdout).trim()}`);
        }
        await this.writePackage(root, wp, branch, baseHash, d.files);
      } catch (e) {
        const error = (e as Error).message;
        this.design.store.save({ ...this.design.store.get(root, id), attempt: { branch, base: check.base, baseHash, created, error, at: new Date().toISOString() } });
        this.design.emit('change', id);
        const now = await currentBranch(root).catch(() => '?');
        throw new UserError(
          `WP를 등록하지 못했어요. ${error}\n초안은 그대로 있어요. ${created ? `${branch} 브랜치는 만들어졌고 WP 파일은 기록하지 않았어요. 문제를 해결한 뒤 다시 등록하면 이 브랜치에 이어서 기록해요.` : '브랜치는 만들어지지 않았어요.'} 현재 브랜치: ${now}`,
        );
      }
      // 같은 WP ID의 예전 Stacked 기록이 남아 있으면 지운다 (이번에는 기준 브랜치에서 시작).
      if (this.store.getStack(root, wp)) this.store.setStack(root, wp, undefined);
      this.design.store.save({ ...this.design.store.get(root, id), attempt: undefined, registered: { wp, branch, at: new Date().toISOString() } });
      this.design.emit('change', id);
      return { wp, message: `${check.baseRef}(${baseHash.slice(0, 7)})에서 ${branch} 브랜치를 만들고 ${wp}를 등록했어요. 계획을 Commit하면 첫 CT를 실행할 수 있어요.` };
    });
  }

  /** 전환이 끝난 새 브랜치에 WP 폴더를 기록한다. 실패하면 목록에 보일 폴더를 남기지 않는다. */
  private async writePackage(root: string, wp: string, branch: string, baseHash: string, files: Record<string, string>) {
    const check = async (own: string[] = []) => {
      if ((await currentBranch(root)) !== branch || (await headHash(root)) !== baseHash) throw new Error(`${branch} 브랜치로 전환된 상태가 아니에요.`);
      const left = (await status(root)).filter((e) => !own.some((n) => normalizePath(e.path).startsWith(`.workflow/${n}/`)));
      if (left.length) throw new Error(`전환 뒤 예상하지 못한 변경이 있어요: ${left.slice(0, 3).map((e) => e.path).join(', ')}`);
    };
    await check();
    const rel = `.workflow/changes/${wp}`;
    const target = path.join(root, '.workflow', 'changes', wp);
    const known = new Set(this.reload().errors); // 이 WP와 관계없이 원래 있던 오류
    if ((await git(root, ['check-ignore', '-q', '--no-index', `${rel}/package.yaml`])).code === 0) throw new Error(`${rel}가 .gitignore에 들어 있어 계획을 Commit할 수 없어요.`);
    const gitDir = (await gitOk(root, ['rev-parse', '--absolute-git-dir'])).trim();
    const tmp = path.join(gitDir, 'wf-drafts', crypto.randomUUID());
    const near = path.join(root, '.workflow', `.wf-draft-${crypto.randomUUID()}`);
    try {
      writeDraftFiles(tmp, files);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // 폴더가 저장소 밖을 가리키는 링크면 쓰지 않는다.
      const real = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(path.dirname(target)));
      if (real.toLowerCase() !== path.join('.workflow', 'changes')) throw new Error('.workflow/changes가 저장소 밖을 가리켜 기록하지 않았어요.');
      await check();
      if (fs.existsSync(target)) throw new Error(`${rel} 폴더가 이미 있어요.`);
      try {
        fs.renameSync(tmp, target);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
        // 다른 드라이브에 만든 worktree: .git과 볼륨이 달라 바로 옮길 수 없다. WP 목록이 읽지 않는 같은 볼륨의 임시 폴더에 다시 쓰고 옮긴다.
        writeDraftFiles(near, files);
        await check([path.basename(near)]);
        fs.renameSync(near, target);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(near, { recursive: true, force: true });
    }
    const pkg = this.reload().packages.find((p) => p.id === wp);
    const errors = this.wf!.errors.filter((e) => !known.has(e));
    if (pkg?.branch !== branch || errors.length) {
      fs.rmSync(target, { recursive: true, force: true }); // 방금 이 함수가 만든 폴더
      this.reload();
      throw new Error(`기록한 WP를 다시 읽지 못해 되돌렸어요. ${errors[0] ?? ''}`);
    }
  }

  // ───────────────────────── 브랜치 변경 ─────────────────────────

  /** 로컬 브랜치 목록과 지금 전환할 수 없는 이유. 자동 stash·강제 전환·변경 폐기는 하지 않는다. */
  async branchView(): Promise<BranchSwitchView> {
    const root = this.requireRoot();
    const wf = this.reload();
    const current = await currentBranch(root);
    const r = await git(root, ['for-each-ref', '--sort=refname', '--format=%(refname:short)', 'refs/heads']);
    const branches = r.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((name) => ({ name, wp: wf.packages.find((p) => p.branch === name)?.id }));
    const blockers: string[] = [];
    const b = this.busy();
    if (b) blockers.push(`${b} 끝난 뒤 바꿀 수 있어요.`);
    const op = await gitOpState(root);
    if (op.kind) blockers.push(`진행 중인 Git ${op.kind} 작업이 있어요. 먼저 마무리(계속 또는 취소)하세요.`);
    const entries = await status(root);
    if (entries.length) {
      blockers.push(`미커밋 변경 ${entries.length}개가 있어요. 앱은 자동 stash·변경 폐기를 하지 않아요. Commit하거나 직접 정리한 뒤 바꾸세요.`);
    }
    return { current, branches, blockers, dirtyFiles: entries.map((e) => e.path) };
  }

  /** 로컬 브랜치로만 전환한다 (생성·삭제·이름 변경 없음). 조건은 실행 직전에 다시 검사한다. */
  async switchBranch(name: string): Promise<{ message: string }> {
    const root = this.requireRoot();
    this.requireIdle();
    await this.requireNoGitOp(root);
    const view = await this.branchView();
    if (!view.branches.some((b) => b.name === name)) throw new UserError(`로컬 브랜치 ${name}이 없어요. 앱은 브랜치를 새로 만들지 않아요.`);
    if (name === view.current) return { message: `이미 ${name} 브랜치예요.` };
    if (view.dirtyFiles.length) {
      throw new UserError(`미커밋 변경이 있어 브랜치를 바꿀 수 없어요 (자동 stash·변경 폐기는 하지 않아요): ${view.dirtyFiles.slice(0, 10).join(', ')}${view.dirtyFiles.length > 10 ? ` 외 ${view.dirtyFiles.length - 10}개` : ''}`);
    }
    const r = await this.gitTask('switch', '브랜치 전환 중', { detail: `${view.current} → ${name}` }, () => git(root, ['switch', '--no-guess', name]));
    if (r.code !== 0) throw new UserError(`브랜치를 바꾸지 못했어요: ${(r.stderr || r.stdout).trim()}`);
    return { message: `${view.current} → ${name} 브랜치로 바꿨어요.` };
  }

  // ───────────────────────── Stacked Branch (선행 PR 브랜치 위에서 시작) ─────────────────────────

  /** 임시 기반으로 쓸 수 없는 브랜치: 이 WP 브랜치, 대상·보호 브랜치, 앱이 만든 백업 브랜치 */
  private isStackParentBlocked(name: string, pkg: PackageDef): boolean {
    return name === pkg.branch || this.isProtectedBranch(name, pkg) || name.startsWith('wf-backup/');
  }

  private activeStack(root: string, wp: string) {
    const rec = this.store.getStack(root, wp);
    return rec && !rec.completed ? rec : undefined;
  }

  /** Stacked WP 상태. 저장된 기록(선행 브랜치·Stack Anchor)과 실제 Git 상태로 매번 계산한다 (네트워크 조회 없음). */
  private async stackView(root: string, pkg: PackageDef, gitOp?: GitOpState): Promise<StackView | undefined> {
    const rec = this.store.getStack(root, pkg.id);
    if (!rec) return undefined;
    const remote = this.wf!.project.remote;
    const targetRef = (await resolveBaseRef(root, remote, rec.target)) ?? `refs/heads/${rec.target}`;
    const parentRef = await resolveParentRef(root, remote, rec.parent);
    const view: StackView = {
      state: 'stacked',
      target: rec.target,
      targetRef: shortRef(targetRef),
      parent: rec.parent,
      parentRef: parentRef && shortRef(parentRef),
      parentHash: parentRef ? await revParse(root, parentRef) : undefined,
      anchor: rec.anchor,
      commits: 0,
      backups: rec.backups,
      parentPr: rec.parentPr
        ? { number: rec.parentPr.number, url: rec.parentPr.url, state: rec.parentPr.state, base: rec.parentPr.base, checkedAt: rec.parentPr.checkedAt, note: rec.parentPr.note, error: rec.parentPr.error, errorAt: rec.parentPr.errorAt }
        : undefined,
    };
    if (rec.completed) return { ...view, state: 'rebased', completedAt: rec.completed.at };
    const rb = this.store.getRebase(root);
    if (gitOp?.kind === 'rebase' && rb && !rb.doneHead && rb.wp === pkg.id && (rb.mode === 'parent' || rb.mode === 'target')) return { ...view, state: 'conflict' };
    const branchRef = `refs/heads/${rec.branch}`;
    if (!(await refExists(root, branchRef)) || !(await isAncestor(root, rec.anchor, branchRef))) {
      return {
        ...view,
        state: 'broken',
        reason: `Stack Anchor ${rec.anchor.slice(0, 7)}가 ${rec.branch}의 조상이 아니에요. 앱 밖에서 브랜치가 바뀌었을 수 있어요. 백업 브랜치나 git reflog로 확인하세요.`,
      };
    }
    view.commits = Number((await git(root, ['rev-list', '--count', `${rec.anchor}..${branchRef}`])).stdout.trim()) || 0;
    // Ready to Rebase는 연결된 선행 PR이 실제 MERGED로 확인됐을 때만. 트리 일치는 '변경 포함' 근거일 뿐이다.
    if (parentPrConfirmed(rec)) return { ...view, state: 'ready', reason: `GitHub ${rec.parentPr!.repo} PR #${rec.parentPr!.number} MERGED 확인` };
    const included = await anchorMergedInto(root, rec.anchor, targetRef);
    if (included) return { ...view, state: 'included', reason: `${included}. 선행 PR Merge는 아직 확인하지 못했어요.` };
    if (view.parentHash && view.parentHash !== rec.anchor) return { ...view, state: 'parent-updated' };
    return view;
  }

  /**
   * 선행 PR 확인: 정확한 GitHub 저장소에서, 기록된 선행 브랜치 → 최종 대상 PR을 확인해 기록한다.
   * 저장된 번호가 있으면 번호로만 조회하고(선행 브랜치가 지워져도 가능), 없으면 검색해 정확히 하나일 때만 연결한다.
   * 조회 실패는 이전 확인 값을 지우지 않고 오류만 남긴다. merged는 실제 MERGED이고 브랜치·base가 맞을 때만 true다.
   */
  private async checkParentPr(root: string, wp: string): Promise<{ merged: boolean; reason: string; failed?: boolean }> {
    const rec = this.store.getStack(root, wp);
    if (!rec) return { merged: false, reason: 'Stacked 기록이 없어요.' };
    const remote = this.wf!.project.remote;
    const exe = resolveGh();
    const url = await git(root, ['remote', 'get-url', remote]);
    const repo = process.env.WF_GH_REPO ?? (url.code === 0 ? githubRepoFromUrl(url.stdout) : null);
    const prev = rec.parentPr;
    const at = new Date().toISOString();
    const save = (pr: ParentPrRecord) => {
      const cur = this.store.getStack(root, wp);
      if (cur) this.store.setStack(root, wp, { ...cur, parentPr: pr });
    };
    const fail = (why: string) => {
      if (prev) save({ ...prev, error: why, errorAt: at });
      return { merged: false, reason: why, failed: true };
    };
    if (!exe) return fail('GitHub CLI(gh)를 찾지 못해 선행 PR Merge를 확인할 수 없어요.');
    if (!repo) return fail(`원격 ${remote}이 GitHub 저장소가 아니라 선행 PR Merge를 확인할 수 없어요.`);
    if (prev?.repo && prev.repo !== repo) return fail(`연결된 선행 PR은 ${prev.repo} 저장소인데 지금 원격은 ${repo}예요. 자동으로 판정하지 않아요.`);
    let d: PrDetail;
    try {
      if (prev?.number) d = await viewPr(exe, root, repo, prev.number);
      else {
        const cands = (await listPrsForHead(exe, root, repo, rec.parent)).filter((c) => c.headRefName === rec.parent && c.baseRefName === rec.target);
        if (cands.length !== 1) {
          const note =
            cands.length === 0
              ? `${repo}에서 ${rec.parent} → ${rec.target} PR을 찾지 못했어요.`
              : `${rec.parent} → ${rec.target} PR이 ${cands.length}개(${cands.map((c) => `#${c.number}`).join(', ')})라 자동으로 고르지 않았어요.`;
          save({ repo, checkedAt: at, note });
          return { merged: false, reason: note };
        }
        d = cands[0];
      }
    } catch (e) {
      return fail((e as Error).message.split('\n')[0]);
    }
    let why: string | undefined;
    if (d.headRefName !== rec.parent) why = `연결된 PR #${d.number}의 브랜치(${d.headRefName})가 선행 브랜치 ${rec.parent}와 달라요.`;
    else if (d.baseRefName !== rec.target) why = `선행 PR #${d.number}의 base(${d.baseRefName})가 최종 대상 ${rec.target}와 달라요.`;
    else if (d.state === 'OPEN') why = `선행 PR #${d.number}이 아직 열려 있어요${d.isDraft ? ' (Draft)' : ''}.`;
    else if (d.state === 'CLOSED') why = `선행 PR #${d.number}이 병합 없이 닫혔어요.`;
    save({
      repo,
      number: d.number,
      url: d.url,
      state: d.state,
      isDraft: d.isDraft,
      head: d.headRefName,
      base: d.baseRefName,
      mergedAt: d.mergedAt ?? undefined,
      checkedAt: at,
      note: why,
    });
    return why ? { merged: false, reason: why } : { merged: true, reason: `GitHub ${repo} PR #${d.number} MERGED 확인` };
  }

  /** [Start Stacked] 확인: 선행 브랜치 후보, 고른 브랜치의 Stack Anchor와 선행 PR Commit, 차단 사유. 브랜치는 만들지 않는다. */
  async stackStartPlan(wp: string, parent?: string): Promise<StackStartPlan> {
    const root = this.requireRoot();
    const wf = this.reload();
    const pkg = this.pkgOf(wp);
    const remote = wf.project.remote;
    const blockers: string[] = [];
    const warnings: string[] = [];
    if (wf.errors.length) blockers.push(`.workflow 파일 오류를 먼저 고치세요. ${wf.errors[0]}`);
    const mergedWhy = this.mergedReason(root, wp);
    if (mergedWhy) blockers.push(mergedWhy);
    const b = this.busy();
    if (b) blockers.push(b);
    const op = await gitOpState(root);
    if (op.kind) blockers.push(op.guide ?? `진행 중인 Git ${op.kind} 작업이 있어요. 먼저 마무리하세요.`);
    const hasRemote = (await git(root, ['remote', 'get-url', remote])).code === 0;
    if (hasRemote) {
      const f = await git(root, ['fetch', remote, '--prune'], { GIT_TERMINAL_PROMPT: '0' });
      if (f.code !== 0) blockers.push(`Fetch에 실패했어요: ${f.stderr.trim().split('\n').pop()}`);
    }
    if (await refExists(root, `refs/heads/${pkg.branch}`)) blockers.push(`${pkg.branch} 브랜치가 이미 있어요. Stacked로 새로 시작할 수 없어요.`);
    else if (hasRemote && (await refExists(root, `refs/remotes/${remote}/${pkg.branch}`))) blockers.push(`원격에 ${pkg.branch}가 이미 있어요. [작업 시작]으로 이어받으세요.`);
    const foreign = (await status(root)).filter((e) => !this.inPlanDir(pkg, e));
    if (foreign.length) blockers.push(`작업 트리가 깨끗하지 않아요 (이 WP 계획 파일 외 변경): ${foreign.slice(0, 5).map((e) => e.path).join(', ')}`);

    const refs = await git(root, ['for-each-ref', '--format=%(refname)', 'refs/heads', `refs/remotes/${remote}`]);
    const names = new Set<string>();
    for (const r of refs.stdout.split(/\r?\n/).filter(Boolean)) {
      const n = r.startsWith('refs/heads/') ? r.slice('refs/heads/'.length) : r.slice(`refs/remotes/${remote}/`.length);
      if (n && n !== 'HEAD' && !this.isStackParentBlocked(n, pkg)) names.add(n);
    }
    const plan: StackStartPlan = { wp, branch: pkg.branch, target: pkg.base, candidates: [...names].sort(), parentCommits: [], blockers, warnings };
    if (!parent) {
      blockers.push('임시 기반으로 쓸 선행 브랜치를 고르세요.');
      return plan;
    }
    plan.parent = parent;
    if (this.isStackParentBlocked(parent, pkg)) blockers.push(`${parent}는 임시 기반으로 쓸 수 없어요 (이 WP 브랜치·대상·보호·백업 브랜치).`);
    const parentRef = await resolveParentRef(root, remote, parent);
    if (!parentRef) {
      blockers.push(`선행 브랜치 ${parent}를 찾지 못했어요.`);
      return plan;
    }
    plan.parentRef = shortRef(parentRef);
    plan.anchor = await revParse(root, parentRef);
    const targetRef = await resolveBaseRef(root, remote, pkg.base);
    if (!targetRef) blockers.push(`최종 대상 브랜치 ${pkg.base}를 찾지 못했어요.`);
    else {
      plan.parentCommits = (await commitsIn(root, [`${targetRef}..${parentRef}`])).map(({ hash, subject }) => ({ hash, subject }));
      if (!plan.parentCommits.length) warnings.push(`${parent}에는 ${pkg.base}에 없는 Commit이 없어요. Stacked 없이 [작업 시작]으로 충분할 수 있어요.`);
      else if (plan.anchor && (await anchorMergedInto(root, plan.anchor, targetRef))) warnings.push(`${parent}의 변경은 이미 ${pkg.base}에 들어간 것으로 보여요. [작업 시작]을 쓰는 편이 맞을 수 있어요.`);
    }
    if (hasRemote && parentRef.startsWith('refs/heads/')) warnings.push(`${parent}는 로컬에만 있는 브랜치예요. 선행 PR 브랜치라면 원격 상태와 다를 수 있어요.`);
    if (plan.anchor) {
      warnings.push(
        `작업 시작 기준 Commit(Stack Anchor)은 ${plan.parentRef} ${plan.anchor.slice(0, 7)}예요. 구현 Commit은 ${pkg.branch}에만 쌓이고 ${parent}에는 들어가지 않아요. 선행 PR이 병합되면 Stack Anchor 이후 Commit만 ${pkg.base}로 옮겨요.`,
      );
    }
    return plan;
  }

  /** 확인한 선행 브랜치 해시(Stack Anchor)에서 WP 브랜치를 만들고 Stacked 기록을 남긴다. */
  async startStacked(wp: string, parent: string, expectedAnchor: string): Promise<{ message: string }> {
    const root = this.requireRoot();
    this.requireIdle();
    await this.requireNoGitOp(root);
    const plan = await this.stackStartPlan(wp, parent);
    if (plan.blockers.length) throw new UserError(plan.blockers.join(' '));
    if (!plan.anchor || plan.anchor !== expectedAnchor) throw new UserError('확인한 이후 선행 브랜치가 바뀌었어요. [Start Stacked]를 다시 확인하세요.');
    const pkg = this.pkgOf(wp);
    const anchor = plan.anchor;
    return this.gitTask('switch', 'Stacked WP 브랜치 준비 중', { wp, detail: `${pkg.branch} ← ${plan.parentRef}` }, async () => {
      // 선행 브랜치를 upstream으로 잡지 않는다. 그냥 git push 하면 선행 PR 브랜치로 올라가는 사고를 막는다.
      const sw = await git(root, ['switch', '--no-track', '-c', pkg.branch, anchor]);
      if (sw.code !== 0) throw new UserError(`브랜치를 만들지 못했어요: ${sw.stderr.trim()}`);
      const now = new Date().toISOString();
      this.store.setStack(root, wp, { wp, branch: pkg.branch, target: pkg.base, parent, anchor, createdAt: now, updatedAt: now, backups: [] });
      // 가능하면 지금 선행 PR 번호를 연결해 둔다 (선행 브랜치가 나중에 지워져도 번호로 확인). 실패해도 시작은 막지 않는다.
      await this.checkParentPr(root, wp).catch(() => undefined);
      let message = `${plan.parentRef}(${anchor.slice(0, 7)})에서 ${pkg.branch}를 만들었어요. Stacked 상태이고 최종 대상은 ${pkg.base}예요.`;
      if ((await status(root)).length) {
        await this.commitPlanFiles(root, pkg, `wf: ${pkg.id} 계획`);
        message += ' 계획 파일을 Commit했어요.';
      }
      return { message };
    });
  }

  /** 현재 WP의 계획 파일 변경만 Commit한다. */
  async commitPlan(wp: string): Promise<{ hash: string }> {
    const root = this.requireRoot();
    this.requireIdle();
    await this.requireNoGitOp(root);
    this.reload();
    const pkg = this.pkgOf(wp);
    if ((await currentBranch(root)) !== pkg.branch) throw new UserError(`${pkg.branch} 브랜치에서만 계획 변경을 Commit할 수 있어요.`);
    const entries = await status(root);
    if (!entries.length) throw new UserError('Commit할 계획 변경이 없어요.');
    const foreign = entries.filter((e) => !this.inPlanDir(pkg, e));
    if (foreign.length) throw new UserError(`계획 파일 외의 변경이 섞여 있어요: ${foreign.slice(0, 5).map((e) => e.path).join(', ')}`);
    return { hash: await this.gitTask('commit', '계획 Commit 중', { wp }, () => this.commitPlanFiles(root, pkg, `wf: ${pkg.id} 계획 변경`)) };
  }

  private async commitPlanFiles(root: string, pkg: PackageDef, subject: string): Promise<string> {
    const paths = [`.workflow/changes/${pkg.dirName}`];
    if ((await status(root)).some((e) => normalizePath(e.path) === PROJECT_FILE)) paths.push(PROJECT_FILE);
    await gitOk(root, ['add', '-A', '--', ...paths]);
    await this.commitWithMessage(root, `${subject}\n\n${TRAILER_PACKAGE}: ${pkg.id}\n`, paths);
    return (await gitOk(root, ['rev-parse', 'HEAD'])).trim();
  }

  /** paths가 없으면 지금 index를 그대로 Commit한다. */
  private async commitWithMessage(root: string, message: string, paths?: string[]) {
    const msgFile = path.join(os.tmpdir(), `wf-commit-${crypto.randomUUID()}.txt`);
    fs.writeFileSync(msgFile, message, 'utf8');
    try {
      const r = await git(root, ['commit', '-F', msgFile, ...(paths ? ['--', ...paths] : [])], { GIT_LITERAL_PATHSPECS: '1' });
      if (r.code !== 0) throw new UserError(`Commit하지 못했어요: ${(r.stderr || r.stdout).trim()}`);
    } finally {
      fs.rmSync(msgFile, { force: true });
    }
  }

  // ───────────────────────── Claude 실행 ─────────────────────────

  /**
   * Claude 실행 준비(로그인 확인 등 비동기 검사)가 겹치지 않게 한다.
   * 준비 중에는 busy()로 다른 실행·Git 작업도 막는다.
   */
  private async prepareRun<T>(fn: () => Promise<T>): Promise<T> {
    this.requireIdle();
    this.preparing = true;
    try {
      return await fn();
    } finally {
      this.preparing = false;
    }
  }

  /** 실행 직전 `claude auth status` 확인. 미로그인이면 세션 기록을 만들기 전에 막는다. */
  private async requireClaudeLogin(resume = false) {
    if (!this.claudeExe) throw new UserError(this.claudeError ?? 'Claude Code를 찾지 못했어요. 환경 점검을 확인하세요.');
    const a = await claudeAuthStatus(this.claudeExe);
    if (a.loggedIn) this.claudeAccount = accountKey(a.who);
    if (!a.loggedIn) {
      // 자동 재개는 로그인 상태를 읽지 못한 것(시간 초과 등)과 로그아웃을 구분한다.
      if (resume && a.error) throw new RetryableError(`Claude 로그인 상태를 확인하지 못했어요 (${a.error.split('\n')[0]}).`);
      throw new UserError(`${CLAUDE_LOGIN_REQUIRED} ${resume ? '[환경 점검]에서 Claude 로그인하세요.' : '실행 기록도 남기지 않았어요. [환경 점검]에서 Claude 로그인한 뒤 다시 실행하세요.'}${a.error ? ` (${a.error.split('\n')[0]})` : ''}`);
    }
  }

  /** [새 세션으로 다시 실행]을 막는 이유. 작업 트리가 깨끗하고 실행할 때의 브랜치·HEAD 그대로여야 한다. */
  private retryBlockers(rec: SessionRecord, branch: string, head: string, dirty: string[]): string[] {
    const b: string[] = [];
    if (dirty.length) {
      b.push(`작업 트리에 변경이 ${dirty.length}개 있어요 (${dirty.slice(0, 3).join(', ')}${dirty.length > 3 ? ' 등' : ''}). 앱은 변경을 지우지 않아요. 검토·정리한 뒤 다시 실행하세요.`);
    }
    if (branch !== rec.branch) b.push(`실행할 때 브랜치(${rec.branch})와 지금 브랜치(${branch})가 달라요.`);
    if (head !== rec.startHead) b.push(`실행 이후 HEAD가 바뀌었어요 (${rec.startHead.slice(0, 7)} → ${head.slice(0, 7)}).`);
    return b;
  }

  /**
   * 실행(start·restart·자동 재개) 공통 검사. 통과하면 화면과 같은 최신 상태를 돌려준다.
   * resume: Claude가 남긴 부분 수정을 이어가므로 깨끗한 작업 트리와 다음 작업용 원격 조건은 요구하지 않는다 (작업 트리는 예약과 비교한다).
   */
  private async runPreflight(root: string, wp: string, ct: string, resume = false) {
    await this.requireNoGitOp(root);
    const snap = await this.snapshot();
    const { pkg, task } = this.find(wp, ct);
    if (snap.errors.length) throw new UserError(`.workflow 파일 오류를 먼저 고치세요. ${snap.errors[0]}`);
    const pv = snap.packages.find((p) => p.id === wp)!;
    const view = pv.tasks.find((t) => t.id === ct)!;
    this.requireNotMerged(root, wp);
    this.requireNoLostBefore(pkg, ct, new Map(pv.tasks.filter((t) => t.lost).map((t) => [t.id, t.lost!])));
    this.requireGuideClear(pkg, ct, pv.guide);
    if (snap.claudeError) throw new UserError(snap.claudeError);
    if (view.state === 'done') throw new UserError(`${ct}는 이미 Commit됐어요 (${view.hash?.slice(0, 7)}).`);
    const firstUndone = pv.tasks.find((t) => t.state !== 'done');
    if (firstUndone && firstUndone.id !== ct) throw new UserError(`앞선 작업 ${firstUndone.id}를 먼저 완료하세요.`);
    if (snap.branch !== pkg.branch) throw new UserError(`현재 브랜치(${snap.branch})가 이 작업의 브랜치(${pkg.branch})와 달라요.`);
    if (resume) return { snap, pkg, task };
    if (!snap.clean) throw new UserError(`커밋하지 않은 변경이 있어 실행할 수 없어요: ${snap.dirtyFiles.slice(0, 5).join(', ')}`);
    const rv = snap.remote;
    if (rv?.rewriteNeeded) throw new UserError('Rebase로 이력이 바뀌어 원격 브랜치와 달라요. [이력 덮어쓰기 Push]를 하거나 확인한 뒤 실행하세요.');
    if (rv?.behind) throw new UserError(`원격 ${rv.remote}/${pkg.branch}에 로컬에 없는 Commit이 ${rv.behind}개 있어요. 먼저 받아온 뒤 실행하세요.`);
    if (snap.mode === 'team' && rv?.hasRemote && rv.ahead > 0) {
      throw new UserError(`Push하지 않은 Commit이 ${rv.ahead}개 있어요. team 모드에서는 Push한 뒤 다음 작업을 실행해요.`);
    }
    return { snap, pkg, task };
  }

  /** CT 실행. 새 Claude 세션을 만든다. 로그인 확인을 통과한 뒤에만 세션 기록을 남긴다. */
  async start(wp: string, ct: string, opts: RunOptions = {}): Promise<void> {
    const root = this.requireRoot();
    await this.prepareRun(async () => {
      const { snap, pkg, task } = await this.runPreflight(root, wp, ct);
      // 기존 기록을 덮어쓰지 않는다. 실패한 기록은 [새 세션으로 다시 실행]으로만 보관 후 다시 시작한다.
      if (this.store.getSession(root, wp, ct)) {
        throw new UserError(`${ct}에 이전 실행 기록이 있어요. [추가 작업]으로 이어가거나, 실패한 실행이면 [새 세션으로 다시 실행]을 쓰세요.`);
      }
      await this.requireClaudeLogin();
      this.launchNew(root, snap, pkg, task, opts);
    });
  }

  private launchNew(root: string, snap: Snapshot, pkg: PackageDef, task: TaskDef, opts: RunOptions) {
    const sessionId = crypto.randomUUID();
    this.store.setSession(root, pkg.id, task.id, { sessionId, branch: snap.branch, startHead: snap.head, runs: 0, extraAllow: [], autoResume: opts.autoResume === true || undefined, codexReview: opts.codexReview === true || undefined });
    this.launch(root, pkg, task, sessionId, false, buildTaskPrompt(pkg, task));
  }

  /**
   * 실패한 세션 기록을 보관(archivedSessions)하고 새 세션으로 다시 실행한다. 이전 세션 기록과 로그 파일은 지우지 않는다.
   * 조건: 마지막 실행이 성공이 아님, CT 미완료, 작업 트리 깨끗함, 실행할 때의 브랜치·HEAD 그대로, Claude 로그인.
   */
  async restart(wp: string, ct: string, expectedSessionId: string, opts: RunOptions = {}): Promise<void> {
    const root = this.requireRoot();
    await this.prepareRun(async () => {
      const rec = this.store.getSession(root, wp, ct);
      if (!rec) throw new UserError(`${ct}에 다시 실행할 실행 기록이 없어요. [Claude 실행]을 쓰세요.`);
      if (rec.sessionId !== expectedSessionId) throw new UserError('확인한 이후 실행 기록이 바뀌었어요. 화면을 새로 고친 뒤 다시 시도하세요.');
      if (rec.lastOutcome === 'success') throw new UserError(`${ct}의 마지막 실행은 성공했어요. 변경을 검토하거나 [추가 작업]을 쓰세요.`);
      const [branch, head, entries] = await Promise.all([currentBranch(root), headHash(root), status(root)]);
      const blockers = this.retryBlockers(rec, branch, head, entries.map((e) => e.path));
      if (blockers.length) throw new UserError(`새 세션으로 다시 실행할 수 없어요. ${blockers.join(' ')}`);
      // 미완료(done 아님)·앞선 CT 완료·Rebase/Merge/에디터 안내 등은 처음 실행과 같은 조건으로 검사한다.
      const { snap, pkg, task } = await this.runPreflight(root, wp, ct);
      await this.requireClaudeLogin();
      this.takeWait(root, wp, ct);
      this.store.archiveSession(root, wp, ct, `retry: ${rec.lastOutcome ?? 'unfinished'} 세션을 새 세션으로 다시 실행`);
      this.launchNew(root, snap, pkg, task, opts);
    });
  }

  // ───────────────────────── 한도 초기화 후 자동 재개 ─────────────────────────

  /** 직접 실행하기 전에 남은 예약의 실행 권한을 가져온다. 다른 앱 프로세스가 이미 이어갔으면 실행하지 않는다. */
  private takeWait(root: string, wp: string, ct: string) {
    const wait = this.store.getSession(root, wp, ct)?.wait;
    if (!wait) return;
    this.closeWait(root, wait, undefined);
  }

  /** 예약의 권한을 가져와 끝낸다. 취소도 권한을 가져와야 같은 예약을 읽어 둔 다른 앱 창이 나중에 실행하지 않는다. */
  private closeWait(root: string, wait: ResumeWait, note: string | undefined) {
    if (this.store.claimWait(wait.id) === 'taken') {
      this.takenWaits.add(wait.id);
      this.emit('resume-changed');
      throw new UserError('다른 앱 창에서 이 자동 재개 예약을 이미 처리했어요. 그 창에서 결과를 확인하세요. 열린 창이 없으면 앱을 다시 켜세요.');
    }
    this.endWait(root, wait, note);
    this.store.settleWait(wait.id);
  }

  /** 예약을 끝내고 이유를 남긴다. 그 사이 다른 예약으로 바뀌었으면 건드리지 않는다. */
  private endWait(root: string, wait: ResumeWait, note: string | undefined) {
    const rec = this.store.getSession(root, wait.wp, wait.ct);
    if (rec?.wait?.id !== wait.id) return;
    this.store.setSession(root, wait.wp, wait.ct, { ...rec, wait: undefined, resumeNote: note });
    this.emit('resume-changed');
  }

  /** Claude 실행에 영향을 주는 CT 계약과 실행 설정. PC마다 다른 실행 파일 위치는 넣지 않는다. */
  private runContract(root: string, pkg: PackageDef, task: TaskDef): string {
    const { claude, verifyTimeoutMinutes } = this.wf!.project;
    const parts = [pkg.branch, pkg.base, buildTaskPrompt(pkg, task), this.allowFor(root, pkg, task), this.protectedFor(pkg), task.verify, claude, verifyTimeoutMinutes];
    return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex');
  }

  /** 자동 재개를 선택한 실행이 성공하지 못하고 끝났을 때: 예약하거나, 예약하지 않은 이유를 남긴다. */
  private async afterStopped(root: string, pkg: PackageDef, task: TaskDef, contract: string, sessionId: string, runs: number, reason: RunStopReason, resetsAt?: number) {
    /** 끝난 뒤 직접 실행하거나 기록을 정리했으면 아무것도 덮어쓰지 않는다. */
    const current = () => {
      const rec = this.store.getSession(root, pkg.id, task.id);
      return rec?.sessionId === sessionId && rec.runs === runs && rec.autoResume && !this.active ? rec : undefined;
    };
    const note = (why: string) => {
      const rec = current();
      if (rec) this.store.setSession(root, pkg.id, task.id, { ...rec, resumeNote: `${why}. 자동 재개를 예약하지 않았어요. ${MANUAL_NEXT}` });
      this.emit('resume-changed');
    };
    if (reason !== 'limit') return note(NO_RESUME_REASON[reason] ?? '실행이 멈췄어요');
    const now = Date.now();
    if (!resetsAt || now - resetsAt > RESUME_PAST_MS || resetsAt - now > RESUME_MAX_WAIT_MS) return note('사용량 한도에 걸렸지만 받은 초기화 시각이 올바르지 않아요');
    // PC 시계가 빠르면 서버에서는 아직 초기화 전이라 같은 시각으로 다시 거절된다. 간격을 늘리며 정해진 횟수만 다시 예약한다.
    const early = resetsAt <= now ? (current()?.earlyResumes ?? 0) : undefined;
    if (early !== undefined && early >= RESUME_RETRY_STEPS.length) return note('초기화 시각이 지났는데도 사용량 한도로 계속 거절돼요. PC 시계가 맞는지 확인하세요');
    try {
      const [branch, tree] = await Promise.all([currentBranch(root), treeState(root)]);
      const rec = current();
      if (!rec) return;
      if (branch !== rec.branch || tree.head !== rec.startHead) return note('실행 중에 브랜치나 HEAD가 바뀌었어요');
      const wait: ResumeWait = {
        id: crypto.randomUUID(),
        repo: repoKey(root),
        wp: pkg.id,
        ct: task.id,
        sessionId,
        branch,
        head: tree.head,
        fingerprint: tree.fingerprint,
        contract,
        resetsAt,
        resumeAt: early === undefined ? resetsAt + resumeMarginMs() : now + resumeRetryMs(early),
        createdAt: new Date().toISOString(),
      };
      this.store.setSession(root, pkg.id, task.id, { ...rec, wait, resumeNote: undefined, earlyResumes: early === undefined ? undefined : early + 1 });
      this.emit('resume-changed');
      this.armResume();
    } catch (e) {
      note(`작업 트리를 확인하지 못했어요 (${(e as Error).message.split('\n')[0]})`);
    }
  }

  private pendingWaits(): ResumeWait[] {
    return this.root ? this.store.waits(this.root).filter((w) => !this.takenWaits.has(w.id)) : [];
  }

  /** 열린 저장소의 가장 이른 예약에 맞춰 타이머를 건다. 멈춰 있던 시간(절전)과 무관하게 매번 현재 시각으로 다시 판단한다. */
  private armResume(minDelay = 0) {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = undefined;
    if (this.disposed) return;
    const next = Math.min(...this.pendingWaits().map((w) => w.resumeAt));
    if (!Number.isFinite(next)) return;
    this.resumeTimer = setTimeout(() => void this.checkResume(), Math.min(RESUME_POLL_MS, Math.max(minDelay, next - Date.now(), 0)));
    this.resumeTimer.unref?.();
  }

  /** 시각이 지난 예약을 이어간다. 앱 시작·타이머·절전 복귀에서 부르며 겹쳐 불러도 하나씩만 실행한다. */
  async checkResume(): Promise<void> {
    if (this.resuming || this.disposed) return;
    this.resuming = true;
    try {
      const due = this.pendingWaits().find((w) => w.resumeAt <= Date.now());
      // 다른 작업 중이면 끝난 뒤 다시 확인한다.
      if (due && !this.busy()) await this.resumeRun(this.requireRoot(), due);
    } finally {
      this.resuming = false;
      this.armResume(1000);
    }
  }

  private async resumeRun(root: string, wait: ResumeWait): Promise<void> {
    try {
      await this.prepareRun(async () => {
        const rec = this.store.getSession(root, wait.wp, wait.ct);
        if (rec?.wait?.id !== wait.id) return;
        if (wait.repo !== repoKey(root) || rec.sessionId !== wait.sessionId) throw new UserError('예약한 저장소나 세션이 지금 기록과 달라요.');
        const { pkg, task } = await this.runPreflight(root, wait.wp, wait.ct, true);
        await this.requireClaudeLogin(true);
        if (this.runContract(root, pkg, task) !== wait.contract) throw new UserError('대기하는 동안 CT 정의나 실행 설정이 바뀌었어요.');
        const [branch, tree] = await Promise.all([currentBranch(root), treeState(root)]);
        if (branch !== wait.branch) throw new UserError(`대기하는 동안 브랜치가 바뀌었어요 (${wait.branch} → ${branch}).`);
        if (!tree.head) throw new RetryableError('Git에서 HEAD를 읽지 못했어요.');
        if (tree.head !== wait.head) throw new UserError(`대기하는 동안 HEAD가 바뀌었어요 (${wait.head.slice(0, 7)} → ${tree.head.slice(0, 7)}).`);
        if (tree.fingerprint !== wait.fingerprint) throw new UserError('대기하는 동안 작업 트리의 파일이 바뀌었어요.');
        // 앱을 끝내는 중이면 예약을 남겨 다음 실행에서 이어간다.
        if (this.disposed) return;
        // 검사하는 사이 취소했으면 실행하지 않는다. 여기부터 실행까지는 비동기 작업이 없어 다른 실행이 끼어들지 못한다.
        if (this.store.getSession(root, wait.wp, wait.ct)?.wait?.id !== wait.id) return;
        const claim = this.store.claimWait(wait.id);
        if (claim === 'taken') {
          this.takenWaits.add(wait.id);
          this.emit('resume-changed');
          return;
        }
        if (claim === 'done') throw new UserError('이미 처리한 예약이에요.');
        this.endWait(root, wait, undefined);
        this.store.settleWait(wait.id);
        this.launch(root, pkg, task, wait.sessionId, true, buildResumePrompt(task), { text: '', allowPaths: [], auto: true });
      });
    } catch (e) {
      if ((!(e instanceof UserError) || e instanceof RetryableError) && this.postponeWait(root, wait, e as Error)) return;
      this.endWait(root, wait, `자동으로 이어가지 않았어요. ${(e as Error).message} ${MANUAL_NEXT}`);
    }
  }

  /** 일시적인 오류로 확인하지 못한 예약을 미룬다. 정해진 횟수를 다 썼으면 false. */
  private postponeWait(root: string, wait: ResumeWait, e: Error): boolean {
    const rec = this.store.getSession(root, wait.wp, wait.ct);
    const n = wait.retries ?? 0;
    if (rec?.wait?.id !== wait.id || this.disposed) return true;
    if (n >= RESUME_RETRY_STEPS.length) return false;
    const resumeNote = `재개 전 확인이 일시적으로 실패해 잠시 뒤 다시 시도해요 (${n + 1}/${RESUME_RETRY_STEPS.length}). ${e.message.split('\n')[0]}`;
    this.store.setSession(root, wait.wp, wait.ct, { ...rec, wait: { ...wait, retries: n + 1, resumeAt: Date.now() + resumeRetryMs(n) }, resumeNote });
    this.emit('resume-changed');
    return true;
  }

  /** 자동 재개 예약 취소. 수정한 파일·세션·로그는 그대로 두고 기존 수동 흐름으로 이어간다. */
  cancelResume(wp: string, ct: string, id: string): void {
    const root = this.requireRoot();
    const wait = this.store.getSession(root, wp, ct)?.wait;
    if (!wait || wait.id !== id || this.takenWaits.has(id)) throw new UserError('취소할 자동 재개 예약이 없어요. 이미 이어갔거나 끝난 예약이에요.');
    this.closeWait(root, wait, `자동 재개 예약을 취소했어요. ${MANUAL_NEXT}`);
    this.armResume();
  }

  /** 앱을 끝낼 때 타이머를 정리한다. 예약은 저장돼 있어 다음 실행에서 다시 확인한다. */
  /** 앱을 끄기 전에 기다릴 정리. 먼저 새 실행(예약 재개·자동 검토)을 막고, 앱이 시작한 PIE를 끝낸다. 예약은 남아 다음 실행에서 이어간다. */
  async prepareQuit(): Promise<void> {
    this.disposed = true;
    clearTimeout(this.resumeTimer);
    this.resumeTimer = undefined;
    await this.stopPie('앱을 꺼 PIE 위임을 멈췄어요.');
  }

  dispose() {
    this.disposed = true;
    this.stopReview('앱을 꺼 검토를 중단했어요.');
    void this.stopPie('앱을 꺼 PIE 위임을 멈췄어요.');
    this.design.dispose();
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = undefined;
  }

  /** 같은 세션으로 수정 요청 */
  async revise(wp: string, ct: string, req: ReviseRequest): Promise<void> {
    const root = this.requireRoot();
    await this.prepareRun(() => this.reviseRun(root, wp, ct, req));
  }

  private async reviseRun(root: string, wp: string, ct: string, req: ReviseRequest): Promise<void> {
    await this.requireNoGitOp(root);
    this.reload();
    const { pkg, task } = this.find(wp, ct);
    this.requireNotMerged(root, wp);
    this.requireNoLostBefore(pkg, ct, await this.lostAfterRebase(root, pkg));
    this.requireGuideClear(pkg, ct, await this.guideView(root, pkg, await deriveDone(root, pkg, this.wf!.project), false));
    const rec = this.store.getSession(root, wp, ct);
    if (!rec) throw new UserError(`${ct}의 Claude 세션이 없어요. 먼저 실행하세요.`);
    const [branch, head] = await Promise.all([currentBranch(root), headHash(root)]);
    if (branch !== rec.branch || head !== rec.startHead) {
      throw new UserError('실행 이후 브랜치나 HEAD가 바뀌어 같은 세션으로 이어갈 수 없어요.');
    }
    // 허용 경로 기록 등 아무것도 바꾸기 전에 로그인부터 확인한다.
    await this.requireClaudeLogin();

    const parts: string[] = [];
    let attachedCheck: string | undefined;
    const allowPaths = req.allowPaths.map(normalizePath).filter(Boolean);
    if (allowPaths.length) {
      const classify = makeClassifier(task.allow, this.protectedFor(pkg));
      const prot = allowPaths.filter((p) => classify(p) === 'protected');
      if (prot.length) throw new UserError(`보호 경로는 허용할 수 없어요: ${prot.join(', ')}`);
      const extra = Array.from(new Set([...(rec.extraAllow ?? []), ...allowPaths]));
      this.store.setSession(root, wp, ct, { ...(this.store.getSession(root, wp, ct) ?? rec), extraAllow: extra });
      parts.push(`사용자가 이번 작업에 다음 경로 수정을 추가로 허용했다:\n${allowPaths.map((p) => `- ${p}`).join('\n')}\n앞서 거부된 편집이 필요했다면 이어서 진행하라.`);
    }
    if (req.text.trim()) parts.push(req.text.trim());
    if (req.attachFailureLog) {
      const v = this.store.getVerify(root, wp, ct);
      const failed = v?.results.find((r) => r.outcome !== 'passed' && r.outcome !== 'skipped');
      if (!failed) throw new UserError('첨부할 검증 실패 로그가 없어요.');
      attachedCheck = failed.name;
      const lines = failed.tail.trimEnd().split(/\r?\n/).slice(-FAILURE_LOG_LINES).join('\n');
      parts.push(`검증 "${failed.name}" (\`${failed.command}\`)이 실패했다 (종료 코드 ${failed.exitCode}). 마지막 출력:\n\`\`\`\n${lines}\n\`\`\``);
    }
    if (!parts.length) throw new UserError('추가 작업 내용을 입력하세요.');
    // 직접 이어가면 남은 자동 재개 예약은 끝난다. 자동 재개와 Codex 자동 검토 선택도 이 실행에는 적용하지 않는다.
    this.takeWait(root, wp, ct);
    this.store.setSession(root, wp, ct, { ...(this.store.getSession(root, wp, ct) ?? rec), autoResume: undefined, codexReview: undefined });
    this.launch(root, pkg, task, rec.sessionId, true, buildRevisePrompt(parts.join('\n\n')), { text: req.text.trim(), attachedCheck, allowPaths });
  }

  cancel(): void {
    if (!this.active) throw new UserError('실행 중인 작업이 없어요.');
    this.active.run.cancel();
  }

  private launch(root: string, pkg: PackageDef, task: TaskDef, sessionId: string, resume: boolean, prompt: string, request?: RunRequest) {
    const protect = this.protectedFor(pkg);
    const allow = this.allowFor(root, pkg, task);
    const run = new ClaudeRun({
      exe: this.claudeExe!,
      cwd: root,
      prompt,
      systemAppend: SYSTEM_RULES,
      sessionId,
      resume,
      allow,
      protect,
      maxTurns: this.wf!.project.claude.maxTurns,
      model: this.wf!.project.claude.model,
      timeoutMs: this.wf!.project.claude.timeoutMinutes * 60_000,
      logFile: this.store.logFile(pkg.id, task.id, sessionId),
      logInfo: { repo: repoKey(root), request },
      classify: makeClassifier(allow, protect),
    });
    run.on('limit', (info: Record<string, unknown>) => this.noteClaudeLimit(info));
    const contract = this.runContract(root, pkg, task);
    this.stopReview('Claude 실행을 새로 시작해 검토를 중단했어요.');
    this.active = { wp: pkg.id, ct: task.id, sessionId, run };
    const prev = this.store.getSession(root, pkg.id, task.id);
    if (prev?.resumeNote || prev?.verifyNote) this.store.setSession(root, pkg.id, task.id, { ...prev, resumeNote: undefined, verifyNote: undefined });
    const label = request?.auto ? 'Claude 자동 재개 실행 중' : resume ? 'Claude 추가 작업 실행 중' : 'Claude 실행 중';
    const actId = this.beginActivity({ kind: 'claude', label, wp: pkg.id, target: task.id, cancellable: true });
    run.on('event', (event: RunEvent) => {
      if (event.type !== 'started' && event.type !== 'done') this.touchActivity(actId);
      if (event.type === 'done') {
        this.active = undefined;
        this.logClosed = run.logClosed;
        this.endActivity(actId);
        const rec = this.store.getSession(root, pkg.id, task.id);
        if (rec) this.store.setSession(root, pkg.id, task.id, { ...rec, runs: rec.runs + 1, lastOutcome: event.outcome });
        if (rec?.autoResume && event.reason && event.reason !== 'cancelled') {
          void this.afterStopped(root, pkg, task, contract, sessionId, rec.runs + 1, event.reason, event.resetsAt);
        }
      }
      const msg: RunEventMessage = { wp: pkg.id, ct: task.id, event, seq: ++this.runSeq };
      // 새 실행이면 로그를 새로 시작하고, 수정 요청은 이어 붙인다 (화면과 같은 규칙).
      const logKey = `${pkg.id}/${task.id}`;
      if (event.type === 'started' && !event.resume) this.runLogs.set(logKey, []);
      const buf = this.runLogs.get(logKey) ?? [];
      buf.push(msg);
      if (buf.length > WorkflowService.RUN_LOG_MAX) buf.splice(0, buf.length - WorkflowService.RUN_LOG_MAX);
      this.runLogs.set(logKey, buf);
      this.emit('run-event', msg);
      // Claude가 정상 종료하고 변경이 있으면 검증을 자동으로 시작한다.
      if (event.type === 'done' && event.outcome === 'success' && task.verify.some((v) => v.kind === 'run')) {
        status(root)
          .then((entries) => (entries.length ? this.verify(pkg.id, task.id) : undefined))
          .catch((e: Error) => {
            // 그 사이 직접 검증이나 추가 작업을 시작했으면 그 결과를 따른다.
            if (this.verifying || this.active || this.preparing) return;
            this.setVerifyNote(root, pkg.id, task.id, `검증을 시작하지 못했어요: ${e.message}`);
            this.emit('resume-changed');
          });
      }
    });
    run.start();
  }

  /**
   * CT의 작업 대화. 세션별 실행 로그에서 읽어 시간순으로 돌려준다. 로그 폴더는 저장소끼리 함께 쓰므로
   * 로그에 이 저장소가 적혀 있거나, (이전 버전 로그) 이 저장소의 현재·보관 세션 기록에 있는 것만 보여 준다.
   */
  async conversation(wp: string, ct: string): Promise<ConversationSession[]> {
    const root = this.requireRoot();
    await this.logClosed;
    const current = this.store.getSession(root, wp, ct)?.sessionId;
    const archived = new Set(this.store.archivedSessions(root, wp, ct).map((a) => a.sessionId));
    const out: ConversationSession[] = [];
    for (const { sessionId, file } of this.store.sessionLogs(wp, ct)) {
      const log = await readSessionLog(file);
      if (!log?.turns.length) continue;
      const known = sessionId === current || archived.has(sessionId);
      if (log.repo ? log.repo !== repoKey(root) : !known) continue;
      const turns = log.turns.map((t) => ({ ...t }));
      const last = turns[turns.length - 1];
      if (!last.outcome && this.active?.sessionId === sessionId) last.running = true;
      out.push({ sessionId, status: sessionId === current ? 'current' : archived.has(sessionId) ? 'archived' : 'closed', turns });
    }
    return out.sort((a, b) => a.turns[0].startedAt.localeCompare(b.turns[0].startedAt));
  }

  // ───────────────────────── 검증 ─────────────────────────

  private setVerifyNote(root: string, wp: string, ct: string, note: string | undefined) {
    const rec = this.store.getSession(root, wp, ct);
    if (rec && rec.verifyNote !== note) this.store.setSession(root, wp, ct, { ...rec, verifyNote: note });
  }

  private verifyItems(wp: string, scope: string): VerifyItem[] {
    if (scope === PACKAGE_SCOPE) return this.pkgOf(wp).verify;
    return this.find(wp, scope).task.verify;
  }

  async verifyView(wp: string, scope: string, fingerprint?: string): Promise<VerifyView> {
    const root = this.requireRoot();
    const items = this.verifyItems(wp, scope);
    const rec = this.store.getVerify(root, wp, scope);
    const fp = fingerprint ?? (await treeFingerprint(root));
    const fresh = !!rec && rec.fingerprint === fp;
    const runCount = items.filter((i) => i.kind === 'run').length;
    const passed = runCount === 0 || (fresh && rec!.results.length === runCount && rec!.results.every((r) => r.outcome === 'passed'));
    const note = scope === PACKAGE_SCOPE ? undefined : this.store.getSession(root, wp, scope)?.verifyNote;
    return { items, results: rec?.results, fresh, passed, at: rec?.at, logFile: rec?.logFile, note };
  }

  /** 검증 명령 실행. scope는 CT id 또는 PACKAGE_SCOPE(통합 검증). */
  async verify(wp: string, scope: string): Promise<void> {
    const root = this.requireRoot();
    this.requireIdle();
    await this.requireNoGitOp(root);
    this.reload();
    const pkg = this.pkgOf(wp);
    if ((await currentBranch(root)) !== pkg.branch) throw new UserError(`${pkg.branch} 브랜치에서만 검증할 수 있어요.`);
    if (scope === PACKAGE_SCOPE) {
      const done = await deriveDone(root, pkg, this.wf!.project);
      const left = pkg.tasks.filter((t) => !done.has(t.id));
      if (left.length) throw new UserError(`아직 Commit되지 않은 작업이 있어요: ${left.map((t) => t.id).join(', ')}`);
      if ((await status(root)).length) throw new UserError('미커밋 변경이 있어 통합 검증을 할 수 없어요.');
    } else if (!this.store.getSession(root, wp, scope)) {
      throw new UserError(`${scope}는 검토 중인 작업이 아니에요.`);
    }
    const items = this.verifyItems(wp, scope).filter((i) => i.kind === 'run');
    if (!items.length) throw new UserError('실행할 검증 명령이 없어요.');

    const fingerprint = await treeFingerprint(root);
    const logFile = this.store.verifyLogFile(wp, scope);
    // Unreal 프로젝트면 PC마다 다른 엔진 경로를 UE_ROOT로 넘겨 검증 명령이 절대 경로에 의존하지 않게 한다.
    const ue = detectUnreal(root);
    const env = ue.engineRoot && !process.env.UE_ROOT ? { UE_ROOT: ue.engineRoot } : undefined;
    const run = new VerifyRun({ cwd: root, items, timeoutMs: this.wf!.project.verifyTimeoutMinutes * 60_000, logFile, env });
    // 위 검사를 하는 사이에 다른 실행이 시작됐으면 함께 돌리지 않는다.
    this.requireIdle();
    this.verifying = { wp, scope, run };
    try {
      await run.open();
    } catch (e) {
      this.verifying = undefined;
      throw new UserError(`검증 로그 파일을 만들지 못했어요: ${(e as Error).message}`);
    }
    if (scope !== PACKAGE_SCOPE) this.setVerifyNote(root, wp, scope, undefined);
    const actId = this.beginActivity({ kind: 'verify', label: scope === PACKAGE_SCOPE ? '통합 검증 실행 중' : '검증 실행 중', wp, target: scope, cancellable: true });
    run.on('event', async (event: VerifyEvent) => {
      if (event.type === 'output' || event.type === 'check-start') this.touchActivity(actId);
      if (event.type === 'check-start') {
        const a = this.acts.get(actId);
        if (a) a.detail = `${event.index + 1}/${items.length} ${event.name}`;
      }
      if (event.type === 'done') {
        // 검증 도중 작업 트리가 바뀌었으면 어떤 내용을 검사한 결과인지 알 수 없으므로 현재 내용의 결과로 인정하지 않는다 (지문이 절대 맞지 않게 남긴다).
        const after = await treeFingerprint(root).catch(() => '');
        if (event.outcome !== 'cancelled') {
          const same = after === fingerprint;
          this.store.setVerify(root, wp, scope, { fingerprint: same ? fingerprint : `changed:${fingerprint}`, results: event.results, at: new Date().toISOString(), logFile });
          // 이 실행에서 Codex 자동 검토를 골랐으면, 통과한 내용 그대로일 때만 이어서 검토한다 (읽기 전용).
          if (same && event.outcome === 'passed' && scope !== PACKAGE_SCOPE) void this.autoReview(root, wp, scope, fingerprint);
          if (!same && scope !== PACKAGE_SCOPE) this.setVerifyNote(root, wp, scope, '검증하는 동안 파일이 바뀌어 이 결과를 지금 내용의 결과로 쓰지 않아요. 다시 검증하세요.');
        }
        this.verifying = undefined;
        this.endActivity(actId);
      }
      const msg: VerifyEventMessage = { wp, scope, event };
      this.emit('verify-event', msg);
    });
    run.start().catch((e: Error) => {
      this.verifying = undefined;
      this.endActivity(actId);
      if (scope !== PACKAGE_SCOPE) this.setVerifyNote(root, wp, scope, `검증을 끝내지 못했어요: ${e.message}`);
      this.emit('verify-event', { wp, scope, event: { type: 'done', outcome: 'failed', results: [], logFile } } satisfies VerifyEventMessage);
    });
  }

  cancelVerify(): void {
    if (!this.verifying) throw new UserError('실행 중인 검증이 없어요.');
    this.verifying.run.cancel();
  }

  // ───────────────────────── Codex 코드 검토 ─────────────────────────

  /** 검토 결과를 묶어 둘 CT 계약 (목표·완료 조건·허용 경로·검증) */
  private reviewContract(root: string, pkg: PackageDef, task: TaskDef): string {
    const parts = [buildTaskPrompt(pkg, task), this.allowFor(root, pkg, task), this.protectedFor(pkg), task.verify];
    return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex');
  }

  /** 진행 중인 검토를 끝내고 기록한다. 이미 끝났거나 다른 검토로 바뀌었으면 무시한다. */
  private endReview(r: NonNullable<WorkflowService['reviewing']>, patch: Partial<CodexReviewRecord>) {
    if (this.reviewing !== r) return;
    this.reviewing = undefined;
    if (r.actId !== undefined) this.endActivity(r.actId);
    const rec = this.store.getSession(r.root, r.wp, r.ct);
    if (rec?.review?.id === r.id) this.store.setSession(r.root, r.wp, r.ct, { ...rec, review: { ...rec.review, ...patch, finishedAt: new Date().toISOString() } });
    this.emit('resume-changed');
  }

  private stopReview(why: string) {
    const r = this.reviewing;
    if (!r) return;
    // 요청을 보내기 전이면 검토한 것으로 치지 않는다.
    this.endReview(r, r.sent ? { status: 'cancelled', error: why } : { status: 'skipped', error: `${why} ${CODEX_AGAIN}` });
    r.abort.abort();
  }

  cancelCodexReview(): void {
    if (!this.reviewing) throw new UserError('진행 중인 Codex 검토가 없어요.');
    this.stopReview('검토를 취소했어요.');
  }

  /** 결과 없이 끝난 검토인지. 다른 앱 창이 아직 검토 중이면 끝난 것이 아니다. */
  private reviewEnded(v: CodexReviewRecord): boolean {
    if (v.status !== 'running') return v.status === 'error' || v.status === 'cancelled';
    if (this.reviewing?.id === v.id) return false;
    // 꺼진 앱의 번호를 다른 프로그램이 이어 쓸 수 있어, 오래된 기록은 끝난 것으로 본다.
    if (!v.pid || v.pid === process.pid || Date.now() - Date.parse(v.startedAt) > 60 * 60_000) return true;
    try {
      process.kill(v.pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }

  /** 결과를 받지 못한 검토를 같은 내용으로 다시 요청한다. 사용자가 고를 때만 부르며, 누를 때마다 요청은 한 번이다. */
  async retryCodexReview(wp: string, ct: string): Promise<void> {
    const root = this.requireRoot();
    this.requireIdle();
    const { view } = await this.review(wp, ct);
    this.requireIdle();
    if (!view.codexReview?.canRetry) throw new UserError('다시 요청할 수 있는 Codex 검토가 없어요. 변경이나 검증 결과가 바뀌었으면 검증을 다시 실행하세요.');
    void this.autoReview(root, wp, ct, view.fingerprint, true);
  }

  /**
   * 자동 검증이 통과한 직후 부른다. 선택한 실행이고 Claude가 정상 종료했으며, 같은 실행·같은 내용의 요청을 아직 보내지 않았을 때만 시작한다.
   * 요청을 보내기 직전에 대상과 검증 결과가 그대로인지 다시 확인하고, 여러 앱이 겹치면 하나만 보낸다.
   * 결과를 보여 주기만 한다. 실패해도 변경과 검증 결과는 건드리지 않는다.
   */
  private async autoReview(root: string, wp: string, ct: string, fingerprint: string, retry = false): Promise<void> {
    const rec = this.store.getSession(root, wp, ct);
    if (!rec?.codexReview || rec.lastOutcome !== 'success' || this.disposed) return;
    const prev = rec.review;
    const found = this.find(wp, ct);
    const contract = this.reviewContract(root, found.pkg, found.task);
    const same = prev && prev.run === rec.runs && prev.fingerprint === fingerprint && prev.contract === contract;
    // 결과를 받지 못한 요청은 사용자가 직접 고를 때만 다시 보낸다.
    if (retry ? !same || !this.reviewEnded(prev) : same && (!prev.unsent || this.reviewing?.id === prev.id)) return;
    const attempt = same ? (prev.attempt ?? 0) + (retry && !prev.unsent ? 1 : 0) : 0;
    this.stopReview('새 내용을 검토하려고 중단했어요.');
    const r: NonNullable<WorkflowService['reviewing']> = { root, wp, ct, id: crypto.randomUUID(), abort: new AbortController() };
    const key = [repoKey(root), wp, ct, rec.sessionId, String(rec.runs), fingerprint, contract, ...(attempt ? [`retry-${attempt}`] : [])];
    this.reviewing = r;
    // 여기까지 비동기 작업이 없어 같은 내용의 검토가 겹쳐 시작되지 않는다.
    this.store.setSession(root, wp, ct, { ...rec, review: { id: r.id, run: rec.runs, fingerprint, contract, attempt: attempt || undefined, pid: process.pid, unsent: true, status: 'running', startedAt: new Date().toISOString() } });
    r.actId = this.beginActivity({ kind: 'review', label: 'Codex 코드 검토 중', wp, target: ct, cancellable: true });
    try {
      const { view } = await this.review(wp, ct);
      if (this.reviewing !== r) return;
      if (this.store.reviewClaimed(key)) throw new ReviewSkipped(CODEX_TAKEN);
      if (view.fingerprint !== fingerprint || !view.files.length) throw new ReviewSkipped(CODEX_STALE);
      const input = buildReviewInput(found.pkg, found.task, this.allowFor(root, found.pkg, found.task), view.files, view.verify);
      const raw = await this.design.codex.turn({
        cwd: root,
        instructions: REVIEW_INSTRUCTIONS,
        text: () => input,
        schema: REVIEW_SCHEMA,
        signal: r.abort.signal,
        onThread: () => {},
        ready: async () => {
          const branch = await currentBranch(root);
          const tree = await treeState(root);
          if (this.reviewing !== r) return; // 중단한 요청은 보내지 않는다
          let same = branch === rec.branch && tree.head === rec.startHead && tree.fingerprint === fingerprint;
          try {
            this.reload();
            const now = this.find(wp, ct);
            same &&= this.reviewContract(root, now.pkg, now.task) === contract && (await this.verifyView(wp, ct, tree.fingerprint)).passed;
          } catch {
            same = false; // 작업 정의를 읽을 수 없게 바뀌었다
          }
          if (!same) throw new ReviewSkipped(CODEX_STALE);
        },
        claim: () => {
          if (!this.store.claimReview(key)) throw new ReviewSkipped(CODEX_TAKEN);
          r.sent = true;
          const cur = this.store.getSession(root, wp, ct);
          if (cur?.review?.id === r.id) this.store.setSession(root, wp, ct, { ...cur, review: { ...cur.review, unsent: undefined } });
        },
        onText: () => this.touchActivity(r.actId!),
        onActivity: (label) => {
          const a = this.acts.get(r.actId!);
          if (a) a.detail = label;
          this.touchActivity(r.actId!);
        },
      });
      const binaries = view.files.filter((f) => f.binary).map((f) => f.path);
      this.endReview(r, { status: 'done', ...parseReview(root, raw), binaries: binaries.length ? binaries : undefined });
    } catch (e) {
      const error = (e as Error).message;
      if (e instanceof ReviewSkipped) this.endReview(r, { status: 'skipped', error });
      else this.endReview(r, { status: 'error', error: r.sent ? error : `${error} ${CODEX_AGAIN}` });
    }
  }

  /** 검토 화면에 보여 줄 Codex 검토 상태. 시작하지 않은 이유는 저장하지 않고 지금 상태에서 구한다. */
  private codexReviewView(root: string, pkg: PackageDef, task: TaskDef, rec: SessionRecord | undefined, verify: VerifyView, tree: TreeState): CodexReviewView | undefined {
    const v = rec?.review;
    if (v && v.status !== 'skipped') {
      const fresh = v.fingerprint === tree.fingerprint && v.contract === this.reviewContract(root, pkg, task);
      const at = v.finishedAt ?? v.startedAt;
      const canRetry = (fresh && verify.passed && !!rec!.codexReview && rec!.lastOutcome === 'success' && v.run === rec!.runs && this.reviewEnded(v)) || undefined;
      if (v.status === 'running' && this.reviewing?.id !== v.id) {
        if (!this.reviewEnded(v)) return { status: 'waiting', fresh, reason: '다른 앱 창에서 검토하고 있어요. 결과는 그 창에서 확인하세요.', at };
        return { status: 'error', fresh, reason: '검토를 마치기 전에 앱이 꺼졌어요.', at, canRetry };
      }
      return { status: v.status, fresh, canRetry, reason: v.error, summary: v.summary, findings: v.findings, binaries: v.binaries, at };
    }
    if (!rec?.codexReview) return undefined;
    const because = (reason: string, status: 'waiting' | 'skipped' = 'skipped'): CodexReviewView => ({ status, fresh: true, reason });
    if (rec.wait && !this.takenWaits.has(rec.wait.id)) return because('한도 초기화 후 이어서 실행하고 자동 검증을 통과하면 검토해요.', 'waiting');
    if (rec.lastOutcome !== 'success') return because('Claude가 정상 종료하지 않아 검토하지 않았어요.');
    if (!verify.items.some((i) => i.kind === 'run')) return because('이 작업에 자동 검증 명령이 없어 검토하지 않았어요.');
    if (!tree.entries.length) return because('변경이 없어 검토하지 않았어요.');
    if (this.verifying?.wp === pkg.id && this.verifying.scope === task.id) return because('자동 검증을 통과하면 검토해요.', 'waiting');
    if (!verify.results) return because('자동 검증이 끝나지 않아(시작 실패·취소·미실행) 검토하지 않았어요.');
    if (!verify.fresh) return because('자동 검증 결과가 지금 내용의 것이 아니어서 검토하지 않았어요. 검증을 다시 실행해 통과하면 검토해요.');
    if (!verify.passed) return because('자동 검증을 통과하지 못해 검토하지 않았어요.');
    if (v?.error) return because(v.error); // 검증은 유효한데 요청을 보내지 않은 이유
    return because('자동 검증은 통과했지만 검토를 시작하지 못했어요. 검증을 다시 실행하면 검토해요.');
  }

  // ───────────────────────── 변경 검토·Commit ─────────────────────────

  /** 파일별 Diff 캐시. 내용이 같은 파일은 다시 읽지 않는다 (창 포커스마다 조회하므로). */
  private diffCache = new Map<string, { key: string; binary: boolean; diff: string }>();
  /** 캐시를 쓰지 않고 실제로 Diff를 읽은 횟수 */
  private diffReads = 0;

  /** 현재 작업 트리 변경과 Commit 차단 사유 */
  async changes(wp: string, ct: string): Promise<ChangesView> {
    return (await this.review(wp, ct)).view;
  }

  /**
   * 변경 파일과, 그 내용을 나타내는 작업 트리 지문을 함께 읽는다.
   * Diff를 읽는 도중 파일이 바뀌면 화면의 내용과 지문이 어긋나므로 다시 읽고, 계속 바뀌면 stable=false로 알린다.
   */
  private async readChanges(root: string, describe: (e: StatusEntry, t: TreeState) => Promise<ChangedFile>) {
    let tree = await treeState(root);
    for (let i = 0; ; i++) {
      const files: ChangedFile[] = [];
      const before = this.diffReads;
      for (const e of tree.entries) {
        // 스테이징 기록만 남고 내용은 HEAD로 되돌아온 파일은 변경이 아니다.
        const staged = e.x !== ' ' && e.x !== '?';
        if (staged && !tree.versions.has(e.path) && !(e.origPath && tree.versions.has(e.origPath))) continue;
        files.push(await describe(e, tree));
      }
      const paths = new Set(files.map((f) => f.path));
      for (const p of this.diffCache.keys()) if (!paths.has(p)) this.diffCache.delete(p);
      if (this.diffReads === before) return { tree, files, stable: true };
      const after = await treeState(root);
      if (after.fingerprint === tree.fingerprint) return { tree, files, stable: true };
      if (i >= 2) return { tree, files, stable: false };
      tree = after;
    }
  }

  private async review(wp: string, ct: string): Promise<{ view: ChangesView; paths: string[] }> {
    const root = this.requireRoot();
    this.reload();
    const { pkg, task } = this.find(wp, ct);
    const extra = this.store.getSession(root, wp, ct)?.extraAllow ?? [];
    const classify = makeClassifier(task.allow, this.protectedFor(pkg));
    const classifyExtra = makeClassifier([...task.allow, ...extra], this.protectedFor(pkg));
    const { tree, files, stable } = await this.readChanges(root, (e, t) => this.describeChange(root, e, t, classify, classifyExtra));
    const { head } = tree;
    const branch = await currentBranch(root);

    const blockers: string[] = [];
    if (!stable) blockers.push('파일이 계속 바뀌고 있어 변경 목록을 확정하지 못했어요. 저장이 끝난 뒤 새로고침하세요.');
    const b = this.busy();
    if (b) blockers.push(b);
    const op = await gitOpState(root);
    if (op.kind) blockers.push(`진행 중인 Git ${op.kind} 작업이 있어요.`);
    const rec = this.store.getSession(root, wp, ct);
    if (!rec) blockers.push('이 작업의 Claude 실행 기록이 없어요.');
    else {
      if (branch !== rec.branch) blockers.push(`브랜치가 실행 중에 바뀌었어요 (${rec.branch} → ${branch}).`);
      if (head !== rec.startHead) blockers.push(`HEAD가 실행 중에 바뀌었어요 (${rec.startHead.slice(0, 7)} → ${head.slice(0, 7)}).`);
    }
    if (files.length === 0) blockers.push('Commit할 변경이 없어요.');
    // before_commit: 이 CT의 에디터 작업(에셋 변경)을 마치기 전에는 Commit하지 않는다. commit()도 이 목록으로 다시 막는다.
    const guidePending = this.pendingCommitGuide(ct, await this.guideView(root, pkg, await deriveDone(root, pkg, this.wf!.project), false));
    if (guidePending) blockers.push(guideBlockText(guidePending, `${ct}를 Commit할 수 있어요`));
    // Claude는 보호 경로를 편집할 수 없으므로(권한 거부, 셸 없음) 여기 남은 보호 경로 변경은 사람이 한 것이다.
    // 계획 파일(.workflow)만 따로 Commit하도록 막고, 나머지는 사람이 직접 확인하면 포함할 수 있다.
    const plan = files.filter((f) => f.path.startsWith('.workflow/') || f.origPath?.startsWith('.workflow/'));
    if (plan.length) blockers.push(`계획 파일 변경이 섞여 있어요: ${plan.map((f) => f.path).join(', ')}. 작업 Commit과 분리해 주세요.`);
    const protectedFiles = files.filter((f) => f.category === 'protected' && !plan.includes(f)).map((f) => f.path);

    const verify = await this.verifyView(wp, ct, tree.fingerprint);
    if (!verify.passed) {
      if (!verify.results) blockers.push('검증을 아직 실행하지 않았어요.');
      else if (!verify.fresh) blockers.push('검증 이후 변경이 생겼어요. 검증을 다시 실행하세요.');
      else blockers.push('검증을 통과하지 못했어요.');
    }

    // 스테이징 기록만 남은 경로까지 넣어야 Commit할 때 index가 화면의 내용과 같아진다.
    const paths = [...new Set(tree.entries.flatMap((e) => (e.origPath ? [e.path, e.origPath] : [e.path])))];
    const view: ChangesView = {
      root,
      branch,
      head,
      dirty: tree.entries.length > 0,
      fingerprint: stable ? tree.fingerprint : '',
      files,
      blockers,
      needsOutOfScopeApproval: files.some((f) => f.category === 'outOfScope'),
      protectedFiles,
      needsBinaryAck: files.some((f) => f.binary),
      verify,
      codexReview: this.codexReviewView(root, pkg, task, rec, verify, tree),
      commitSubject: task.title,
      commitTrailers: [`${TRAILER_PACKAGE}: ${pkg.id}`, `${TRAILER_TASK}: ${task.id}`],
    };
    return { view, paths };
  }

  private async describeChange(
    root: string,
    e: StatusEntry,
    tree: TreeState,
    classify: ReturnType<typeof makeClassifier>,
    classifyExtra: ReturnType<typeof makeClassifier>,
  ): Promise<ChangedFile> {
    const p = normalizePath(e.path);
    let st: ChangedFile['status'];
    if (e.x === '?' || e.x === 'A') st = 'added';
    else if (e.x === 'D' || e.y === 'D') st = 'deleted';
    else if (e.x === 'R') st = 'renamed';
    else st = 'modified';

    // 이름 변경은 원래 경로도 범위 검사를 한다.
    const worst = (fn: ReturnType<typeof makeClassifier>) => {
      let c = fn(p);
      if (e.origPath) {
        const o = fn(e.origPath);
        if (o === 'protected' || (o === 'outOfScope' && c === 'allowed')) c = o;
      }
      return c;
    };
    const base = worst(classify);
    const withExtra = worst(classifyExtra);
    const extraAllowed = base === 'outOfScope' && withExtra === 'allowed';
    const category = extraAllowed ? 'allowed' : base;

    const version = [e.path, e.origPath].map((x) => (x ? (tree.versions.get(x) ?? 'same') : '')).join('|');
    const file = { path: p, origPath: e.origPath ? normalizePath(e.origPath) : undefined, status: st, category, extraAllowed, version };
    const key = JSON.stringify([root, tree.head, e.x === '?', e.origPath, version]);
    const hit = this.diffCache.get(p);
    if (hit?.key === key) return { ...file, binary: hit.binary, diff: hit.diff };
    this.diffReads++;

    let binary = hasBinaryExtension(p);
    let diff = '';
    // 확장자로 바이너리임을 알면 내용을 읽지 않는다 (큰 에셋).
    if (e.x === '?' && !binary) {
      try {
        const buf = fs.readFileSync(path.join(root, p));
        if (!binary && looksBinary(buf)) binary = true;
        if (!binary) {
          const lines = buf.toString('utf8').split(/\r?\n/);
          if (lines[lines.length - 1] === '') lines.pop();
          diff = [`--- /dev/null`, `+++ b/${p}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');
        }
      } catch (err) {
        diff = `(파일을 읽지 못했어요: ${(err as Error).message})`;
      }
    } else if (!binary) {
      const args = ['diff', 'HEAD', '--no-ext-diff', '--find-renames', '--'];
      if (e.origPath) args.push(e.origPath);
      args.push(p);
      diff = (await git(root, args)).stdout;
      if (/^Binary files /m.test(diff)) binary = true;
    }
    if (binary) diff = '';
    if (diff.length > MAX_DIFF_CHARS) diff = diff.slice(0, MAX_DIFF_CHARS) + '\n… (너무 길어 생략)';
    this.diffCache.set(p, { key, binary, diff });
    return { ...file, binary, diff };
  }

  /** 승인 후 trailer Commit. 검사를 다시 수행하고 통과해야 Commit한다. Push는 하지 않는다. */
  async commit(wp: string, ct: string, req: CommitRequest): Promise<{ hash: string }> {
    const root = this.requireRoot();
    this.reload();
    const pkg = this.pkgOf(wp);
    this.requireNotMerged(root, wp);
    this.requireNoLostBefore(pkg, ct, await this.lostAfterRebase(root, pkg));
    const guide = await this.guideView(root, pkg, await deriveDone(root, pkg, this.wf!.project), false);
    this.requireGuideClear(pkg, ct, guide);
    // UI가 막지 못해도 확인이 끝나지 않은 before_commit 안내가 있으면 Commit하지 않는다.
    const pendingGuide = this.pendingCommitGuide(ct, guide);
    if (pendingGuide) throw new UserError(guideBlockText(pendingGuide, `${ct}를 Commit할 수 있어요`));
    const { view, paths } = await this.review(wp, ct);
    // 검토하지 않은 변경이 섞이지 않게, 다른 조건보다 먼저 화면에서 본 내용 그대로인지 확인한다.
    if (!req.reviewed || req.reviewed !== view.fingerprint) throw new UserError(REVIEW_CHANGED);
    if (view.blockers.length) throw new UserError(view.blockers.join(' '));
    if (view.needsOutOfScopeApproval && !req.approveOutOfScope) throw new UserError('범위 밖 변경을 승인해야 Commit할 수 있어요.');
    if (view.protectedFiles.length && !req.approveProtected) {
      throw new UserError(`보호 경로 변경(${view.protectedFiles.join(', ')})을 직접 작업했다고 확인해야 Commit할 수 있어요.`);
    }
    if (view.needsBinaryAck && !req.ackBinary) throw new UserError('바이너리 파일을 직접 확인했다고 체크해야 Commit할 수 있어요.');
    const manual = view.verify.items.filter((i) => i.kind === 'manual').map((i) => i.name);
    const unchecked = manual.filter((m) => !req.manualChecked.includes(m));
    if (unchecked.length) throw new UserError(`사람이 확인할 항목을 체크하세요: ${unchecked.join(', ')}`);
    const subject = req.subject.replace(/\s+/g, ' ').trim() || view.commitSubject;

    return this.gitTask('commit', 'Commit 중', { wp, target: ct }, async () => {
      await gitOk(root, ['add', '-A', '--', ...paths], { GIT_LITERAL_PATHSPECS: '1' });
      // 스테이징하는 사이에 바뀐 내용이 섞이지 않았는지 확인하고, 확인한 index를 그대로 Commit한다 (경로를 넘기면 git이 파일을 다시 읽는다).
      // 다르면 멈추기만 하고 파일이나 스테이징은 되돌리지 않는다.
      const unstaged = await gitOk(root, ['diff', '--name-only', '--no-ext-diff', '--ignore-submodules=dirty']);
      if (unstaged.trim() || (await treeFingerprint(root)) !== req.reviewed) throw new UserError(REVIEW_CHANGED);
      await this.commitWithMessage(root, `${ct}: ${subject}\n\n${view.commitTrailers.join('\n')}\n`);

      const hash = (await gitOk(root, ['rev-parse', 'HEAD'])).trim();
      const check = (await gitOk(root, ['log', '-1', `--format=%(trailers:key=${TRAILER_TASK},valueonly)`])).trim();
      if (check !== ct) throw new UserError(`Commit은 됐지만 trailer를 확인하지 못했어요 (${hash.slice(0, 7)}). git log를 확인하세요.`);
      this.store.deleteSession(root, wp, ct);
      if (this.reviewing?.wp === wp && this.reviewing.ct === ct) this.stopReview('Commit해 검토를 중단했어요.');
      return { hash };
    });
  }

  // ───────────────────────── 원격·PR ─────────────────────────

  async fetch(): Promise<void> {
    const root = this.requireRoot();
    this.reload();
    const remote = this.wf!.project.remote;
    if ((await git(root, ['remote', 'get-url', remote])).code !== 0) throw new UserError(`원격 ${remote}이 설정되지 않았어요.`);
    const r = await this.gitTask('fetch', 'Fetch 중', { detail: remote }, () => git(root, ['fetch', remote, '--prune']));
    if (r.code !== 0) throw new UserError(`원격 상태를 받아오지 못했어요: ${r.stderr.trim()}`);
  }

  /** 작업 브랜치 Push. 실패해도 Commit은 그대로 두고 다시 시도할 수 있다. */
  async push(wp: string): Promise<{ output: string }> {
    const root = this.requireRoot();
    this.requireIdle();
    this.reload();
    const pkg = this.pkgOf(wp);
    await this.requireNoGitOp(root);
    if ((await currentBranch(root)) !== pkg.branch) throw new UserError(`${pkg.branch} 브랜치에서만 Push할 수 있어요.`);
    const remote = this.wf!.project.remote;
    if ((await git(root, ['remote', 'get-url', remote])).code !== 0) throw new UserError(`원격 ${remote}이 설정되지 않았어요.`);
    const plan = await this.pushPlan(wp);
    if (plan.mode === 'rewrite') throw new UserError('Rebase로 이력이 바뀌어 일반 Push를 할 수 없어요. [이력 덮어쓰기 Push]로 따로 승인하세요.');
    if (plan.mode === 'blocked') throw new UserError(`Push하지 못했어요. Commit은 로컬에 그대로 있어요.\n${plan.reasons.join('\n')}`);
    if (plan.mode === 'nothing') return { output: '원격과 같아요. Push할 Commit이 없어요.' };
    const r = await this.gitTask('push', 'Push 중', { wp, detail: `${remote}/${pkg.branch}` }, () => git(root, ['push', '-u', remote, pkg.branch]));
    if (r.code !== 0) {
      const err = r.stderr.trim();
      const hint = /rejected|non-fast-forward|fetch first/i.test(err) ? ' 원격에 로컬에 없는 Commit이 있어요. 받아와서 합친 뒤 다시 Push하세요.' : '';
      throw new UserError(`Push하지 못했어요. Commit은 로컬에 그대로 있어요.${hint}\n${err}`);
    }
    return { output: (r.stderr + r.stdout).trim() };
  }

  // ───────────────────────── 최신 base 반영 (Rebase) ─────────────────────────

  /**
   * 마지막 Rebase 전에 완료였는데 지금 branch·base 어디에서도 완료 trailer Commit을 찾지 못한 CT
   * (CT → Rebase 전 근거 해시). 기록은 store에 남으므로 앱을 다시 켜도 같은 결과다.
   */
  private async lostAfterRebase(root: string, pkg: PackageDef, done?: Map<string, DoneInfo>): Promise<Map<string, { hash: string; origHead: string }>> {
    const lost = new Map<string, { hash: string; origHead: string }>();
    const rec = this.store.getRebase(root);
    if (!rec?.doneHead || rec.wp !== pkg.id || !rec.doneBefore) return lost;
    // Merge가 확인된 WP는 PR Merge가 완료 근거라 확인 필요로 막지 않는다 (실행 자체가 막혀 있다).
    if (this.mergedReason(root, pkg.id)) return lost;
    done ??= await deriveDone(root, pkg, this.wf!.project);
    for (const t of pkg.tasks) {
      const hash = rec.doneBefore[t.id];
      if (hash && !done.has(t.id)) lost.set(t.id, { hash, origHead: rec.origHead });
    }
    return lost;
  }

  /** PR Merge가 확인된 WP면 이유를, 아니면 undefined. */
  private mergedReason(root: string, wp: string): string | undefined {
    const r = this.store.prLinks(root)[wp];
    if (r?.state !== 'merged') return undefined;
    return `${wp}는 PR #${r.number}이 Merge돼 완료된 WP예요. 실행·Commit·Rebase하지 않아요. 후속 작업은 새 WP로 진행하세요.`;
  }

  private requireNotMerged(root: string, wp: string) {
    const m = this.mergedReason(root, wp);
    if (m) throw new UserError(m);
  }

  /** 완료 기록을 잃은 CT 자신과, 그 CT를 건너뛰는 뒤쪽 CT의 실행·수정·Commit을 막는다. */
  private requireNoLostBefore(pkg: PackageDef, ct: string, lost: Map<string, { hash: string }>) {
    if (!lost.size) return;
    const idx = pkg.tasks.findIndex((t) => t.id === ct);
    const hit = pkg.tasks.find((t, i) => i <= idx && lost.has(t.id));
    if (!hit) return;
    const which = hit.id === ct ? `${ct}는` : `앞선 작업 ${hit.id}가`;
    throw new UserError(
      `${which} 확인 필요 상태예요: Rebase 후 완료 기록을 찾지 못함 (Rebase 전 ${lost.get(hit.id)!.hash.slice(0, 7)}). 이미 구현된 작업을 다시 실행하지 않도록 막았어요. 완료 trailer Commit을 복구한 뒤 실행하세요.`,
    );
  }

  /** 새 Rebase가 이전 Rebase 기록(완료였던 CT 목록)을 덮어쓰지 않게, 확인 필요 CT가 남아 있으면 막는다. */
  private async prevRebaseLostBlocker(root: string): Promise<string | undefined> {
    const prev = this.store.getRebase(root);
    const pkg = prev && this.wf!.packages.find((p) => p.id === prev.wp);
    const lost = pkg ? await this.lostAfterRebase(root, pkg) : new Map();
    if (!lost.size) return undefined;
    return `이전 Rebase 후 완료 기록을 찾지 못한 CT가 있어요 (${prev!.wp}: ${[...lost.keys()].join(', ')}). 그 기록을 덮어쓰지 않도록 먼저 복구해야 다시 Rebase할 수 있어요.`;
  }

  private isProtectedBranch(branch: string, pkg: PackageDef): boolean {
    return branch === pkg.base || branch === this.wf!.project.base || ['main', 'master', 'develop'].includes(branch);
  }

  /**
   * Fetch 후 Rebase 계획과 차단 사유. 실제 Rebase는 하지 않는다.
   * base: 최신 base 위로, parent: 갱신된 선행 브랜치 위로, target: 선행 PR 병합 후 최종 대상 위로 (둘 다 Stack Anchor 이후 Commit만).
   */
  async rebasePlan(wp: string, mode: RebaseMode = 'base'): Promise<RebasePlan> {
    const root = this.requireRoot();
    this.reload();
    const pkg = this.pkgOf(wp);
    const remote = this.wf!.project.remote;
    const blockers: string[] = [];
    const warnings: string[] = [];
    const b = this.busy();
    if (b) blockers.push(b);
    const op = await gitOpState(root);
    if (op.kind) blockers.push(op.guide ?? `진행 중인 Git ${op.kind} 작업이 있어요. 먼저 마무리하세요.`);
    const branch = await currentBranch(root);
    if (branch !== pkg.branch) blockers.push(`${pkg.branch} 브랜치에서만 실행할 수 있어요 (현재 ${branch}).`);
    if (this.isProtectedBranch(branch, pkg)) blockers.push(`${branch}는 보호 브랜치라 Rebase하지 않아요.`);
    const entries = await status(root);
    if (entries.length) blockers.push(`작업 트리나 인덱스에 변경이 있어요: ${entries.slice(0, 5).map((e) => e.path).join(', ')}`);
    const lostBlock = await this.prevRebaseLostBlocker(root);
    if (lostBlock) blockers.push(lostBlock);
    const mergedWhy = this.mergedReason(root, wp);
    if (mergedWhy) blockers.push(mergedWhy);
    const stack = this.activeStack(root, wp);
    if (mode === 'base' && stack) {
      blockers.push(
        `Stacked WP예요 (임시 기반 ${stack.parent}). 최신 ${pkg.base}를 그대로 반영하면 선행 브랜치 Commit이 섞여요. 선행 PR 병합 전에는 [Update from Parent], 병합 후에는 [Rebase onto Target]을 쓰세요.`,
      );
    }
    if (mode !== 'base' && !stack) blockers.push('Stacked WP가 아니에요. [최신 base 반영]을 쓰세요.');
    const stacked = mode !== 'base' ? stack : undefined;
    if (stacked && !(await isAncestor(root, stacked.anchor, 'HEAD'))) {
      blockers.push(`Stack Anchor ${stacked.anchor.slice(0, 7)}가 현재 브랜치의 조상이 아니에요. 앱 밖에서 브랜치가 바뀌었을 수 있어요. 백업 브랜치나 git reflog로 확인하세요.`);
    }

    const head = await headHash(root);
    let baseHash = '';
    let behind = 0;
    let rewrite: { hash: string; subject: string }[] = [];
    let remoteHash: string | undefined;
    const targetRef = `refs/remotes/${remote}/${pkg.base}`;
    let ontoName = `${remote}/${pkg.base}`;
    if ((await git(root, ['remote', 'get-url', remote])).code !== 0) blockers.push(`원격 ${remote}이 없어 최신 base를 받을 수 없어요.`);
    else {
      const f = await git(root, ['fetch', remote, '--prune'], { GIT_TERMINAL_PROMPT: '0' });
      if (f.code !== 0) blockers.push(`Fetch에 실패했어요: ${f.stderr.trim().split('\n').pop()}`);
      let ontoRef: string | undefined = targetRef;
      if (stacked && mode === 'parent') {
        ontoRef = await resolveParentRef(root, remote, stacked.parent);
        ontoName = ontoRef ? shortRef(ontoRef) : stacked.parent;
      }
      baseHash = (ontoRef && (await revParse(root, ontoRef))) || '';
      if (!baseHash) blockers.push(mode === 'parent' ? `선행 브랜치 ${ontoName}를 찾지 못했어요 (삭제됐다면 병합 여부를 확인하세요).` : `원격 base ${remote}/${pkg.base}를 찾지 못했어요.`);
      else if (!stacked) {
        behind = Number((await git(root, ['rev-list', '--count', `HEAD..${baseHash}`])).stdout.trim()) || 0;
        rewrite = (await commitsIn(root, [`${baseHash}..HEAD`])).map(({ hash, subject }) => ({ hash, subject }));
        if (behind === 0) blockers.push(`이미 최신 ${remote}/${pkg.base}(${baseHash.slice(0, 7)})를 포함하고 있어요.`);
        else warnings.push(...(await this.skippedCommitWarnings(root, pkg, baseHash, `${remote}/${pkg.base}`)));
      } else {
        const anchor = stacked.anchor;
        rewrite = (await commitsIn(root, [`${anchor}..HEAD`])).map(({ hash, subject }) => ({ hash, subject }));
        behind = Number((await git(root, ['rev-list', '--count', `HEAD..${baseHash}`])).stdout.trim()) || 0;
        if (mode === 'parent') {
          if (baseHash === anchor) blockers.push(`선행 브랜치 ${ontoName}에 새 Commit이 없어요 (Stack Anchor ${anchor.slice(0, 7)}).`);
          else if (!(await isAncestor(root, anchor, baseHash))) warnings.push(`선행 브랜치 이력이 바뀌었어요 (force push 등). Stack Anchor 이후 구현 Commit만 새 ${ontoName} 위로 옮겨요.`);
          if (await anchorMergedInto(root, anchor, targetRef)) warnings.push(`선행 변경이 이미 ${pkg.base}에 들어 있어요 (트리 일치). 선행 PR Merge가 확인되면 [Rebase onto Target]을 쓰는 편이 맞아요.`);
        } else {
          // 선행 PR이 실제 MERGED여야 옮긴다. 트리 일치(변경 포함)만으로는 허용하지 않는다.
          const pr = await this.checkParentPr(root, wp);
          const included = await anchorMergedInto(root, anchor, baseHash);
          if (!pr.merged) {
            blockers.push(`선행 PR Merge를 확인하지 못해 옮기지 않아요: ${pr.reason}${included ? ' (선행 변경은 대상에 들어 있지만 PR Merge 확인을 대신하지 않아요)' : ''}`);
          } else {
            warnings.push(`선행 PR Merge 확인 — ${pr.reason}.`);
            warnings.push(included ? `변경 포함 확인 — ${included}.` : `선행 브랜치 변경 일부가 ${ontoName}에 그대로 있지 않아요 (병합 후 바뀌었을 수 있어요). 충돌이 날 수 있어요.`);
          }
        }
        warnings.push(
          `git rebase --onto ${ontoName} ${anchor.slice(0, 7)} ${pkg.branch}: Stack Anchor 이후 구현 Commit ${rewrite.length}개만 옮겨요${mode === 'target' ? `. 선행 브랜치 Commit은 옮기지 않아요` : ''}.`,
        );
        warnings.push(`실행 전에 현재 HEAD(${head.slice(0, 7)})를 백업 브랜치 wf-backup/${pkg.branch}/<시각>으로 남겨요 (로컬 전용, Push하지 않아요).`);
        warnings.push(...(await this.skippedCommitWarnings(root, pkg, baseHash, ontoName, anchor)));
      }
      remoteHash = await revParse(root, `refs/remotes/${remote}/${pkg.branch}`);
      if (remoteHash) {
        const remoteOnly = await commitsIn(root, [`HEAD..${remoteHash}`]);
        if (remoteOnly.length) {
          blockers.push(
            `원격 ${remote}/${pkg.branch}에 로컬에 없는 Commit ${remoteOnly.length}개가 있어요 (예: ${remoteOnly[0].subject} · ${remoteOnly[0].email}). 다른 사람의 변경을 덮어쓸 수 있어 Rebase하지 않아요.`,
          );
        } else {
          warnings.push(
            `이미 Push한 브랜치예요 (원격 ${remoteHash.slice(0, 7)}). Rebase 후에는 일반 Push가 안 되고, 혼자 쓰는 브랜치일 때만 [이력 덮어쓰기 Push]를 따로 승인할 수 있어요.`,
          );
        }
      }
    }
    if (rewrite.length) warnings.push(`작업 브랜치 Commit ${rewrite.length}개의 해시가 바뀌어요. CT 완료 상태는 trailer로 다시 계산해요.`);
    warnings.push('이 WP의 기존 검증 결과는 무효가 돼요. 다시 검증해야 해요.');
    const sessions = pkg.tasks.filter((t) => this.store.getSession(root, wp, t.id)).length;
    if (sessions) warnings.push(`진행 중이던 Claude 세션 ${sessions}개는 이어서 실행하지 않고, 다음 실행부터 새 세션을 써요 (기록·로그는 남겨요).`);

    return {
      wp,
      mode,
      branch: pkg.branch,
      base: pkg.base,
      baseRef: ontoName,
      baseHash,
      headHash: head,
      behind,
      rewrite,
      remoteHash,
      upstream: stacked?.anchor,
      blockers,
      warnings,
    };
  }

  /**
   * base에 같은 변경(patch-id)이 이미 있어 Rebase가 생략할 Commit 경고 (git cherry의 '-').
   * 생략된 CT Commit은 작업 브랜치에서 사라지므로, base에 같은 WP·CT trailer Commit이 있을 때만 완료 상태가 유지된다.
   */
  private async skippedCommitWarnings(root: string, pkg: PackageDef, baseHash: string, baseName: string, from?: string): Promise<string[]> {
    // from(Stack Anchor)이 있으면 그 이후 Commit만 옮기므로 그 범위만 본다.
    const skipped = await patchEquivalent(root, baseHash, 'HEAD', from);
    if (!skipped.size) return [];
    const commits = await trailerCommits(root, [`${from ?? baseHash}..HEAD`]);
    const baseDone = await baseTrailerDone(root, baseHash, pkg.id);
    const out: string[] = [];
    for (const c of commits.filter((x) => skipped.has(x.hash))) {
      const head = `Commit ${c.hash.slice(0, 7)} ${c.subject}`;
      if (!c.ct || c.wp !== pkg.id) {
        out.push(`${head}: ${baseName}에 같은 변경이 이미 있어 Rebase 때 생략돼요.`);
        continue;
      }
      const kept = commits.find((x) => x.ct === c.ct && x.wp === pkg.id && !skipped.has(x.hash));
      const inBase = baseDone.get(c.ct);
      out.push(
        `${c.ct} ${head}: ${baseName}에 같은 변경이 이미 있어 Rebase 때 생략돼요. ` +
          (kept
            ? `${c.ct}의 다른 Commit(${kept.hash.slice(0, 7)})이 남아 완료 상태는 유지돼요.`
            : inBase
              ? `${baseName}의 ${c.ct} trailer Commit(${inBase.hash.slice(0, 7)})을 근거로 완료 상태는 유지되고 '이미 base에 포함됨'으로 표시돼요.`
              : `${baseName}에는 ${c.ct} trailer Commit이 없어 Rebase 후 ${c.ct}는 '확인 필요'가 되고, ${c.ct}와 그 뒤 작업의 실행이 막혀요.`),
      );
    }
    return out;
  }

  /** 사용자가 승인한 계획 그대로 Rebase한다. 계획 이후 HEAD나 base가 바뀌었으면 다시 확인하게 한다. */
  async rebaseStart(wp: string, expected: { headHash: string; baseHash: string; upstream?: string }, mode: RebaseMode = 'base'): Promise<RebaseResult> {
    const root = this.requireRoot();
    this.requireIdle();
    await this.requireNoGitOp(root);
    this.reload();
    this.requireNotMerged(root, wp);
    if (mode !== 'base') return this.stackRebaseStart(wp, expected, mode);
    const pkg = this.pkgOf(wp);
    if (this.activeStack(root, wp)) throw new UserError('Stacked WP예요. [Update from Parent] 또는 [Rebase onto Target]을 쓰세요.');
    const remote = this.wf!.project.remote;
    const branch = await currentBranch(root);
    if (branch !== pkg.branch) throw new UserError(`${pkg.branch} 브랜치에서만 실행할 수 있어요.`);
    if (this.isProtectedBranch(branch, pkg)) throw new UserError(`${branch}는 보호 브랜치예요.`);
    if ((await status(root)).length) throw new UserError('작업 트리나 인덱스에 변경이 있어요.');
    const lostBlock = await this.prevRebaseLostBlocker(root);
    if (lostBlock) throw new UserError(lostBlock);
    const head = await headHash(root);
    if (head !== expected.headHash) throw new UserError('확인한 이후 HEAD가 바뀌었어요. [최신 base 반영]을 다시 눌러 확인하세요.');
    const base = await revParse(root, `refs/remotes/${remote}/${pkg.base}`);
    if (!base || base !== expected.baseHash) throw new UserError('확인한 이후 base가 바뀌었어요. 다시 확인하세요.');
    const remoteHash = await revParse(root, `refs/remotes/${remote}/${pkg.branch}`);
    if (remoteHash && (await commitsIn(root, [`HEAD..${remoteHash}`])).length) {
      throw new UserError('원격 작업 브랜치에 로컬에 없는 Commit이 있어요. Rebase하지 않아요.');
    }

    // Rebase 전 완료 CT와 근거 해시. Rebase 후 근거를 잃은 CT를 찾는 데 쓴다.
    const doneBefore = Object.fromEntries([...(await deriveDone(root, pkg, this.wf!.project))].map(([ct, d]) => [ct, d.hash]));
    return this.gitTask('rebase', 'Rebase 중', { wp, detail: `${branch} ← ${remote}/${pkg.base}` }, async () => {
      // PIE 정리를 기다린 뒤에 남긴다. 먼저 남기면 그 사이의 새로고침이 끝난 Rebase로 보고 지운다.
      this.store.setRebase(root, { wp, branch, origHead: head, onto: base, startedAt: new Date().toISOString(), remoteHash, doneBefore });
      const r = await runRebase(root, ['--no-autostash', '--no-autosquash', base]);
      return this.afterRebaseCommand(root, r);
    });
  }

  /**
   * Update from Parent / Rebase onto Target: git rebase --onto <onto> <Stack Anchor> <작업 브랜치>.
   * 계획과 같은 조건을 다시 확인하고(Fetch 포함), 시작 전에 백업 브랜치를 만든다. 충돌은 자동 해결하지 않고 멈춘다.
   */
  private async stackRebaseStart(wp: string, expected: { headHash: string; baseHash: string; upstream?: string }, mode: 'parent' | 'target'): Promise<RebaseResult> {
    const root = this.requireRoot();
    const plan = await this.rebasePlan(wp, mode);
    if (plan.blockers.length) throw new UserError(plan.blockers.join(' '));
    if (plan.headHash !== expected.headHash || plan.baseHash !== expected.baseHash || plan.upstream !== expected.upstream) {
      throw new UserError('확인한 이후 HEAD·기반 브랜치·Stack Anchor가 바뀌었어요. 다시 확인하세요.');
    }
    const pkg = this.pkgOf(wp);
    const stack = this.activeStack(root, wp)!;
    const { headHash: head, baseHash: onto } = plan;
    const anchor = stack.anchor;
    const base = backupBranchName(pkg.branch);
    let backup = base;
    for (let i = 2; await refExists(root, `refs/heads/${backup}`); i++) backup = `${base}-${i}`;
    const br = await git(root, ['branch', backup, head]);
    if (br.code !== 0) throw new UserError(`백업 브랜치를 만들지 못해 Rebase하지 않았어요: ${br.stderr.trim()}`);
    const now = new Date().toISOString();
    this.store.setStack(root, wp, { ...stack, backups: [...stack.backups, backup], updatedAt: now });

    const doneBefore = Object.fromEntries([...(await deriveDone(root, pkg, this.wf!.project))].map(([ct, d]) => [ct, d.hash]));
    const label = mode === 'parent' ? 'Update from Parent' : 'Rebase onto Target';
    return this.gitTask('rebase', `${label} 중`, { wp, detail: `${pkg.branch} → ${plan.baseRef}` }, async () => {
      this.store.setRebase(root, { wp, branch: pkg.branch, origHead: head, onto, startedAt: now, remoteHash: plan.remoteHash, doneBefore, mode, upstream: anchor, backup });
      return this.afterRebaseCommand(root, await runRebase(root, ['--no-autostash', '--no-autosquash', '--onto', onto, anchor, pkg.branch]));
    });
  }

  /** 사용자가 외부 에디터에서 충돌을 해결·스테이징한 뒤 계속한다. 편집기를 띄우지 않는다. */
  async rebaseContinue(): Promise<RebaseResult> {
    const root = this.requireRoot();
    this.requireIdle();
    const op = await gitOpState(root);
    if (op.kind !== 'rebase') throw new UserError(op.guide ?? '진행 중인 Rebase가 없어요.');
    if (op.conflicts.length) throw new UserError(`아직 해결되지 않은 파일이 있어요: ${op.conflicts.join(', ')}. 해결한 뒤 git add로 스테이징하세요.`);
    // 빈 Commit으로 멈춘 경우 --continue는 다시 실패하고, 앱은 --skip을 대신 실행하지 않는다.
    if (op.emptyStop) throw new UserError(op.guide!);
    return this.gitTask('rebase', 'Rebase 계속 중', { detail: op.branch }, async () => this.afterRebaseCommand(root, await runRebase(root, ['--continue'])));
  }

  async rebaseAbort(): Promise<RebaseResult> {
    const root = this.requireRoot();
    this.requireIdle();
    const op = await gitOpState(root);
    if (op.kind !== 'rebase') throw new UserError(op.guide ?? '진행 중인 Rebase가 없어요.');
    const r = await this.gitTask('rebase', 'Rebase 취소 중', { detail: op.branch }, () => runRebase(root, ['--abort']));
    if (r.code !== 0) throw new UserError(`Rebase를 취소하지 못했어요: ${(r.stderr || r.stdout).trim()}`);
    const rec = this.store.getRebase(root);
    if (rec && !rec.doneHead) this.store.setRebase(root, undefined);
    return { status: 'aborted', message: `Rebase를 취소했어요. ${op.branch ?? ''} 브랜치가 Rebase 전 상태(${op.origHead?.slice(0, 7) ?? ''})로 돌아갔어요.` };
  }

  private async afterRebaseCommand(root: string, r: { code: number; stdout: string; stderr: string }): Promise<RebaseResult> {
    const op = await gitOpState(root);
    if (op.kind === 'rebase') {
      return {
        status: 'conflict',
        state: op,
        message: op.conflicts.length
          ? `충돌이 났어요: ${op.conflicts.join(', ')}. 외부 에디터에서 해결하고 git add로 스테이징한 뒤 [계속]을 누르세요.`
          : op.emptyStop
            ? op.guide!
            : `Rebase가 멈췄어요. ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}`,
      };
    }
    if (r.code !== 0) {
      const rec = this.store.getRebase(root);
      if (rec && !rec.doneHead && (await headHash(root)) === rec.origHead) this.store.setRebase(root, undefined);
      throw new UserError(`Rebase에 실패했어요: ${(r.stderr || r.stdout).trim()}`);
    }
    return this.finishRebase(root);
  }

  /** Rebase 성공 후 정리: 검증 무효화, 세션 보관. CT 상태는 snapshot이 trailer로 다시 계산한다. */
  private async finishRebase(root: string): Promise<RebaseResult> {
    const rec = this.store.getRebase(root);
    const branch = await currentBranch(root);
    const head = await headHash(root);
    const origHead = rec?.origHead ?? (await revParse(root, 'ORIG_HEAD')) ?? '';
    const wp = rec?.wp ?? (this.wf ?? this.reload()).packages.find((p) => p.branch === branch)?.id;
    let archived = 0;
    let cleared = 0;
    if (wp) {
      archived = this.store.archiveSessions(root, wp, `rebase ${origHead.slice(0, 7)} → ${head.slice(0, 7)}`);
      cleared = this.store.clearVerify(root, wp);
      // 에디터에서 한 확인도 검증 결과처럼 Rebase 후 다시 확인한다.
      this.store.clearGuides(root, wp);
    }
    const onto = rec?.onto ?? '';
    const rewritten = onto ? (await commitsIn(root, [`${onto}..HEAD`])).length : 0;
    const now = new Date().toISOString();
    if (rec) this.store.setRebase(root, { ...rec, doneHead: head, doneAt: now });
    // Stacked: Update from Parent면 Stack Anchor를 새 선행 브랜치 해시로, Rebase onto Target이면 Stacked 종료로 기록한다.
    let stackNote = '';
    const st = rec && (rec.mode === 'parent' || rec.mode === 'target') ? this.store.getStack(root, rec.wp) : undefined;
    if (rec && st && !st.completed) {
      if (rec.mode === 'parent') {
        this.store.setStack(root, rec.wp, { ...st, anchor: rec.onto, updatedAt: now });
        stackNote = ` 선행 브랜치 갱신을 반영했어요 (Stack Anchor ${rec.upstream?.slice(0, 7)} → ${rec.onto.slice(0, 7)}).`;
      } else {
        this.store.setStack(root, rec.wp, { ...st, updatedAt: now, completed: { at: now, head, onto: rec.onto } });
        stackNote = ` 구현 Commit만 ${st.target} 위로 옮겨 Stacked 상태를 마쳤어요.`;
      }
      if (rec.backup) stackNote += ` 백업 브랜치: ${rec.backup}.`;
    }
    return {
      status: 'done',
      from: origHead,
      to: head,
      rewritten,
      archivedSessions: archived,
      clearedVerify: cleared,
      backup: rec?.backup,
      message: `Rebase를 마쳤어요 (${origHead.slice(0, 7)} → ${head.slice(0, 7)}, Commit ${rewritten}개).${stackNote} 검증 결과 ${cleared}건을 무효화했어요${archived ? `, 진행 중 세션 ${archived}개는 보관했어요` : ''}. Push는 하지 않았어요.`,
    };
  }

  /** 앱이 꺼져 있는 동안 끝나거나 취소된 Rebase를 실제 Git 상태로 정리한다. */
  private async reconcileRebase(root: string) {
    const rec = this.store.getRebase(root);
    // 이 앱이 Rebase하는 중이면 그 작업이 기록을 마무리한다.
    if (!rec || rec.doneHead || this.gitBusy) return;
    const [op, branch, head] = await Promise.all([gitOpState(root), currentBranch(root), headHash(root)]);
    // 읽는 사이 시작했거나 끝난 Rebase의 기록은 건드리지 않는다.
    if (op.kind === 'rebase' || this.gitBusy || this.store.getRebase(root)?.startedAt !== rec.startedAt || this.store.getRebase(root)?.doneHead) return;
    if (branch === rec.branch && head !== rec.origHead && (await isAncestor(root, rec.onto, head))) await this.finishRebase(root);
    else this.store.setRebase(root, undefined);
  }

  /** Push 방식 판단: 일반 Push인지, Rebase로 이력이 바뀌어 덮어쓰기가 필요한지, 막아야 하는지. */
  async pushPlan(wp: string): Promise<PushPlan> {
    const root = this.requireRoot();
    this.reload();
    const pkg = this.pkgOf(wp);
    const remote = this.wf!.project.remote;
    const branch = pkg.branch;
    const localHash = (await revParse(root, `refs/heads/${branch}`)) ?? '';
    const base = { branch, remote, localHash, replaced: [] as PushPlan['replaced'], reasons: [] as string[] };
    // Editor Guide가 현재 확인 시점이면 원격 조회보다 먼저 막는다. 일반 Push와 이력 덮어쓰기 Push가 같은 규칙을 쓴다.
    const pendingGuide = await this.pendingPushGuide(root, pkg);
    if (pendingGuide) return { ...base, mode: 'blocked', reasons: [guideBlockText(pendingGuide, 'Push할 수 있어요')] };
    // 원격의 실제 해시를 확인한다 (로컬 추적 ref는 오래됐을 수 있다).
    const ls = await git(root, ['ls-remote', '--heads', remote, branch], { GIT_TERMINAL_PROMPT: '0' });
    if (ls.code !== 0) {
      const lines = ls.stderr.trim().split(/\r?\n/);
      const why = lines.find((l) => /fatal|error/i.test(l)) ?? lines[0] ?? '';
      return { ...base, mode: 'blocked', reasons: [`원격 상태를 확인하지 못했어요 (네트워크·권한·원격 주소 확인): ${why}`] };
    }
    const remoteHash = ls.stdout.trim().split(/\s+/)[0] || undefined;
    if (!remoteHash) return { ...base, mode: 'normal' };
    await git(root, ['fetch', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], { GIT_TERMINAL_PROMPT: '0' });
    if (remoteHash === localHash) return { ...base, remoteHash, mode: 'nothing' };
    if (await isAncestor(root, remoteHash, localHash)) return { ...base, remoteHash, mode: 'normal' };

    const replaced = await commitsIn(root, [`${localHash}..${remoteHash}`]);
    const equivalent = await patchEquivalent(root, localHash, remoteHash);
    const rec = this.store.getRebase(root);
    const origHead = rec?.branch === branch && rec.doneHead ? rec.origHead : undefined;
    const email = (await git(root, ['config', 'user.email'])).stdout.trim().toLowerCase();
    const reasons: string[] = [];
    for (const c of replaced) {
      const mine = c.email.toLowerCase() === email;
      const inOurHistory = equivalent.has(c.hash) || (origHead ? await isAncestor(root, c.hash, origHead) : false);
      if (!mine || !inOurHistory) {
        reasons.push(`원격 Commit ${c.hash.slice(0, 7)} "${c.subject}" (${c.email})은 ${!mine ? '다른 사람이 만들었어요' : '로컬 이력에 없어요'}.`);
      }
    }
    if (reasons.length) {
      return {
        ...base,
        remoteHash,
        replaced,
        mode: 'blocked',
        reasons: ['공유 중이거나 다른 곳에서 바뀐 브랜치로 보여 이력 덮어쓰기를 지원하지 않아요. 받아와 합친 뒤 Push하세요.', ...reasons],
      };
    }
    return { ...base, remoteHash, replaced, mode: 'rewrite' };
  }

  /** Rebase로 바뀐 이력을 확인한 원격 해시에 대해서만 덮어쓴다 (--force-with-lease=<브랜치>:<해시>). */
  async pushRewrite(wp: string, expectedRemoteHash: string, confirmPersonal: boolean): Promise<{ output: string }> {
    const root = this.requireRoot();
    // 작성자·이력 검사는 최소 조건일 뿐 단독 소유를 증명하지 못한다. 사람의 확인을 따로 받는다.
    if (!confirmPersonal) {
      throw new UserError('다른 팀원이 사용하거나 기반으로 작업하지 않는 개인 작업 브랜치인지 직접 확인해야 이력을 덮어쓸 수 있어요.');
    }
    this.requireIdle();
    await this.requireNoGitOp(root);
    this.reload();
    const pkg = this.pkgOf(wp);
    if ((await currentBranch(root)) !== pkg.branch) throw new UserError(`${pkg.branch} 브랜치에서만 Push할 수 있어요.`);
    const plan = await this.pushPlan(wp);
    if (plan.mode !== 'rewrite') throw new UserError(plan.mode === 'blocked' ? plan.reasons.join(' ') : '이력 덮어쓰기 Push가 필요한 상태가 아니에요.');
    if (plan.remoteHash !== expectedRemoteHash) {
      throw new UserError(`확인한 이후 원격이 바뀌었어요 (${expectedRemoteHash.slice(0, 7)} → ${plan.remoteHash?.slice(0, 7)}). 다시 확인하세요.`);
    }
    return this.pushLease(root, plan.remote, pkg.branch, expectedRemoteHash);
  }

  /** force-with-lease 실행부. 확인 이후 원격이 바뀌었으면 Git이 거부하고 그대로 실패 처리한다. */
  async pushLease(root: string, remote: string, branch: string, expectedRemoteHash: string): Promise<{ output: string }> {
    const r = await this.gitTask('push', '이력 덮어쓰기 Push 중', { detail: `${remote}/${branch}` }, () => pushWithLease(root, remote, branch, expectedRemoteHash));
    if (r.code !== 0) {
      const stale = /stale info|rejected|fetch first/i.test(r.stderr);
      throw new UserError(
        stale
          ? `확인 이후 원격이 바뀌어 Git이 Push를 거부했어요. 아무것도 덮어쓰지 않았어요. 다시 확인하세요.\n${r.stderr.trim()}`
          : `이력 덮어쓰기 Push에 실패했어요.\n${r.stderr.trim()}`,
      );
    }
    return { output: (r.stderr + r.stdout).trim() };
  }

  async prView(wp: string): Promise<PrView> {
    const root = this.requireRoot();
    this.reload();
    const pkg = this.pkgOf(wp);
    const blockers: string[] = [];
    const branch = await currentBranch(root);
    const mergedWhy = this.mergedReason(root, wp);
    if (mergedWhy) blockers.push(mergedWhy);
    else if (branch !== pkg.branch) blockers.push(`${pkg.branch} 브랜치가 아니에요.`);
    const stack = this.activeStack(root, wp);
    if (stack) blockers.push(`Stacked 상태예요 (임시 기반 ${stack.parent}). 선행 PR이 병합되면 [Rebase onto Target]으로 ${pkg.base} 위로 옮긴 뒤 PR을 만드세요.`);
    const done = await deriveDone(root, pkg, this.wf!.project);
    const left = pkg.tasks.filter((t) => !done.has(t.id));
    if (left.length) blockers.push(`완료되지 않은 작업: ${left.map((t) => t.id).join(', ')}`);
    if (this.wf!.errors.length) blockers.push(`.workflow 파일 오류를 먼저 고치세요. ${this.wf!.errors[0]}`);
    // 에디터에서 할 일: 확인할 시점이 된 안내를 모두 확인해야 PR을 만든다 (Merge된 WP는 제외).
    for (const st of (await this.guideView(root, pkg, done, !!mergedWhy)) ?? []) {
      if (st.due && !st.complete && !mergedWhy) blockers.push(guideBlockText(st, 'PR을 만들 수 있어요'));
    }
    const entries = await status(root);
    if (entries.length) blockers.push('미커밋 변경이 있어요.');
    const verify = await this.verifyView(wp, PACKAGE_SCOPE);
    if (!verify.passed) blockers.push(verify.results && !verify.fresh ? '통합 검증 이후 Commit이 바뀌었어요. 다시 실행하세요.' : '통합 검증을 통과해야 해요.');
    const rv = await this.remoteView(root, pkg.branch);
    if (!rv.hasRemote) blockers.push(`원격 ${rv.remote}이 설정되지 않았어요.`);
    else if (!rv.remoteBranch || rv.ahead > 0) blockers.push('Push하지 않은 Commit이 있어요.');
    else if (rv.rewriteNeeded) blockers.push('Rebase로 이력이 바뀌었어요. 이력 덮어쓰기 Push가 필요해요.');
    else if (rv.behind > 0) blockers.push('원격에 로컬에 없는 Commit이 있어요.');

    let existing = null;
    let ghError: string | undefined;
    const exe = resolveGh();
    // WF_GH_REPO는 GitHub가 아닌 원격을 쓰는 테스트용 지정이다.
    const repo = rv.hasRemote ? process.env.WF_GH_REPO ?? githubRepoFromUrl((await git(root, ['remote', 'get-url', rv.remote])).stdout) : null;
    if (!exe) ghError = 'GitHub CLI(gh)를 찾지 못했어요. 설치 후 gh auth login을 실행하세요.';
    else if (rv.hasRemote && !repo) ghError = `원격 ${rv.remote}이 GitHub 저장소가 아니에요.`;
    else if (repo) {
      try {
        existing = await findPr(exe, root, repo, pkg.branch);
      } catch (e) {
        ghError = (e as Error).message;
      }
    }
    if (ghError) blockers.push(ghError);
    if (existing?.state === 'OPEN') blockers.push(`이미 열린 PR #${existing.number}이 있어요.`);

    const lines: string[] = [];
    if (pkg.description) lines.push(pkg.description, '');
    lines.push('## 포함 작업');
    for (const t of pkg.tasks) {
      const d = done.get(t.id);
      lines.push(`- ${t.id} ${t.title}${d ? ` (\`${d.hash.slice(0, 7)}\`)` : ''}`);
    }
    if (pkg.verify.length) {
      lines.push('', '## 검증');
      for (const item of pkg.verify) {
        if (item.kind === 'manual') lines.push(`- [x] ${item.name} (사람 확인)`);
        else {
          const r = verify.results?.find((x) => x.name === item.name);
          lines.push(`- ${r?.outcome === 'passed' && verify.fresh ? '[x]' : '[ ]'} ${item.name}`);
        }
      }
    }
    lines.push('', `${TRAILER_PACKAGE}: ${pkg.id}`);

    // PR 제목: 대상 저장소 규칙(project.yaml pr_title)에 맞춘 WP 전체 요약 초안. 규칙이 없거나 값이 모자라면 정하지 않고 안내한다.
    const rule = this.wf!.project.prTitle;
    const sug = suggestPrTitle(pkg.title, rule, pkg.prType, pkg.prScope);
    let titleNote: string | undefined;
    let titleHints: string[] = [];
    if (!rule) {
      titleHints = await prTitleHints(root, `${rv.remote}/${pkg.base}`);
      titleNote =
        '이 저장소의 PR 제목 규칙이 .workflow/project.yaml(pr_title)에 정해져 있지 않아 형식을 정하지 않았어요. 저장소 규칙을 확인해 제목을 직접 맞추거나 pr_title을 설정하세요.';
    } else if (sug.missing === 'type') {
      titleNote = `이 저장소는 Conventional Commits 제목(type(scope): 요약)을 써요. ${pkg.id}의 type이 정해지지 않아(package.yaml pr_type) 임의로 정하지 않았어요. 제목을 직접 고치거나 pr_type을 정하세요.`;
    }

    return {
      ready: blockers.length === 0,
      blockers,
      verify,
      existing,
      ghError,
      repo: repo ?? undefined,
      title: sug.title,
      titleRule: rule,
      titleNote,
      titleHints,
      body: lines.join('\n'),
      base: pkg.base,
      branch: pkg.branch,
    };
  }

  async createPr(wp: string, req: PrRequest): Promise<{ url: string }> {
    const root = this.requireRoot();
    this.requireIdle();
    await this.requireNoGitOp(root);
    const view = await this.prView(wp);
    if (!view.ready) throw new UserError(view.blockers.join(' '));
    const manual = view.verify.items.filter((i) => i.kind === 'manual').map((i) => i.name);
    const unchecked = manual.filter((m) => !req.manualChecked.includes(m));
    if (unchecked.length) throw new UserError(`사람이 확인할 항목을 체크하세요: ${unchecked.join(', ')}`);
    // PR 생성 직전에 최종 제목을 대상 저장소 규칙으로 다시 검사한다.
    if (!req.title.trim()) throw new UserError('PR 제목을 입력하세요.');
    const tc = checkPrTitle(req.title, view.titleRule);
    if (!tc.ok) throw new UserError(`PR 제목이 이 저장소 규칙에 맞지 않아요. ${tc.reason} 제목을 고친 뒤 다시 시도하세요.`);

    const bodyFile = path.join(os.tmpdir(), `wf-pr-${crypto.randomUUID()}.md`);
    fs.writeFileSync(bodyFile, req.body, 'utf8');
    try {
      const args = ['pr', 'create', '--repo', view.repo!, '--base', view.base, '--head', view.branch, '--title', req.title.trim(), '--body-file', bodyFile];
      if (req.draft) args.push('--draft');
      const r = await this.gitTask('pr', 'PR 생성 중', { wp, target: PACKAGE_SCOPE }, () => gh(resolveGh()!, root, args));
      if (r.code !== 0) throw new UserError(`PR을 만들지 못했어요: ${r.stderr.trim() || r.stdout.trim()}`);
      const url = r.stdout.trim().split(/\r?\n/).pop() ?? '';
      // 앱이 만든 PR은 번호로 바로 이 WP에 연결한다 (이후 상태는 이 번호로만 조회).
      const num = Number(url.match(/\/pull\/(\d+)/)?.[1]);
      if (num) {
        const pkg = this.pkgOf(wp);
        this.store.setPrLink(root, wp, {
          wp,
          title: pkg.title,
          branch: pkg.branch,
          base: pkg.base,
          state: req.draft ? 'draft' : 'open',
          repo: view.repo,
          number: num,
          url,
          prTitle: req.title.trim(),
          linkedBy: 'created',
          checkedAt: new Date().toISOString(),
        });
      }
      return { url };
    } finally {
      fs.rmSync(bodyFile, { force: true });
    }
  }

  // ───────────────────────── Unreal Editor에서 할 일 (editor-guide.yaml, 앱 전용) ─────────────────────────

  private digestCache = new Map<string, string>();

  /** Commit이 바꾼 내용의 요약 해시. 줄 번호·해시가 달라도(Rebase) 같은 변경이면 같다. */
  private async changeDigest(root: string, hash: string): Promise<string> {
    const hit = this.digestCache.get(hash);
    if (hit) return hit;
    const r = await git(root, ['show', '--format=', '--no-color', '--no-ext-diff', hash]);
    const body = r.stdout
      .split(/\r?\n/)
      .filter((l) => !l.startsWith('@@') && !l.startsWith('index '))
      .join('\n');
    const d = crypto.createHash('sha1').update(body).digest('hex');
    this.digestCache.set(hash, d);
    return d;
  }

  /**
   * step 확인의 근거(basis): 그 시점까지의 CT 완료 Commit 내용. after: CT-X면 CT-001…CT-X, before: PR이면 모든 CT.
   * before_commit: CT-X면 X 앞의 CT와 X의 현재 Claude 세션 (X는 아직 Commit 전이라 세션이 바뀌면 다시 확인한다).
   * 이후 CT, wf: 계획 Commit, 커밋하지 않은 에디터 변경, Push, 화면 상태는 근거에 들어가지 않는다.
   */
  private async guideBasis(root: string, pkg: PackageDef, done: Map<string, DoneInfo>, step: GuideStep): Promise<string> {
    const target = step.after ?? step.beforeCommit;
    const idx = target ? pkg.tasks.findIndex((t) => t.id === target) : pkg.tasks.length - 1;
    const parts: string[] = [];
    for (const t of pkg.tasks.slice(0, step.beforeCommit ? idx : idx + 1)) {
      const d = done.get(t.id);
      parts.push(`${t.id}:${d ? await this.changeDigest(root, d.hash) : '-'}`);
    }
    if (step.beforeCommit) parts.push(`session:${this.store.getSession(root, pkg.id, step.beforeCommit)?.sessionId ?? '-'}`);
    return crypto.createHash('sha1').update(parts.join('|')).digest('hex');
  }

  /** WP의 "에디터에서 할 일" 상태. 실제 CT 완료(trailer)와 저장된 확인 기록으로 매번 계산한다. */
  private async guideView(root: string, pkg: PackageDef, done: Map<string, DoneInfo>, merged: boolean): Promise<GuideStepView[] | undefined> {
    if (!pkg.editorGuide) return undefined;
    const allDone = pkg.tasks.length > 0 && pkg.tasks.every((t) => done.has(t.id));
    const out: GuideStepView[] = [];
    for (const step of pkg.editorGuide) {
      const target = step.after ?? step.beforeCommit;
      const idx = target ? pkg.tasks.findIndex((t) => t.id === target) : pkg.tasks.length - 1;
      // before_commit: 앞선 CT가 모두 완료되고 대상 CT를 실행해 Commit 준비 중일 때. 대상 CT가 Commit되면 지나간 안내다.
      const passed = !!step.beforeCommit && done.has(step.beforeCommit);
      const due = step.after
        ? done.has(step.after)
        : step.beforeCommit
          ? !passed && pkg.tasks.slice(0, idx).every((t) => done.has(t.id)) && !!this.store.getSession(root, pkg.id, step.beforeCommit)
          : allDone;
      const rec = this.store.getGuide(root, pkg.id, step.id);
      let checked: number[] = [];
      let stale: string | undefined;
      if (rec && due) {
        const basis = await this.guideBasis(root, pkg, done, step);
        if (rec.stepHash !== step.hash) stale = '안내 내용이 바뀌어 다시 확인해야 해요.';
        else if (rec.basis !== basis && step.beforeCommit) {
          stale = `${idx > 0 ? `앞선 작업(${idx === 1 ? pkg.tasks[0].id : `${pkg.tasks[0].id}…${pkg.tasks[idx - 1].id}`})의 커밋 내용이나 ` : ''}${step.beforeCommit}의 Claude 실행 세션이 바뀌어 다시 확인해야 해요.`;
        } else if (rec.basis !== basis) stale = `관련 작업(${!step.after ? '모든 CT' : idx === 0 ? step.after : `${pkg.tasks[0].id}…${step.after}`})의 커밋 내용이 바뀌어 다시 확인해야 해요.`;
        else checked = rec.checked;
      }
      const complete = due && step.items.every((_, i) => checked.includes(i));
      const later = step.after ? pkg.tasks.slice(idx + 1).map((t) => t.id) : [];
      out.push({
        id: step.id,
        title: step.title,
        after: step.after,
        beforeCommit: step.beforeCommit,
        passed: passed || undefined,
        beforePr: step.beforePr,
        items: await Promise.all(step.items.map(async (it, i) => ({ ...it, checked: checked.includes(i), pieRun: it.pie && (await this.pieRunView(root, pkg, done, step, i)) }))),
        due,
        complete,
        stale,
        blocks:
          merged || !due || complete
            ? undefined
            : step.beforeCommit
              ? `${step.beforeCommit} Commit과 Push`
              : later.length
                ? `${later.join(', ')} 실행, Push와 PR 생성`
                : 'Push와 PR 생성',
      });
    }
    return out;
  }

  /** 확인이 끝나지 않은 after: CT-X 안내가 있으면 X 뒤의 CT 실행·수정·Commit을 막는다 (X 자신의 Commit·Push는 막지 않음). */
  private requireGuideClear(pkg: PackageDef, ct: string, guide: GuideStepView[] | undefined) {
    if (!guide) return;
    const idx = pkg.tasks.findIndex((t) => t.id === ct);
    for (const st of guide) {
      if (!st.after || !st.due || st.complete) continue;
      const afterIdx = pkg.tasks.findIndex((t) => t.id === st.after);
      if (idx > afterIdx) throw new UserError(guideBlockText(st, `${ct}를 진행할 수 있어요`));
    }
  }

  /** before_commit: CT-X 안내 중 확인이 끝나지 않은 것 (X의 Commit만 막는다. 실행·수정 요청은 막지 않음) */
  private pendingCommitGuide(ct: string, guide: GuideStepView[] | undefined): GuideStepView | undefined {
    return guide?.find((st) => st.beforeCommit === ct && st.due && !st.complete);
  }

  /** 현재 확인 시점인 Editor Guide가 남아 있으면 어떤 Push 방식도 시작하지 않는다. */
  private async pendingPushGuide(root: string, pkg: PackageDef): Promise<GuideStepView | undefined> {
    const done = await deriveDone(root, pkg, this.wf!.project);
    return (await this.guideView(root, pkg, done, false))?.find((st) => st.due && !st.complete);
  }

  /** "에디터에서 할 일" 항목 확인 체크. 사람의 확인 기록일 뿐 빌드·검증·Commit·Push를 대신하거나 통과 처리하지 않는다. */
  async checkGuide(wp: string, stepId: string, index: number, checked: boolean): Promise<GuideCheckResult> {
    const root = this.requireRoot();
    this.reload();
    const pkg = this.pkgOf(wp);
    const step = pkg.editorGuide?.find((s) => s.id === stepId);
    if (!step) throw new UserError(`${wp}에 에디터 안내 ${stepId}가 없어요.`);
    if (!Number.isInteger(index) || index < 0 || index >= step.items.length) throw new UserError('없는 확인 항목이에요.');
    this.requireNotMerged(root, wp);
    const done = await deriveDone(root, pkg, this.wf!.project);
    const view = (await this.guideView(root, pkg, done, false))!.find((s) => s.id === stepId)!;
    if (view.passed) throw new UserError(`${step.beforeCommit}가 이미 Commit돼 이 안내는 지나갔어요.`);
    if (!view.due) {
      const when = step.after ? `${step.after} 커밋 완료 후` : step.beforeCommit ? `${step.beforeCommit}를 실행해 Commit 준비 중일 때` : '모든 CT 커밋 완료 후 PR 전';
      throw new UserError(`아직 확인할 시점이 아니에요 (${when}).`);
    }
    const basis = await this.guideBasis(root, pkg, done, step);
    const prev = this.store.getGuide(root, wp, stepId);
    const valid = prev && prev.stepHash === step.hash && prev.basis === basis ? prev.checked : [];
    const next = checked ? Array.from(new Set([...valid, index])).sort((a, b) => a - b) : valid.filter((i) => i !== index);
    this.store.setGuide(root, wp, stepId, { stepHash: step.hash, basis, checked: next, at: new Date().toISOString() });
    // 저장한 기록으로 같은 규칙(안내 해시·근거 무효화 포함)을 다시 계산해 그 카드의 최신 상태를 돌려준다.
    const after = (await this.guideView(root, pkg, done, false))!.find((s) => s.id === stepId)!;
    return { step: after, completeChanged: after.complete !== view.complete };
  }

  // ───────────────────────── PIE 위임 ─────────────────────────

  private noteClaudeLimit(info: Record<string, unknown>) {
    const rec = claudeEventUsage(info, Date.now(), this.claudeAccount);
    if (rec) this.store.setUsage('claude', mergeUsage(this.store.getUsage('claude'), rec));
  }

  /** 모델별 로그인 상태와 사용량. 모델 요청을 보내지 않고, 얻지 못하면 마지막으로 확인한 값을 그렇다고 표시해 돌려준다. */
  async modelUsage(model: PieModel): Promise<ModelUsage> {
    const none = { model, state: 'none' as const, limited: false, windows: [] };
    let login: ModelUsage['login'] = 'in';
    let account: string | undefined;
    let who: string | undefined;
    let note: string | undefined;
    if (model === 'claude') {
      let exe: string;
      try {
        exe = this.claudeExe ??= resolveClaudeExe();
      } catch (e) {
        return { ...none, login: 'unknown', note: (e as Error).message };
      }
      const a = await claudeAuthStatus(exe);
      if (!a.loggedIn && !a.error) return { ...none, login: 'out', note: CLAUDE_LOGIN_REQUIRED };
      login = a.loggedIn ? 'in' : 'unknown';
      account = a.plan;
      who = accountKey(a.who);
      if (a.loggedIn) {
        this.claudeAccount = who;
        const r = await claudeUsage(exe);
        if ('limits' in r) this.store.setUsage('claude', claudeQueryUsage(r.limits, Date.now(), who));
        else note = r.error;
      } else note = 'Claude 로그인 상태를 확인하지 못했어요.';
    } else {
      try {
        const r = await this.design.codex.usage();
        if (!r.loggedIn) return { ...none, login: 'out', note: 'Codex에 로그인되어 있지 않아요.' };
        account = r.plan;
        who = accountKey(r.who);
        if (r.limits) this.store.setUsage('codex', codexUsage(r.limits, Date.now(), who));
        else note = `이 로그인에서 사용량을 읽지 못했어요. ${r.error}`;
      } catch (e) {
        login = 'unknown';
        note = (e as Error).message;
      }
    }
    const rec = this.store.getUsage(model);
    // 다른 계정에서 본 값은 지금 계정의 사용량이 아니다.
    if (rec && who && rec.account && rec.account !== who) return { ...none, login, account, note: `${note ?? ''} 다른 계정의 마지막 값은 표시하지 않았어요.`.trim() };
    if (rec && note && (!who || !rec.account)) note += ' 마지막 값이 지금 계정의 것인지는 확인하지 못했어요.';
    return { model, login, account, note, ...usageView(rec, Date.now(), !note) };
  }

  /** 실행한 뒤 안내나 관련 작업이 바뀌었는지 비교할 값. before_commit은 같은 세션의 추가 작업도 구분한다. */
  private async pieBasis(root: string, pkg: PackageDef, done: Map<string, DoneInfo>, step: GuideStep): Promise<string> {
    return `${await this.guideBasis(root, pkg, done, step)}:${step.beforeCommit ? (this.store.getSession(root, pkg.id, step.beforeCommit)?.runs ?? 0) : ''}`;
  }

  private async pieRunView(root: string, pkg: PackageDef, done: Map<string, DoneInfo>, step: GuideStep, index: number): Promise<PieRunView | undefined> {
    const rec = this.store.getPie(root, pkg.id, step.id, index);
    if (!rec) return undefined;
    const { stepHash, basis, ...run } = rec;
    const stale = stepHash !== step.hash || basis !== (await this.pieBasis(root, pkg, done, step)) || undefined;
    if (run.status === 'running' && this.pieRun?.id !== run.id) {
      return { ...run, status: 'unknown', stale, reason: '끝나기 전에 앱이 꺼졌어요.', cleanup: '에디터에 PIE가 떠 있으면 직접 끝내세요.' };
    }
    return { ...run, stale };
  }

  /** 지금 맡길 수 있는 PIE 항목. 확인 체크와 같은 시점에만 허용한다. */
  private async pieTarget(wp: string, stepId: string, index: number) {
    const root = this.requireRoot();
    if (this.reload().errors.length) throw new UserError('.workflow에 오류가 있어 PIE를 맡길 수 없어요.');
    const pkg = this.pkgOf(wp);
    const step = pkg.editorGuide?.find((s) => s.id === stepId);
    const item = step?.items[index];
    if (!step || !item) throw new UserError(`${wp}에 에디터 안내 ${stepId}의 항목이 없어요.`);
    if (!item.pie) throw new UserError('이 항목에는 PIE 실행 설정(pie)이 없어요. 직접 확인하세요.');
    this.requireNotMerged(root, wp);
    const done = await deriveDone(root, pkg, this.wf!.project);
    const view = (await this.guideView(root, pkg, done, false))!.find((s) => s.id === stepId)!;
    if (!view.due) throw new UserError('아직 이 항목을 확인할 시점이 아니에요.');
    if ((await currentBranch(root)) !== pkg.branch) throw new UserError(`${pkg.branch} 브랜치에서만 맡길 수 있어요.`);
    return { root, pkg, step, item, spec: item.pie, basis: await this.pieBasis(root, pkg, done, step) };
  }

  async pieCheck(wp: string, stepId: string, index: number): Promise<PieReady> {
    const t = await this.pieTarget(wp, stepId, index);
    if (this.pieRun) return { ready: false, reason: PIE_BUSY };
    const s = new PieSession(t.spec, t.root, '', () => {});
    try {
      return await s.preflight();
    } finally {
      await s.finish();
    }
  }

  /** 고른 모델 하나로 실행을 시작한다. 실패해도 다른 모델로 넘어가지 않는다. */
  async pieStart(wp: string, stepId: string, index: number, model: PieModel): Promise<void> {
    if (model !== 'claude' && model !== 'codex') throw new UserError('Claude와 Codex 중 하나를 고르세요.');
    if (this.pieRun) throw new UserError(PIE_BUSY);
    this.requireIdle();
    const id = crypto.randomUUID();
    let settle!: () => void;
    const run: NonNullable<WorkflowService['pieRun']> = { root: this.requireRoot(), id, abort: new AbortController(), done: new Promise((r) => (settle = r)) };
    this.pieRun = run;
    let actId: number | undefined;
    let unlock: (() => void) | undefined;
    let session: PieSession | undefined;
    const end = () => {
      unlock?.();
      if (actId !== undefined) this.endActivity(actId);
      this.pieRun = undefined;
      settle();
    };
    try {
      const t = await this.pieTarget(wp, stepId, index);
      unlock = await lockEditor(t.root);
      if (!unlock) throw new UserError('다른 앱 창에서 같은 에디터에 PIE를 맡긴 상태예요. 끝난 뒤 다시 시도하세요.');
      const target = t.step.after ?? t.step.beforeCommit ?? PACKAGE_SCOPE;
      actId = this.beginActivity({ kind: 'pie', label: `PIE 위임 실행 중 (${model === 'claude' ? 'Claude' : 'Codex'})`, wp, target, detail: '에디터 확인하는 중', cancellable: true });
      const dir = this.store.pieDir(id);
      session = new PieSession(t.spec, t.root, dir, (label) => {
        const a = this.acts.get(actId!);
        if (a) a.detail = label;
        this.touchActivity(actId!);
      });
      const ready = await session.preflight();
      if (!ready.ready) throw new UserError(ready.reason!);
      if (model === 'claude') {
        this.claudeExe ??= resolveClaudeExe();
        await this.requireClaudeLogin();
      }
      if (run.abort.signal.aborted) throw new UserError(run.why ?? 'PIE 위임을 취소했어요.');
      // 확인하는 사이 코드 작업이 시작됐으면 무엇을 확인한 결과인지 알 수 없다.
      this.requireIdle();
      fs.mkdirSync(dir, { recursive: true });
      const rec: PieRunRecord = { id, model, status: 'running', startedAt: new Date().toISOString(), conditions: [], evidence: [], stepHash: t.step.hash, basis: t.basis };
      this.store.setPie(t.root, wp, stepId, index, rec);
      const prompt = piePrompt(t.item, t.spec);
      void this.runPie(run, session, model, prompt, dir)
        .catch((e: Error) => e.message)
        .then(async (error) => {
          const cleanup = await session!.finish();
          const why = run.why ?? error;
          const verdict = session!.judge(why);
          // 실행 기록은 지금 저장소가 아니라 시작한 저장소에 남긴다.
          this.store.setPie(t.root, wp, stepId, index, { ...rec, ...verdict, status: run.cancelled ? 'cancelled' : verdict.status, cleanup, evidence: session!.evidence, finishedAt: new Date().toISOString() });
        })
        .catch((e: Error) => this.store.setPie(t.root, wp, stepId, index, { ...rec, status: 'unknown', reason: e.message, finishedAt: new Date().toISOString() }))
        .finally(() => {
          end();
          this.emit('pie-changed');
        });
      this.emit('pie-changed');
    } catch (e) {
      await session?.finish();
      end();
      throw e instanceof UserError ? e : new UserError((e as Error).message);
    }
  }

  /** PIE를 열어 구성을 확인한 뒤, 모델에게 PIE 도구만 주고 끝까지 기다린다. 멈춘 이유가 있으면 돌려준다. */
  private async runPie(run: NonNullable<WorkflowService['pieRun']>, session: PieSession, model: PieModel, prompt: string, dir: string): Promise<string | undefined> {
    let host: PieHost | undefined;
    run.abort.signal.addEventListener('abort', () => session.halt());
    const limitMs = Number(process.env.WF_PIE_LIMIT_MS ?? 15 * 60_000);
    const timer = setTimeout(() => {
      run.why ??= `제한 시간(${Math.round(limitMs / 60_000)}분)을 넘겨 멈췄어요.`;
      run.abort.abort();
    }, limitMs);
    try {
      const failed = await session.open();
      if (failed || run.abort.signal.aborted) return failed;
      host = await PieHost.open(session);
      if (model === 'codex') {
        await this.design.codex.turn({
          cwd: dir,
          instructions: PIE_INSTRUCTIONS,
          text: () => prompt,
          mcp: { name: PIE_SERVER, config: host.config },
          signal: run.abort.signal,
          onThread: () => {},
          onText: () => {},
          onActivity: () => {},
        });
        return undefined;
      }
      const sessionId = crypto.randomUUID();
      const claude = new ClaudeRun({
        exe: this.claudeExe!,
        cwd: dir,
        prompt,
        systemAppend: PIE_INSTRUCTIONS,
        sessionId,
        resume: false,
        allow: [],
        protect: [],
        maxTurns: 0,
        timeoutMs: limitMs + 60_000,
        logFile: path.join(dir, 'claude.ndjson'),
        logInfo: { repo: repoKey(run.root) },
        classify: () => 'outOfScope',
        args: claudePieArgs(host, sessionId, this.wf?.project.claude.model),
      });
      claude.on('limit', (info: Record<string, unknown>) => this.noteClaudeLimit(info));
      return await new Promise<string | undefined>((resolve) => {
        claude.on('event', (e: RunEvent) => e.type === 'done' && resolve(e.outcome === 'success' ? undefined : (e.message ?? 'Claude가 오류로 끝났어요.')));
        run.abort.signal.addEventListener('abort', () => claude.cancel());
        claude.start();
        if (run.abort.signal.aborted) claude.cancel();
      });
    } finally {
      clearTimeout(timer);
      host?.close();
    }
  }

  /** 진행 중인 위임을 멈추고, 앱이 시작한 PIE를 정리할 때까지 기다린다. */
  async stopPie(why: string): Promise<void> {
    const r = this.pieRun;
    if (!r) return;
    if (!r.abort.signal.aborted) {
      r.why = why;
      r.cancelled = true;
      r.abort.abort();
    }
    await r.done;
  }

  async pieCancel(): Promise<void> {
    if (!this.pieRun) throw new UserError('진행 중인 PIE 위임이 없어요.');
    await this.stopPie('사용자가 취소했어요.');
  }

  /** 위임 실행에서 저장한 캡처. 기록에 있는 것만 읽는다. */
  pieCapture(wp: string, stepId: string, index: number, evidence: string): string {
    const rec = this.store.getPie(this.requireRoot(), wp, stepId, index);
    const e = rec?.evidence.find((x) => x.id === evidence && x.capture);
    if (!rec || !e) throw new UserError('캡처가 없어요.');
    return `data:image/png;base64,${fs.readFileSync(path.join(this.store.pieDir(rec.id), `${e.id}.png`)).toString('base64')}`;
  }

  // ───────────────────────── WP 완료 (PR Merge 확인) ─────────────────────────

  private prCheck?: Promise<{ checked: number; errors: number }>;

  /**
   * 연결된 PR 상태를 gh로 다시 확인한다. 동시에 여러 번 불려도 한 번만 조회한다.
   * 실패하면 이전 확인 기록은 그대로 두고 오류와 시각만 남긴다 (완료로 추정하지 않는다).
   */
  checkPrs(): Promise<{ checked: number; errors: number }> {
    this.prCheck ??= this.doCheckPrs().finally(() => {
      this.prCheck = undefined;
    });
    return this.prCheck;
  }

  /** 조회하는 동안 PR 생성 등으로 연결이 바뀌었으면 오래된 결과로 덮어쓰지 않는다. */
  private linkChanged(root: string, rec: PrLinkRecord): boolean {
    const latest = this.store.prLinks(root)[rec.wp];
    return !!latest && latest.number !== rec.number;
  }

  private async doCheckPrs(): Promise<{ checked: number; errors: number }> {
    const root = this.requireRoot();
    const wf = this.wf ?? this.reload();
    const remote = wf.project.remote;
    const exe = resolveGh();
    const url = await git(root, ['remote', 'get-url', remote]);
    const repo = process.env.WF_GH_REPO ?? (url.code === 0 ? githubRepoFromUrl(url.stdout) : null);
    const recs = this.store.prLinks(root);
    // 확인 대상: 연결 기록이 있는 WP(Merge 확인된 것 제외 — Merge는 되돌릴 수 없다)와,
    // 현재 계획의 WP 중 작업 브랜치가 로컬·원격에 있어 PR이 있을 수 있는 WP.
    const targets = new Map<string, PrLinkRecord>();
    for (const r of Object.values(recs)) if (r.state !== 'merged') targets.set(r.wp, r);
    for (const p of wf.packages) {
      const r = recs[p.id];
      if (r?.state === 'merged') continue;
      const hasBranch = (await refExists(root, `refs/heads/${p.branch}`)) || (await refExists(root, `refs/remotes/${remote}/${p.branch}`));
      if (!r && !hasBranch) continue;
      // 계획이 있으면 요약을 최신 계획으로 갱신한다.
      targets.set(p.id, { ...(r ?? { wp: p.id, state: 'none' as const }), title: p.title, branch: p.branch, base: p.base });
    }
    let checked = 0;
    let errors = 0;
    // Stacked WP의 선행 PR (아직 MERGED로 확인되지 않은 것만)
    for (const p of wf.packages) {
      const st = this.activeStack(root, p.id);
      if (!st || parentPrConfirmed(st)) continue;
      if ((!exe || !repo) && !st.parentPr) continue;
      if ((await this.checkParentPr(root, p.id)).failed) errors++;
      else checked++;
    }
    for (const rec of targets.values()) {
      // gh가 없거나 GitHub 저장소가 아니면, 연결한 적 없는 WP에 "확인 불가"를 새로 만들지 않는다 (연결 기록이 있으면 실패로 남긴다).
      if ((!exe || !repo) && !recs[rec.wp]) continue;
      const at = new Date().toISOString();
      try {
        if (!exe) throw new Error('GitHub CLI(gh)를 찾지 못했어요. 설치 후 gh auth login을 실행하세요.');
        if (!repo) throw new Error(`원격 ${remote}이 GitHub 저장소가 아니에요.`);
        let next: PrLinkRecord;
        if (rec.number) {
          const d = await viewPr(exe, root, rec.repo ?? repo, rec.number);
          if (d.headRefName !== rec.branch) throw new Error(`연결된 PR #${rec.number}의 브랜치(${d.headRefName})가 ${rec.branch}와 달라요. 자동으로 판정하지 않았어요.`);
          next = withDetail(rec, rec.repo ?? repo, d, at);
        } else {
          const pick = pickLinked(await listPrsForHead(exe, root, repo, rec.branch), rec.wp, rec.branch, rec.base);
          if (pick.link) next = { ...withDetail(rec, repo, pick.link, at), linkedBy: 'search' };
          else if (pick.ambiguous) {
            next = {
              ...rec,
              state: 'ambiguous',
              checkedAt: at,
              error: undefined,
              errorAt: undefined,
              candidates: pick.ambiguous.map((c) => ({ number: c.number, url: c.url, state: c.state })),
              note: pick.reason,
            };
          } else next = { ...rec, state: 'none', checkedAt: at, error: undefined, errorAt: undefined, candidates: undefined, note: undefined };
        }
        if (this.linkChanged(root, rec)) continue;
        this.store.setPrLink(root, rec.wp, next);
        checked++;
      } catch (e) {
        errors++;
        if (this.linkChanged(root, rec)) continue;
        this.store.setPrLink(root, rec.wp, { ...rec, error: (e as Error).message.split('\n')[0], errorAt: at });
      }
    }
    return { checked, errors };
  }
}
