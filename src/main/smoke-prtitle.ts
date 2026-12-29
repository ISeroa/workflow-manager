// PR 제목 규칙 UI 스모크: scripts/smoke-prtitle.mjs가 준비한 저장소(pr_title: conventional, pr_type/pr_scope 지정)로 앱을 켠다.
// 실제 GitHub·유료 Claude 없음. 캡처는 시각 검증용으로 따로 기록한다 (실패하면 미검증).
import { app, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runPrTitleSmoke(win: BrowserWindow, service: WorkflowService) {
  const out = process.env.WF_SMOKE_OUT!;
  const repo = process.env.WF_SMOKE_REPO!;
  const ghState = process.env.FAKE_GH_STATE!;
  const steps: { step: string; ok: boolean; note?: string }[] = [];
  const visual: { step: string; name: string; ok: boolean; note?: string }[] = [];
  const WP = 'WP-T3ST';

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
  const record = (name: string, ok: boolean, note?: string) => {
    steps.push({ step: name, ok, note });
    console.log(`[prtitle] ${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
  };
  const shot = async (name: string) => {
    let last = '';
    for (let i = 0; i < 4; i++) {
      win.webContents.invalidate();
      await sleep(500 * (i + 1));
      try {
        fs.writeFileSync(path.join(out, `${name}.png`), (await win.webContents.capturePage()).toPNG());
        visual.push({ step: 'prtitle', name, ok: true });
        return;
      } catch (e) {
        last = (e as Error).message || String(e);
      }
    }
    visual.push({ step: 'prtitle', name, ok: false, note: last });
    console.log(`[prtitle] 캡처 미검증 ${name} — ${last} (원인 미확정)`);
  };
  const q = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`);
  const typeTitle = (v: string) =>
    js(`(() => { const el = ${q('pr-title')}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);

  // 앱 시작 때의 PR 확인이 PR 화면을 보는 도중에 끝나게 하려고, 확인 결과를 releaseCheck()까지 붙잡아 둔다.
  let releaseCheck = () => {};
  const held = new Promise<void>((r) => (releaseCheck = r));
  const checkPrs = service.checkPrs.bind(service);
  service.checkPrs = async (...a) => {
    const r = await checkPrs(...a);
    await held;
    return r;
  };
  let prViews = 0;
  const prView = service.prView.bind(service);
  service.prView = (...a) => prView(...a).finally(() => prViews++);

  try {
    await service.openRepo(repo);
    await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()));
    await js('location.reload()');
    await waitFor('트리', q(`pr-${WP}`));
    await js(`${q(`pr-${WP}`)}.click()`);
    await waitFor('제목 초안', `${q('pr-title')}?.value === 'feat(math): 수학 유틸 정리'`);
    record('대상 저장소 규칙으로 WP 요약 제목 초안', true, await js<string>(`${q('pr-title')}.value`));
    record('제목 아래 규칙 표시 + 규칙에 맞음', (await text('pr-title-rule')).includes('Conventional Commits') && (await text('pr-title-ok')).includes('규칙에 맞아요'), await text('pr-title-rule'));
    await js(`${q('manual-README 미리보기에서 예시가 보기 좋게 표시된다')}.click()`);
    await waitFor('PR 생성 버튼 활성', `${q('pr-create')} && !${q('pr-create')}.disabled`);
    // PR 확인이 끝나 PR 정보를 다시 읽는 동안에도 버튼이 꺼지지 않는다.
    await js(`(() => { window.__off = 0; new MutationObserver(() => { if (${q('pr-create')}?.disabled !== false) window.__off++; }).observe(document.body, { subtree: true, childList: true, attributes: true }); })()`);
    const before = prViews;
    releaseCheck();
    await waitFor('PR 확인 끝', `!${q('pr-checking')}`);
    for (const t0 = Date.now(); prViews === before && Date.now() - t0 < 30_000; ) await sleep(50);
    await sleep(300);
    const off = await js<number>('window.__off');
    record('PR 확인으로 갱신하는 동안에도 PR 생성 버튼 유지', off === 0 && prViews > before, `비활성 ${off}회, 다시 조회 ${prViews - before}회`);
    await typeTitle('Update math utils');
    await waitFor('형식 오류 표시', q('pr-title-error'));
    const err = await text('pr-title-error');
    const next = await js<string>(`document.querySelector('.nextbar')?.textContent ?? ''`);
    record('규칙에 안 맞으면 이유 표시 + 생성 버튼 비활성 + 수정 요청', /Conventional Commits/.test(err) && (await js<boolean>(`${q('pr-create')}.disabled`)) && next.includes('제목'), err);
    record('오류 문구는 입력란과 연결(aria-describedby·role=alert)', (await js<string>(`${q('pr-title')}.getAttribute('aria-describedby')`)) === 'pr-title-rule' && (await js<string>(`${q('pr-title-error')}.getAttribute('role')`)) === 'alert');
    await shot('title-invalid');
    await typeTitle('feat(ui): 수학 유틸 정리');
    await waitFor('scope 오류', `${q('pr-title-error')}?.textContent.includes("scope 'ui'")`);
    record('허용되지 않는 scope도 이유 표시', true, await text('pr-title-error'));
    await typeTitle('feat(math): 뺄셈·문자열 유틸과 사용법 추가');
    await waitFor('규칙에 맞음', `${q('pr-title-ok')} && !${q('pr-title-error')} && !${q('pr-create')}.disabled`);
    await shot('title-valid');
    await js(`${q('pr-create')}.click()`);
    await waitFor('PR 링크', q('pr-link'));
    const created = JSON.parse(fs.readFileSync(ghState, 'utf8')).prs[0];
    record('사용자가 고친 최종 제목으로 PR 생성 (fake gh)', created?.title === 'feat(math): 뺄셈·문자열 유틸과 사용법 추가', created?.title);
  } catch (e) {
    record('예외', false, (e as Error).message);
    await shot('error');
  }

  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(steps, null, 2), 'utf8');
  fs.writeFileSync(path.join(out, 'visual.json'), JSON.stringify(visual, null, 2), 'utf8');
  app.exit(steps.some((s) => !s.ok) ? 1 : 0);
}
