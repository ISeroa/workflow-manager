import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FONT_LIMITS, type CheckResult, type CodexFinding, type PieModel, type PieRunView, type RunOutcome, type SectionId, type ThemeChoice, type ViewState, type WpPrState } from '../shared/types.js';
import { repoKey, setPersonalPaths } from './personal.js';
import type { UsageRecord } from './usage.js';

/** CT 하나의 로컬 실행 기록. Commit하면 지운다. */
export interface SessionRecord {
  sessionId: string;
  branch: string;
  startHead: string;
  runs: number;
  lastOutcome?: RunOutcome;
  /** 사용자가 이 CT에 추가로 허용한 범위 밖 경로 */
  extraAllow?: string[];
  /** 이번 CT 실행에서 한도 초기화 후 자동 재개를 선택함 */
  autoResume?: boolean;
  /** 한도 초기화를 기다리는 자동 재개 예약 */
  wait?: ResumeWait;
  /** 자동 재개를 예약하지 않았거나 예약을 끝낸 이유 */
  resumeNote?: string;
  /** 이미 지난 초기화 시각으로 거절돼 짧은 간격으로 다시 예약한 횟수 (PC 시계가 서버보다 빠를 때) */
  earlyResumes?: number;
  /** 자동 검증을 시작하지 못했거나 결과를 인정하지 않은 이유 */
  verifyNote?: string;
  /** 이번 CT 실행에서 Codex 자동 검토를 선택함 */
  codexReview?: boolean;
  /** 마지막 Codex 자동 검토 */
  review?: CodexReviewRecord;
}

/** Codex 자동 검토 한 번. 실행(run)·작업 트리 지문·CT 계약이 같은 요청을 이미 보냈으면 다시 시작하지 않는다. */
export interface CodexReviewRecord {
  id: string;
  /** 검토한 변경을 남긴 Claude 실행 횟수 (SessionRecord.runs) */
  run: number;
  fingerprint: string;
  contract: string;
  /** Codex에 요청을 보내지 않고 끝났거나 아직 보내기 전. 같은 내용을 다시 검증하면 검토할 수 있다. */
  unsent?: boolean;
  /** 같은 내용을 사용자가 다시 요청한 횟수 */
  attempt?: number;
  /** 요청한 앱 프로세스. 다른 앱 창이 아직 검토 중인지 확인한다. */
  pid?: number;
  /** running인데 앱이 검토 중이 아니면 도중에 앱이 꺼진 것이다. skipped는 요청을 보내지 않고 멈춘 것 (이유는 error). */
  status: 'running' | 'done' | 'error' | 'cancelled' | 'skipped';
  startedAt: string;
  finishedAt?: string;
  error?: string;
  summary?: string;
  findings?: CodexFinding[];
  binaries?: string[];
}

/** 자동 재개 예약. 재개 직전에 아래 값이 모두 그대로일 때만 같은 세션을 이어간다. */
export interface ResumeWait {
  id: string;
  /** 저장소(repoKey)·WP·CT */
  repo: string;
  wp: string;
  ct: string;
  sessionId: string;
  branch: string;
  head: string;
  /** 대기를 시작할 때의 작업 트리 지문 (Claude가 남긴 부분 수정 포함) */
  fingerprint: string;
  /** Claude를 실행할 때의 CT 계약과 실행 설정 해시 */
  contract: string;
  resetsAt: number;
  resumeAt: number;
  /** 재개 직전 확인이 일시적인 오류로 실패해 미룬 횟수 */
  retries?: number;
  createdAt: string;
}

/** 더 이상 이어서 실행하지 않는 세션 (예: Rebase로 HEAD가 바뀜). 기록과 로그는 남긴다. */
export interface ArchivedSession extends SessionRecord {
  wp: string;
  ct: string;
  archivedAt: string;
  reason: string;
}

/** 검증 결과. 작업 트리 지문이 같을 때만 유효하다. */
export interface VerifyRecord {
  fingerprint: string;
  results: CheckResult[];
  at: string;
  logFile: string;
}

/** 앱이 시작한 Rebase. 실제 진행 여부는 항상 Git 상태로 다시 판단한다. */
export interface RebaseRecord {
  wp: string;
  branch: string;
  origHead: string;
  onto: string;
  startedAt: string;
  /** 시작 시점 원격 작업 브랜치 해시 (없으면 미Push 브랜치) */
  remoteHash?: string;
  /**
   * 시작 시점에 완료였던 CT와 근거 trailer Commit 해시. Rebase 후 branch·base 어디에서도 근거를 찾지 못한 CT를
   * 앱을 다시 켜도 '확인 필요'로 막기 위해 남긴다. 완료 여부 자체는 항상 trailer로 다시 계산한다.
   */
  doneBefore?: Record<string, string>;
  /** base: 최신 base 반영, parent: 선행 브랜치 갱신 반영(Update from Parent), target: 최종 대상으로 이동(Rebase onto Target) */
  mode?: 'base' | 'parent' | 'target';
  /** parent/target일 때 git rebase --onto의 upstream (Stack Anchor) */
  upstream?: string;
  /** 시작 전에 만든 백업 브랜치 */
  backup?: string;
  /** 끝났으면 새 HEAD와 시각. 이후 이력 덮어쓰기 Push 판단에 쓴다. */
  doneHead?: string;
  doneAt?: string;
}

/**
 * 선행 PR 브랜치(임시 기반) 위에서 시작한 WP. 최종 대상은 package.yaml의 base다.
 * 상태(대기·선행 갱신·Rebase 가능·충돌)는 저장하지 않고 항상 Git으로 다시 계산한다.
 */
export interface StackRecord {
  wp: string;
  /** 구현(작업) 브랜치 */
  branch: string;
  /** 최종 대상 브랜치 이름 (예: master) */
  target: string;
  /** 임시 기반(선행) 브랜치 이름 */
  parent: string;
  /** 구현 Commit이 시작되는 기준 Commit. 이 Commit 이후만 구현 Commit으로 본다. */
  anchor: string;
  createdAt: string;
  updatedAt: string;
  /** Update from Parent·Rebase onto Target 전에 만든 백업 브랜치 (최신이 마지막) */
  backups: string[];
  /** Rebase onto Target을 마쳤으면 그 시각과 새 HEAD. 이후로는 Stacked가 아니다. */
  completed?: { at: string; head: string; onto: string };
  /**
   * 선행 브랜치에 연결된 GitHub PR (선행 브랜치 → 최종 대상). 번호를 저장해 두고 이후에는 번호로만 조회한다.
   * Rebase onto Target은 이 PR이 실제 MERGED일 때만 허용한다 (트리 일치만으로는 허용하지 않음).
   */
  parentPr?: ParentPrRecord;
}

export interface ParentPrRecord {
  repo: string;
  number?: number;
  url?: string;
  state?: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft?: boolean;
  head?: string;
  base?: string;
  mergedAt?: string;
  /** 마지막으로 조회에 성공한 시각 */
  checkedAt?: string;
  /** 연결을 못 했거나 조건이 맞지 않을 때의 이유 (성공한 확인에서도 남을 수 있음: 예 base 불일치) */
  note?: string;
  /** 마지막 조회 실패 (이전 상태는 그대로 둔다) */
  error?: string;
  errorAt?: string;
}

/**
 * WP와 연결된 GitHub PR과 마지막으로 확인한 상태. WP 완료(Merge) 판단의 근거다.
 * 현재 브랜치에 계획 파일이 없어도 지우지 않는다 (완료 WP 요약·PR 링크를 계속 보여 주기 위해).
 */
export interface PrLinkRecord {
  wp: string;
  /** 마지막으로 본 WP 요약 (계획 파일이 없는 브랜치에서도 보여 주기 위해) */
  title: string;
  branch: string;
  base: string;
  state: WpPrState;
  repo?: string;
  number?: number;
  url?: string;
  prTitle?: string;
  mergedAt?: string;
  closedAt?: string;
  /** 앱에서 PR을 만들며 연결했는지, 검색(브랜치·base·본문의 WP 표시가 모두 일치)으로 연결했는지 */
  linkedBy?: 'created' | 'search';
  /** 마지막으로 조회에 성공한 시각 */
  checkedAt?: string;
  /** 마지막 조회 실패 (성공하면 지운다). 실패해도 위의 상태는 그대로 둔다. */
  error?: string;
  errorAt?: string;
  /** ambiguous일 때 자동 연결하지 않은 이유 */
  note?: string;
  /** ambiguous일 때 후보 PR */
  candidates?: { number: number; url: string; state: string }[];
}

/**
 * "에디터에서 할 일" step의 사람 확인 기록. 확인할 때의 step 정의 해시와 관련 작업 근거(basis)가 지금과 같을 때만 유효하다.
 * 체크는 확인 기록일 뿐 빌드·검증·Commit·Push를 대신하지 않는다.
 */
export interface GuideCheckRecord {
  stepHash: string;
  basis: string;
  /** 확인한 항목 번호 (0부터) */
  checked: number[];
  at: string;
}

/** PIE 위임 실행 기록. 확인 체크(GuideCheckRecord)와 별개다. */
export interface PieRunRecord extends Omit<PieRunView, 'stale'> {
  stepHash: string;
  basis: string;
}

interface RepoData {
  sessions: Record<string, SessionRecord>;
  verify?: Record<string, VerifyRecord>;
  /** 마지막으로 선택한 WP/CT (화면 복원용) */
  ui?: { wp?: string; ct?: string };
  /** WP 펼침·완료 숨김·상세 영역 접힘 */
  view?: ViewState;
  /** 이 저장소에서 쓸 Unreal 엔진 폴더 (개인 지정) */
  ueRoot?: string;
  archivedSessions?: ArchivedSession[];
  rebase?: RebaseRecord;
  /** WP별 Stacked Branch 기록 (선행 브랜치 위에서 시작한 WP) */
  stacks?: Record<string, StackRecord>;
  /** WP별 PR 연결과 마지막 확인 상태 */
  prs?: Record<string, PrLinkRecord>;
  /** "에디터에서 할 일" 사람 확인 기록 (키: WP/step id). 공용 YAML에는 쓰지 않는다. */
  guides?: Record<string, GuideCheckRecord>;
  /** PIE 위임의 마지막 실행 (키: WP/step id/항목 번호) */
  pie?: Record<string, PieRunRecord>;
}

interface Settings {
  theme: ThemeChoice;
  uiFontSize: number;
  codeFontSize: number;
  claudeExe?: string;
  ghExe?: string;
}

interface StoreData {
  lastRepo?: string;
  settings: Settings;
  repos: Record<string, RepoData>;
  /** 마지막으로 확인한 모델 사용량. 계정은 해시로만 남긴다. */
  usage?: Partial<Record<PieModel, UsageRecord>>;
}

const THEMES: ThemeChoice[] = ['system', 'light', 'dark'];
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
const SECTIONS: SectionId[] = ['def', 'chat', 'log', 'diff', 'verify', 'review'];

/** 범위를 벗어나거나 숫자가 아니면 기본값 */
function fontSize(v: unknown, lim: { min: number; max: number; def: number }): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(lim.max, Math.max(lim.min, Math.round(v))) : lim.def;
}

function cleanView(v: unknown): ViewState | undefined {
  if (!isObj(v)) return undefined;
  const strs = (a: unknown) => (Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : undefined);
  return {
    expanded: strs(v.expanded),
    hideDone: v.hideDone === true,
    doneOpen: strs(v.doneOpen),
    completedOpen: v.completedOpen === true,
    collapsed: strs(v.collapsed)?.filter((x): x is SectionId => SECTIONS.includes(x as SectionId)),
  };
}

/**
 * 개인 PC에만 남는 상태 (최근 저장소, 화면 선택, 테마, 개인 경로, Claude 세션, 검증 결과).
 * Git으로 공유하지 않는다. 비밀번호·토큰은 저장하지 않는다 (로그인은 각 도구가 관리).
 */
export class LocalStore {
  private data: StoreData;
  private readonly file: string;
  private notices: string[] = [];
  /** 상태 파일을 읽은 시각. 이보다 나중에 생긴 실행 권한은 켜져 있는 다른 앱 창이 가져간 것이다. */
  private readonly loadedAt = Date.now();
  private claims = new Map<string, string>();

  constructor(readonly dir: string) {
    this.file = path.join(dir, 'state.json');
    this.data = this.load();
    this.syncPersonal();
  }

  /** 손상된 파일 때문에 앱이 멈추지 않게, 읽지 못하면 백업해 두고 기본값으로 시작한다. */
  private load(): StoreData {
    const empty: StoreData = { settings: { theme: 'system', uiFontSize: FONT_LIMITS.ui.def, codeFontSize: FONT_LIMITS.code.def }, repos: {} };
    if (!fs.existsSync(this.file)) return empty;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      const backup = path.join(this.dir, `state.broken-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
      try {
        fs.renameSync(this.file, backup);
      } catch {
        /* 백업 실패해도 기본값으로 계속 */
      }
      this.notices.push(`로컬 설정 파일을 읽지 못해 기본값으로 시작했어요 (${(e as Error).message}). 이전 파일: ${backup}`);
      return empty;
    }
    if (!isObj(raw)) {
      this.notices.push('로컬 설정 파일 형식이 올바르지 않아 기본값으로 시작했어요.');
      return empty;
    }
    const s = isObj(raw.settings) ? raw.settings : {};
    const theme = THEMES.includes(s.theme as ThemeChoice) ? (s.theme as ThemeChoice) : 'system';
    const repos: Record<string, RepoData> = {};
    if (isObj(raw.repos)) {
      for (const [k, v] of Object.entries(raw.repos)) {
        if (!isObj(v)) continue;
        repos[k] = { ...(v as unknown as RepoData), sessions: isObj(v.sessions) ? (v.sessions as RepoData['sessions']) : {}, view: cleanView(v.view) };
      }
    }
    const settings: Settings = {
      theme,
      uiFontSize: fontSize(s.uiFontSize, FONT_LIMITS.ui),
      codeFontSize: fontSize(s.codeFontSize, FONT_LIMITS.code),
      claudeExe: str(s.claudeExe),
      ghExe: str(s.ghExe),
    };
    const usage: StoreData['usage'] = {};
    for (const m of ['claude', 'codex'] as const) {
      const u = isObj(raw.usage) ? raw.usage[m] : undefined;
      if (isObj(u) && typeof u.at === 'number' && Array.isArray(u.windows)) usage[m] = u as unknown as UsageRecord;
    }
    return { lastRepo: str(raw.lastRepo), settings, repos, usage };
  }

  private save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.notices.push(`로컬 설정을 저장하지 못했어요: ${(e as Error).message}`);
    }
  }

  private syncPersonal() {
    const ueRoots: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.data.repos)) if (v.ueRoot) ueRoots[k] = v.ueRoot;
    setPersonalPaths({ claudeExe: this.data.settings.claudeExe, ghExe: this.data.settings.ghExe, ueRoots });
  }

  /** 화면에 한 번 보여줄 알림 (손상 복구, 경로 해제 등) */
  takeNotices(): string[] {
    const n = this.notices;
    this.notices = [];
    return n;
  }

  addNotice(msg: string) {
    this.notices.push(msg);
  }

  get lastRepo(): string | undefined {
    return this.data.lastRepo;
  }

  set lastRepo(v: string | undefined) {
    this.data.lastRepo = v;
    this.save();
  }

  get theme(): ThemeChoice {
    return this.data.settings.theme;
  }

  set theme(v: ThemeChoice) {
    this.data.settings.theme = THEMES.includes(v) ? v : 'system';
    this.save();
  }

  get fonts(): { ui: number; code: number } {
    return { ui: this.data.settings.uiFontSize, code: this.data.settings.codeFontSize };
  }

  setFonts(f: { ui?: number; code?: number }) {
    if (f.ui !== undefined) this.data.settings.uiFontSize = fontSize(f.ui, FONT_LIMITS.ui);
    if (f.code !== undefined) this.data.settings.codeFontSize = fontSize(f.code, FONT_LIMITS.code);
    this.save();
  }

  get toolPaths(): { claudeExe?: string; ghExe?: string } {
    return { claudeExe: this.data.settings.claudeExe, ghExe: this.data.settings.ghExe };
  }

  setToolPath(tool: 'claude' | 'gh', p: string | undefined) {
    if (tool === 'claude') this.data.settings.claudeExe = p;
    else this.data.settings.ghExe = p;
    this.save();
    this.syncPersonal();
  }

  private repo(root: string) {
    return (this.data.repos[repoKey(root)] ??= { sessions: {} });
  }

  getUeRoot(root: string): string | undefined {
    return this.repo(root).ueRoot;
  }

  setUeRoot(root: string, p: string | undefined) {
    this.repo(root).ueRoot = p;
    this.save();
    this.syncPersonal();
  }

  getSelection(root: string): { wp?: string; ct?: string } | undefined {
    return this.data.repos[repoKey(root)]?.ui;
  }

  setSelection(root: string, sel: { wp?: string; ct?: string } | undefined) {
    const r = this.repo(root);
    const prev = JSON.stringify(r.ui ?? null);
    r.ui = sel;
    if (JSON.stringify(sel ?? null) !== prev) this.save();
  }

  getView(root: string): ViewState | undefined {
    return this.data.repos[repoKey(root)]?.view;
  }

  setView(root: string, view: ViewState) {
    const r = this.repo(root);
    const next = cleanView(view);
    if (JSON.stringify(next ?? null) === JSON.stringify(r.view ?? null)) return;
    r.view = next;
    this.save();
  }

  getSession(root: string, wp: string, ct: string): SessionRecord | undefined {
    return this.repo(root).sessions[`${wp}/${ct}`];
  }

  setSession(root: string, wp: string, ct: string, rec: SessionRecord) {
    this.repo(root).sessions[`${wp}/${ct}`] = rec;
    this.save();
  }

  /** 이 저장소에서 자동 재개를 기다리는 예약 */
  waits(root: string): ResumeWait[] {
    return Object.values(this.data.repos[repoKey(root)]?.sessions ?? {}).flatMap((s) => (s.wait ? [s.wait] : []));
  }

  /**
   * 예약을 처리할 권한을 하나만 준다. 같은 로컬 상태를 읽은 다른 앱 프로세스와 겹쳐도 먼저 파일을 만든 쪽만 처리한다.
   * mine: 이 앱이 가져옴, taken: 켜져 있는 다른 앱 창이 가져감, done: 이미 처리했는데 기록에만 남은 예약.
   * 이 앱이 상태를 읽기 전에 생겼고 처리를 마치지 못한 권한은 앱이 도중에 꺼진 것이므로, 다음 번호의 파일로 다시 가져온다.
   */
  claimWait(id: string): 'mine' | 'taken' | 'done' {
    const dir = path.join(this.dir, 'claims');
    fs.mkdirSync(dir, { recursive: true });
    for (let n = 1; ; n++) {
      const file = path.join(dir, n === 1 ? id : `${id}.${n}`);
      try {
        fs.writeFileSync(file, '', { flag: 'wx' });
        this.claims.set(id, file);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      if (fs.statSync(file).mtimeMs >= this.loadedAt) return 'taken';
      if (fs.readFileSync(file, 'utf8')) return 'done';
    }
    this.pruneClaims(dir);
    return 'mine';
  }

  /** 오래된 기록은 더 필요 없다. */
  private pruneClaims(dir: string) {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > 60 * 86_400_000) fs.rmSync(p);
      } catch {
        /* 다른 프로세스가 먼저 지웠으면 무시 */
      }
    }
  }

  private reviewClaim(key: string[]): string {
    return path.join(this.dir, 'claims', `review-${crypto.createHash('sha1').update(JSON.stringify(key)).digest('hex')}`);
  }

  /** 같은 검토 요청을 이 앱이나 다른 앱 프로세스가 이미 보냈는지 */
  reviewClaimed(key: string[]): boolean {
    return fs.existsSync(this.reviewClaim(key));
  }

  /**
   * Codex 검토 요청을 보낼 권한. 같은 로컬 상태를 쓰는 앱 중 먼저 파일을 만든 하나만 true를 받는다.
   * 보내기 바로 앞에서만 부르고 돌려주지 않으므로, 파일이 있으면 요청이 나간 것이다.
   */
  claimReview(key: string[]): boolean {
    const file = this.reviewClaim(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(file, '', { flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e;
    }
    this.pruneClaims(path.dirname(file));
    return true;
  }

  /** 가져온 예약의 해제를 저장했음을 남긴다. 저장이 실패해 예약이 다시 읽혀도 두 번 실행하지 않는다. */
  settleWait(id: string) {
    const file = this.claims.get(id);
    this.claims.delete(id);
    try {
      if (file) fs.writeFileSync(file, 'done');
    } catch {
      /* 남기지 못하면 다음 실행에서 처리하지 못한 예약으로 본다 */
    }
  }

  deleteSession(root: string, wp: string, ct: string) {
    delete this.repo(root).sessions[`${wp}/${ct}`];
    this.save();
  }

  /** WP의 진행 중 세션을 보관으로 옮긴다. 다음 실행은 새 세션으로 시작한다. */
  archiveSessions(root: string, wp: string, reason: string): number {
    const r = this.repo(root);
    let n = 0;
    for (const [key, rec] of Object.entries(r.sessions)) {
      const [w, ct] = key.split('/');
      if (w !== wp) continue;
      (r.archivedSessions ??= []).push({ ...rec, wait: undefined, wp: w, ct, archivedAt: new Date().toISOString(), reason });
      delete r.sessions[key];
      n++;
    }
    this.save();
    return n;
  }

  /** CT 하나의 세션을 보관으로 옮긴다 (로그 파일은 세션 id별이라 그대로 남는다). */
  archiveSession(root: string, wp: string, ct: string, reason: string): ArchivedSession | undefined {
    const r = this.repo(root);
    const rec = r.sessions[`${wp}/${ct}`];
    if (!rec) return undefined;
    const archived: ArchivedSession = { ...rec, wait: undefined, wp, ct, archivedAt: new Date().toISOString(), reason };
    (r.archivedSessions ??= []).push(archived);
    delete r.sessions[`${wp}/${ct}`];
    this.save();
    return archived;
  }

  /** 보관한 세션 목록 (테스트·화면 확인용) */
  archivedSessions(root: string, wp?: string, ct?: string): ArchivedSession[] {
    return (this.data.repos[repoKey(root)]?.archivedSessions ?? []).filter((a) => (!wp || a.wp === wp) && (!ct || a.ct === ct));
  }

  getVerify(root: string, wp: string, scope: string): VerifyRecord | undefined {
    return this.repo(root).verify?.[`${wp}/${scope}`];
  }

  setVerify(root: string, wp: string, scope: string, rec: VerifyRecord) {
    const r = this.repo(root);
    (r.verify ??= {})[`${wp}/${scope}`] = rec;
    this.save();
  }

  /** WP의 검증 결과를 모두 무효화한다 (로그 파일은 남긴다). */
  clearVerify(root: string, wp: string): number {
    const v = this.repo(root).verify ?? {};
    const keys = Object.keys(v).filter((k) => k.startsWith(`${wp}/`));
    for (const k of keys) delete v[k];
    this.save();
    return keys.length;
  }

  getUsage(model: PieModel): UsageRecord | undefined {
    return this.data.usage?.[model];
  }

  setUsage(model: PieModel, rec: UsageRecord) {
    (this.data.usage ??= {})[model] = rec;
    this.save();
  }

  getPie(root: string, wp: string, step: string, index: number): PieRunRecord | undefined {
    return this.repo(root).pie?.[`${wp}/${step}/${index}`];
  }

  setPie(root: string, wp: string, step: string, index: number, rec: PieRunRecord) {
    (this.repo(root).pie ??= {})[`${wp}/${step}/${index}`] = rec;
    this.save();
  }

  /** PIE 위임 실행의 작업 폴더 (모델 로그와 캡처) */
  pieDir(id: string): string {
    return path.join(this.dir, 'pie', id);
  }

  getGuide(root: string, wp: string, step: string): GuideCheckRecord | undefined {
    return this.repo(root).guides?.[`${wp}/${step}`];
  }

  setGuide(root: string, wp: string, step: string, rec: GuideCheckRecord) {
    (this.repo(root).guides ??= {})[`${wp}/${step}`] = rec;
    this.save();
  }

  /** WP의 에디터 확인 기록과 PIE 위임 결과를 모두 지운다 (Rebase 후 재확인). */
  clearGuides(root: string, wp: string): number {
    const g = this.repo(root).guides ?? {};
    const keys = Object.keys(g).filter((k) => k.startsWith(`${wp}/`));
    for (const k of keys) delete g[k];
    const pie = this.repo(root).pie ?? {};
    const runs = Object.keys(pie).filter((k) => k.startsWith(`${wp}/`));
    for (const k of runs) delete pie[k];
    if (keys.length || runs.length) this.save();
    return keys.length;
  }

  prLinks(root: string): Record<string, PrLinkRecord> {
    return this.repo(root).prs ?? {};
  }

  setPrLink(root: string, wp: string, rec: PrLinkRecord) {
    (this.repo(root).prs ??= {})[wp] = rec;
    this.save();
  }

  getStack(root: string, wp: string): StackRecord | undefined {
    return this.repo(root).stacks?.[wp];
  }

  setStack(root: string, wp: string, rec: StackRecord | undefined) {
    const r = this.repo(root);
    if (rec) (r.stacks ??= {})[wp] = rec;
    else if (r.stacks) delete r.stacks[wp];
    this.save();
  }

  getRebase(root: string): RebaseRecord | undefined {
    return this.repo(root).rebase;
  }

  setRebase(root: string, rec: RebaseRecord | undefined) {
    this.repo(root).rebase = rec;
    this.save();
  }

  logFile(wp: string, ct: string, sessionId: string): string {
    return path.join(this.dir, 'logs', `${wp}_${ct}_${sessionId}.ndjson`);
  }

  /** CT의 세션 로그 파일. 여러 저장소가 함께 쓰는 폴더라 어느 저장소 것인지는 부르는 쪽에서 확인한다. */
  sessionLogs(wp: string, ct: string): { sessionId: string; file: string }[] {
    const dir = path.join(this.dir, 'logs');
    const prefix = `${wp}_${ct}_`;
    const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    return names
      .filter((n) => n.startsWith(prefix) && n.endsWith('.ndjson'))
      .map((n) => ({ sessionId: n.slice(prefix.length, -'.ndjson'.length), file: path.join(dir, n) }));
  }

  verifyLogFile(wp: string, scope: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return path.join(this.dir, 'logs', `${wp}_${scope}_verify_${stamp}.log`);
  }
}
