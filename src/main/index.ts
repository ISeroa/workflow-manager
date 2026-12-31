import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, powerMonitor, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { Activity, CommitRequest, DesignEdit, FixAction, IpcResult, LocalSettings, PathKind, PieModel, PrRequest, RebaseMode, ThemeChoice, ReviseRequest, RunEventMessage, RunOptions, VerifyEventMessage, ViewerKind, ViewState } from '../shared/types.js';
import { findTools, runDoctor } from '../core/doctor.js';
import { refreshPath, runFix } from '../core/installer.js';
import { UserError, WorkflowService } from '../core/service.js';
import { LocalStore } from '../core/store.js';
import { runSmoke } from './smoke.js';
import { runDoctorSmoke } from './smoke-doctor.js';
import { runSettingsSmoke } from './smoke-settings.js';
import { runRebaseSmoke } from './smoke-rebase.js';
import { runViewSmoke } from './smoke-view.js';
import { runStackSmoke } from './smoke-stack.js';
import { runCompleteSmoke } from './smoke-complete.js';
import { runRecoverySmoke } from './smoke-recovery.js';
import { runPrTitleSmoke } from './smoke-prtitle.js';
import { runGuideSmoke } from './smoke-guide.js';
import { runFollowupSmoke } from './smoke-followup.js';
import { runDesignSmoke } from './smoke-design.js';
import { runResumeSmoke } from './smoke-resume.js';
import { runReviewSmoke } from './smoke-review.js';
import { runPieSmoke } from './smoke-pie.js';

// 스모크 테스트로 켜졌으면 테스트 모드: 실제(유료) Claude·로그인을 쓰지 않는다 (WF_CLAUDE_EXE에 fake가 없으면 실패).
if (process.argv.some((a) => a.startsWith('--smoke'))) {
  process.env.WF_TEST = '1';
  // 테스트 창이 다른 창에 가려져도 화면 갱신(부드러운 스크롤·타이머)이 멈추지 않게 한다. 일반 실행에는 적용하지 않는다.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

let win: BrowserWindow | undefined;
let service: WorkflowService;

async function wrap<T>(fn: () => Promise<T> | T): Promise<IpcResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    const err = e as Error;
    if (!(err instanceof UserError)) console.error(err);
    return { ok: false, error: err.message };
  }
}

/** 별도 창(읽기 전용)에서도 부를 수 있는 조회 전용 호출. 나머지 변경 조작은 본창에서만 받는다. */
const VIEWER_ALLOWED = new Set(['wf:snapshot', 'wf:changes', 'wf:runLog', 'wf:settings']);

const asRunOptions = (o: unknown): RunOptions => ({ autoResume: (o as RunOptions | undefined)?.autoResume === true, codexReview: (o as RunOptions | undefined)?.codexReview === true });

const asMode = (m: unknown): RebaseMode => (m === 'parent' || m === 'target' ? m : 'base');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function handle(channel: string, fn: (e: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!VIEWER_ALLOWED.has(channel) && e.sender !== win?.webContents) {
      return { ok: false, error: '별도 창에서는 볼 수만 있어요. 실행·수정·Commit 같은 조작은 본창에서 하세요.' } satisfies IpcResult<never>;
    }
    return fn(e, ...args);
  });
}

/** 모든 창(본창·별도 창)에 같은 상태를 보낸다. 닫힌 창은 건너뛴다. */
function broadcast(channel: string, payload: unknown) {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, payload);
}

// 읽기 전용 별도 창. 같은 대상은 하나만 열고, 본창이 닫히면 함께 닫는다.
const viewers = new Map<string, BrowserWindow>();

function openViewer(kind: ViewerKind, wp: string, ct: string) {
  const root = service.repoRoot;
  if (!root) throw new UserError('먼저 저장소를 선택하세요.');
  if (kind !== 'log' && kind !== 'diff') throw new UserError('지원하지 않는 창이에요.');
  const id = `${kind}|${root}|${wp}|${ct}`;
  const existing = viewers.get(id);
  if (existing && !existing.isDestroyed()) {
    existing.focus();
    return;
  }
  const v = new BrowserWindow({
    width: 900,
    height: 700,
    minWidth: 480,
    minHeight: 320,
    title: `${kind === 'log' ? '실행 로그' : 'Diff'} · ${path.basename(root)} · ${wp}/${ct} (읽기 전용)`,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f7f7f5',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, '../preload/index.js'), contextIsolation: true, sandbox: true },
  });
  // 창 제목은 페이지 <title>이 아니라 위 식별 정보를 유지한다.
  v.on('page-title-updated', (e) => e.preventDefault());
  v.loadFile(path.join(__dirname, '../../../renderer/index.html'), { query: { viewer: kind, root, wp, ct } });
  viewers.set(id, v);
  v.on('closed', () => viewers.delete(id));
}

function registerIpc() {
  handle('wf:openRepo', (_e, p?: string) =>
    wrap(async () => {
      let dir = p;
      if (!dir) {
        const r = await dialog.showOpenDialog(win!, { title: 'Git 저장소 선택', properties: ['openDirectory'] });
        if (r.canceled || !r.filePaths[0]) return null;
        dir = r.filePaths[0];
      }
      return service.openRepo(dir);
    }),
  );
  handle('wf:snapshot', () =>
    wrap(async () => {
      if (!service.repoRoot) {
        const last = service.store.lastRepo;
        if (!last) return null;
        try {
          return await service.openRepo(last);
        } catch (e) {
          // 지워졌거나 옮겨진 프로젝트: 선택만 해제하고 이유를 알린다.
          service.store.lastRepo = undefined;
          service.store.addNotice(`마지막 프로젝트(${last})를 열 수 없어 선택을 해제했어요: ${(e as Error).message}`);
          return null;
        }
      }
      return service.snapshot();
    }),
  );
  handle('wf:startPackage', (_e, wp: string) => wrap(() => service.startPackage(wp)));
  handle('wf:branches', () => wrap(() => service.branchView()));
  handle('wf:switchBranch', (_e, name: string) => wrap(() => service.switchBranch(String(name))));
  handle('wf:commitPlan', (_e, wp: string) => wrap(() => service.commitPlan(wp)));
  handle('wf:start', (_e, wp: string, ct: string, opts?: RunOptions) => wrap(async () => (await service.start(wp, ct, asRunOptions(opts)), null)));
  handle('wf:restart', (_e, wp: string, ct: string, expected: string, opts?: RunOptions) =>
    wrap(async () => (await service.restart(wp, ct, String(expected), asRunOptions(opts)), null)),
  );
  handle('wf:cancelResume', (_e, wp: string, ct: string, id: string) => wrap(() => (service.cancelResume(String(wp), String(ct), String(id)), null)));
  handle('wf:revise', (_e, wp: string, ct: string, req: ReviseRequest) => wrap(async () => (await service.revise(wp, ct, req), null)));
  handle('wf:cancel', () => wrap(() => (service.cancel(), null)));
  handle('wf:changes', (_e, wp: string, ct: string) => wrap(() => service.changes(wp, ct)));
  handle('wf:verify', (_e, wp: string, scope: string) => wrap(async () => (await service.verify(wp, scope), null)));
  handle('wf:cancelVerify', () => wrap(() => (service.cancelVerify(), null)));
  handle('wf:retryCodexReview', (_e, wp: string, ct: string) => wrap(async () => (await service.retryCodexReview(String(wp), String(ct)), null)));
  handle('wf:cancelCodexReview', () => wrap(() => (service.cancelCodexReview(), null)));
  handle('wf:commit', (_e, wp: string, ct: string, req: CommitRequest) => wrap(() => service.commit(wp, ct, req)));
  handle('wf:fetch', () => wrap(async () => (await service.fetch(), null)));
  handle('wf:push', (_e, wp: string) => wrap(() => service.push(wp)));
  handle('wf:pushPlan', (_e, wp: string) => wrap(() => service.pushPlan(wp)));
  handle('wf:pushRewrite', (_e, wp: string, expected: string, confirmPersonal: boolean) => wrap(() => service.pushRewrite(wp, expected, confirmPersonal === true)));
  handle('wf:rebasePlan', (_e, wp: string, mode?: RebaseMode) => wrap(() => service.rebasePlan(wp, asMode(mode))));
  handle('wf:rebaseStart', (_e, wp: string, expected: { headHash: string; baseHash: string; upstream?: string }, mode?: RebaseMode) =>
    wrap(() => service.rebaseStart(wp, expected, asMode(mode))),
  );
  handle('wf:stackStartPlan', (_e, wp: string, parent?: string) => wrap(() => service.stackStartPlan(wp, parent ? String(parent) : undefined)));
  handle('wf:startStacked', (_e, wp: string, parent: string, anchor: string) => wrap(() => service.startStacked(wp, String(parent), String(anchor))));
  handle('wf:rebaseContinue', () => wrap(() => service.rebaseContinue()));
  handle('wf:rebaseAbort', () => wrap(() => service.rebaseAbort()));
  handle('wf:prView', (_e, wp: string) => wrap(() => service.prView(wp)));
  handle('wf:checkPrs', () => wrap(() => service.checkPrs()));
  handle('wf:checkGuide', (_e, wp: string, step: string, index: number, checked: boolean) =>
    wrap(() => service.checkGuide(String(wp), String(step), Number(index), checked === true)),
  );
  handle('wf:modelUsage', (_e, model: PieModel) => wrap(() => service.modelUsage(model === 'codex' ? 'codex' : 'claude')));
  handle('wf:pieCheck', (_e, wp: string, step: string, index: number) => wrap(() => service.pieCheck(String(wp), String(step), Number(index))));
  handle('wf:pieStart', (_e, wp: string, step: string, index: number, model: PieModel) =>
    wrap(async () => (await service.pieStart(String(wp), String(step), Number(index), model), null)),
  );
  handle('wf:pieCancel', () => wrap(async () => (await service.pieCancel(), null)));
  handle('wf:pieCapture', (_e, wp: string, step: string, index: number, evidence: string) => wrap(() => service.pieCapture(String(wp), String(step), Number(index), String(evidence))));
  handle('wf:copyText', (_e, text: string) => wrap(() => (clipboard.writeText(String(text)), null)));
  handle('wf:createPr', (_e, wp: string, req: PrRequest) => wrap(() => service.createPr(wp, req)));
  handle('wf:codexStatus', () => wrap(() => service.design.codex.status(service.repoRoot)));
  const repo = () => {
    if (!service.repoRoot) throw new UserError('먼저 저장소를 선택하세요.');
    return service.repoRoot;
  };
  handle('wf:designList', () => wrap(() => service.design.list(repo())));
  handle('wf:designCreate', () => wrap(() => service.designCreate()));
  handle('wf:designOpen', (_e, id: string) => wrap(() => service.design.view(repo(), String(id))));
  handle('wf:designDelete', (_e, id: string) => wrap(() => (service.design.remove(repo(), String(id)), null)));
  handle('wf:designSend', (_e, id: string, text: string) => wrap(() => service.designSend(String(id), String(text))));
  handle('wf:designCancel', (_e, id: string) => wrap(() => (service.design.cancel(String(id)), null)));
  handle('wf:designEdit', (_e, id: string, edit: DesignEdit) => {
    const s = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const file = edit?.file ? { name: String(edit.file.name), text: String(edit.file.text) } : undefined;
    return wrap(() => service.design.edit(repo(), String(id), { rev: Number(edit?.rev), file, wp: s(edit?.wp), branch: s(edit?.branch), base: s(edit?.base) }));
  });
  handle('wf:designCheck', (_e, id: string) => wrap(() => service.designCheck(String(id))));
  handle('wf:designRegister', (_e, id: string, x: { rev: number; baseHash: string }) =>
    wrap(() => service.designRegister(String(id), { rev: Number(x?.rev), baseHash: String(x?.baseHash) })),
  );
  handle('wf:doctor', () => wrap(() => runDoctor(service.repoRoot)));
  handle('wf:fix', (_e, action: FixAction) =>
    wrap(async () => {
      const r = await runFix(action, findTools());
      service.resetTools();
      return r;
    }),
  );
  // 한 번만 보여 줄 알림은 본창만 가져간다 (별도 창이 알림을 가로채지 않게).
  handle('wf:runLog', (_e, wp: string, ct: string) => wrap(() => service.runLog(String(wp), String(ct))));
  handle('wf:conversation', (_e, wp: string, ct: string) => wrap(() => service.conversation(String(wp), String(ct))));
  handle('wf:openViewer', (_e, kind: ViewerKind, wp: string, ct: string) => wrap(() => (openViewer(kind, String(wp), String(ct)), null)));
  handle('wf:settings', (e) => wrap(() => currentSettings(e.sender === win?.webContents)));
  handle('wf:setTheme', (_e, theme: ThemeChoice) =>
    wrap(() => {
      service.store.theme = theme;
      applyTheme();
      broadcast('wf:settings-changed', currentSettings(false));
      return currentSettings();
    }),
  );
  handle('wf:setFonts', (_e, fonts: { ui?: number; code?: number }) =>
    wrap(() => {
      service.store.setFonts(fonts ?? {});
      broadcast('wf:settings-changed', currentSettings(false));
      return currentSettings(false);
    }),
  );
  handle('wf:saveSelection', (_e, sel: { wp?: string; ct?: string } | null) =>
    wrap(() => {
      if (service.repoRoot) service.store.setSelection(service.repoRoot, sel ?? undefined);
      return null;
    }),
  );
  handle('wf:saveView', (_e, view: ViewState) =>
    wrap(() => {
      if (service.repoRoot) service.store.setView(service.repoRoot, view ?? {});
      return null;
    }),
  );
  handle('wf:pickPath', (_e, kind: PathKind) =>
    wrap(async () => {
      if (kind === 'ue' && !service.repoRoot) throw new UserError('먼저 저장소를 선택하세요. 엔진 경로는 저장소마다 지정해요.');
      const r =
        kind === 'ue'
          ? await dialog.showOpenDialog(win!, { title: 'Unreal Engine 폴더 선택 (Engine 폴더의 상위)', properties: ['openDirectory'] })
          : await dialog.showOpenDialog(win!, {
              title: kind === 'claude' ? 'claude.exe 선택' : 'gh.exe 선택',
              properties: ['openFile'],
              filters: [{ name: '실행 파일', extensions: ['exe'] }],
            });
      if (r.canceled || !r.filePaths[0]) return currentSettings();
      const p = r.filePaths[0];
      if (kind === 'ue') {
        if (!fs.existsSync(path.join(p, 'Engine', 'Build', 'BatchFiles', 'Build.bat'))) {
          throw new UserError(`엔진 폴더가 아니에요 (Engine\Build\BatchFiles\Build.bat 없음): ${p}`);
        }
        service.store.setUeRoot(service.repoRoot!, p);
      } else {
        service.store.setToolPath(kind, p);
        service.resetTools();
      }
      return currentSettings();
    }),
  );
  handle('wf:clearPath', (_e, kind: PathKind) =>
    wrap(() => {
      if (kind === 'ue') {
        if (service.repoRoot) service.store.setUeRoot(service.repoRoot, undefined);
      } else {
        service.store.setToolPath(kind, undefined);
        service.resetTools();
      }
      return currentSettings();
    }),
  );
  handle('wf:openExternal', (_e, url: string) =>
    wrap(async () => {
      if (!/^https:\/\//i.test(url)) throw new UserError('https 링크만 열 수 있어요.');
      await shell.openExternal(url);
      return null;
    }),
  );
}

/** takeNotices: 한 번만 보여줄 알림을 꺼내 함께 돌려준다 (글자 크기 변경처럼 알림과 무관한 호출은 false). */
function currentSettings(takeNotices = true): LocalSettings {
  const root = service.repoRoot;
  return {
    theme: service.store.theme,
    uiFontSize: service.store.fonts.ui,
    codeFontSize: service.store.fonts.code,
    ...service.store.toolPaths,
    ueRoot: root ? service.store.getUeRoot(root) : undefined,
    selection: root ? service.store.getSelection(root) : undefined,
    view: root ? service.store.getView(root) : undefined,
    notices: takeNotices ? service.store.takeNotices() : [],
  };
}

/** 테마 선택을 창 전체(렌더러의 prefers-color-scheme 포함)에 적용한다. system이면 OS 변경을 따라간다. */
function applyTheme() {
  nativeTheme.themeSource = service.store.theme;
  for (const w of BrowserWindow.getAllWindows()) w.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f7f7f5');
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    title: 'Workflow Manager',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f7f7f5',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '../../../renderer/index.html'));
  win.on('close', (e) => {
    if (!confirmCloseWithWork(win!)) e.preventDefault();
  });
  win.on('closed', () => {
    win = undefined;
    // 별도 창은 본창 없이 남지 않는다 (조작은 본창에서만 하므로).
    for (const v of viewers.values()) if (!v.isDestroyed()) v.close();
  });
}

/**
 * 본창 종료 정책: 실행 중인 작업을 조용히 잃지 않는다.
 * - Claude·검증·Codex 검토·설계 응답·PIE 위임: 확인을 받고, 종료를 고르면 중단한 뒤 닫는다 (기록·로그는 남는다).
 * - Commit·Push 등 Git 작업: 도중에 끊으면 저장소가 어중간해질 수 있어 끝날 때까지 닫지 않는다.
 */
function confirmCloseWithWork(w: BrowserWindow): boolean {
  const acts = service.activities;
  const designs = service.design.runningTitles;
  if (!acts.length && !designs.length) return true;
  const lines = [
    ...acts.map((a) => `· ${a.label}${a.wp ? ` (${a.wp}${a.target ? ` / ${a.target}` : ''})` : ''}`),
    ...designs.map((t) => `· Codex 설계 응답 받는 중 (${t})`),
  ].join('\n');
  const git = acts.filter((a) => !a.cancellable);
  if (git.length) {
    dialog.showMessageBoxSync(w, {
      type: 'warning',
      title: 'Workflow Manager',
      message: 'Git 작업이 끝난 뒤에 닫을 수 있어요.',
      detail: `${lines}\n\n도중에 끊으면 저장소가 어중간한 상태로 남을 수 있어요.`,
      buttons: ['확인'],
    });
    return false;
  }
  const r = dialog.showMessageBoxSync(w, {
    type: 'warning',
    title: 'Workflow Manager',
    message: '실행 중인 작업이 있어요. 앱을 닫으면 작업을 중단해요.',
    detail: `${lines}\n\n${acts.length ? '중단해도 Claude 세션 기록과 로그는 남고, 다음에 변경을 검토하거나 추가 작업을 지시할 수 있어요.' : ''}${designs.length ? `${acts.length ? '\n' : ''}받는 중인 설계 응답은 사라지고, 지금까지의 대화와 초안은 남아요.` : ''}`,
    buttons: ['계속 실행 (닫지 않음)', '중단하고 닫기'],
    defaultId: 0,
    cancelId: 0,
  });
  if (r !== 1) return false;
  try {
    if (acts.some((a) => a.kind === 'claude')) service.cancel();
    if (acts.some((a) => a.kind === 'verify')) service.cancelVerify();
    if (acts.some((a) => a.kind === 'review')) service.cancelCodexReview();
  } catch {
    /* 이미 끝났으면 무시 */
  }
  return true;
}

app.whenReady().then(async () => {
  // 탐색기나 오래된 터미널에서 실행해도 최근 설치한 프로그램을 찾도록 PATH를 레지스트리 기준으로 갱신한다.
  await refreshPath().catch(() => {});
  const storeDir = process.env.WF_STORE_DIR ?? app.getPath('userData');
  service = new WorkflowService(new LocalStore(storeDir));
  // 스모크 테스트에서 테마별 화면을 확인할 때만 쓴다.
  const smokeTheme = process.env.WF_SMOKE_THEME as ThemeChoice | undefined;
  if (smokeTheme) service.store.theme = smokeTheme;
  applyTheme();
  nativeTheme.on('updated', () => {
    for (const w of BrowserWindow.getAllWindows()) w.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f7f7f5');
  });
  service.on('run-event', (msg: RunEventMessage) => broadcast('wf:run-event', msg));
  service.on('verify-event', (msg: VerifyEventMessage) => broadcast('wf:verify-event', msg));
  service.on('activity', (list: Activity[]) => broadcast('wf:activity', list));
  service.design.on('change', (id: string) => broadcast('wf:design-changed', id));
  service.on('resume-changed', () => broadcast('wf:resume-changed', null));
  service.on('pie-changed', () => broadcast('wf:pie-changed', null));
  // 절전 중에는 타이머가 멈추므로 깨어나면 예약을 바로 다시 확인한다.
  powerMonitor.on('resume', () => void service.checkResume());
  app.on('will-quit', (e) => {
    // 앱이 시작한 PIE를 에디터에 남기지 않도록 정리를 마친 뒤 끝낸다.
    if (service.activities.some((a) => a.kind === 'pie')) {
      e.preventDefault();
      void service.prepareQuit().then(() => app.quit());
      return;
    }
    service.dispose();
  });
  registerIpc();
  createWindow();
  if (process.argv.includes('--smoke')) runSmoke(win!, service);
  if (process.argv.includes('--smoke-doctor')) runDoctorSmoke(win!);
  if (process.argv.includes('--smoke-settings')) runSettingsSmoke(win!);
  if (process.argv.includes('--smoke-rebase')) runRebaseSmoke(win!, service);
  if (process.argv.includes('--smoke-view')) runViewSmoke(win!, service);
  if (process.argv.includes('--smoke-stack')) runStackSmoke(win!, service);
  if (process.argv.includes('--smoke-complete')) runCompleteSmoke(win!, service);
  if (process.argv.includes('--smoke-recovery')) runRecoverySmoke(win!, service);
  if (process.argv.includes('--smoke-prtitle')) runPrTitleSmoke(win!, service);
  if (process.argv.includes('--smoke-guide')) runGuideSmoke(win!, service);
  if (process.argv.includes('--smoke-followup')) runFollowupSmoke(win!, service);
  if (process.argv.includes('--smoke-resume')) runResumeSmoke(win!, service);
  if (process.argv.includes('--smoke-review')) runReviewSmoke(win!, service);
  if (process.argv.includes('--smoke-pie')) runPieSmoke(win!, service);
  if (process.argv.includes('--smoke-design')) runDesignSmoke(win!, service);
});

app.on('window-all-closed', () => app.quit());
