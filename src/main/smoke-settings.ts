// 설정 저장·복원 스모크: scripts/smoke-settings.mjs가 앱을 여러 번 다시 켜며 WF_SMOKE_STEP별로 호출한다.
import { app, nativeTheme, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

export async function runSettingsSmoke(win: BrowserWindow) {
  const step = process.env.WF_SMOKE_STEP ?? '';
  const out = process.env.WF_SMOKE_OUT!;
  const repoA = process.env.WF_REPO_A!;
  const repoB = process.env.WF_REPO_B!;
  const steps: { step: string; ok: boolean; note?: string }[] = [];

  const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (desc: string, cond: string, timeoutMs = 30_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await js<boolean>(`!!(${cond})`).catch(() => false)) return;
      await sleep(250);
    }
    throw new Error(`시간 초과: ${desc}`);
  };
  const shot = async (name: string) => {
    for (let i = 0; i < 4; i++) {
      win.webContents.invalidate();
      await sleep(500 * (i + 1));
      try {
        fs.writeFileSync(path.join(out, `${step}-${name}.png`), (await win.webContents.capturePage()).toPNG());
        return;
      } catch {
        /* 다시 시도 */
      }
    }
  };
  const q = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  const selected = () => js<string>(`document.querySelector('.ct-row.sel')?.textContent ?? ''`);
  const record = (name: string, ok: boolean, note?: string) => {
    steps.push({ step: `${step} ${name}`, ok, note });
    console.log(`[settings] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  const switchRepo = async (p: string) => {
    await js(`window.wf.openRepo(${JSON.stringify(p)})`);
    await js('location.reload()');
    await waitFor('저장소 화면', `document.querySelector('.ct-row.sel')`);
    await sleep(500);
  };
  const isDark = () => js<boolean>(`matchMedia('(prefers-color-scheme: dark)').matches`);

  try {
    await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()));
    if (step === '1') {
      await waitFor('저장소 선택 화면', q('open-repo'));
      await switchRepo(repoA);
      await js(`${q('ct-CT-002')}.click()`);
      await js(`${q('theme-dark')}.click()`);
      await waitFor('다크 적용', `matchMedia('(prefers-color-scheme: dark)').matches`);
      record('다크 선택 즉시 적용', await isDark());
      await sleep(500);
      await switchRepo(repoB);
      await js(`${q('pr-WP-T3ST')}.click()`);
      await sleep(800);
      record('B에서 PR 준비 선택', (await selected()).includes('PR 준비'));
    } else if (step === '2') {
      await waitFor('B 복원', `document.querySelector('.ct-row.sel')`);
      await sleep(500);
      await shot('restored-b');
      record('재실행 후 마지막 프로젝트(B) 자동 열기', (await js<string>(`document.querySelector('.repo')?.title ?? ''`)).toLowerCase() === repoB.toLowerCase());
      record('재실행 후 B의 선택(PR 준비) 복원', (await selected()).includes('PR 준비'), await selected());
      record('재실행 후 다크 유지', await isDark() && nativeTheme.themeSource === 'dark');
      record('작업 자동 재개 없음', !(await js<boolean>(`document.body.dataset.phase === 'running' || document.body.dataset.verifying === '1'`)));
      await switchRepo(repoA);
      record('A로 바꾸면 A의 선택(CT-002) 복원 (프로젝트별 분리)', (await selected()).includes('CT-002'), await selected());
      await js(`${q('theme-light')}.click()`);
      await sleep(500);
      record('라이트 전환', !(await isDark()));
      await shot('light-a');
      await js(`${q('theme-system')}.click()`);
      await sleep(500);
      record('시스템 전환 (OS 설정 따름)', nativeTheme.themeSource === 'system' && (await isDark()) === nativeTheme.shouldUseDarkColors);
    } else if (step === '3') {
      await waitFor('A 화면', `document.querySelector('.ct-row.sel')`);
      await waitFor('해제 알림', q('restore-notices'));
      const n = await js<string>(`${q('restore-notices')}.textContent`);
      await shot('deleted-ct');
      record('삭제된 CT 선택 해제 + 이유 표시', /CT-002/.test(n) && /해제/.test(n), n.slice(0, 120));
      record('대신 기본 선택(CT-001)', (await selected()).includes('CT-001'), await selected());
    } else if (step === '4') {
      await waitFor('저장소 선택 화면', q('open-repo'));
      await waitFor('해제 알림', q('restore-notices'));
      const n = await js<string>(`${q('restore-notices')}.textContent`);
      await shot('deleted-repo');
      record('삭제된 프로젝트 경로 선택 해제 + 이유 표시', /마지막 프로젝트/.test(n) && /해제/.test(n), n.slice(0, 120));
    } else if (step === '5') {
      await waitFor('저장소 선택 화면', q('open-repo'));
      await waitFor('손상 알림', q('restore-notices'));
      const n = await js<string>(`${q('restore-notices')}.textContent`);
      await shot('broken-store');
      record('손상된 설정 파일이어도 실행 + 알림', /읽지 못해/.test(n), n.slice(0, 160));
    }
  } catch (e) {
    record('예외', false, (e as Error).message);
    await shot('error');
  }

  const resultFile = path.join(out, 'result.json');
  const prev = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : [];
  fs.writeFileSync(resultFile, JSON.stringify([...prev, ...steps], null, 2), 'utf8');
  app.exit(steps.some((s) => !s.ok) ? 1 : 0);
}
