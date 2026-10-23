// "확인 필요" 복구 안내 UI 스모크: scripts/smoke-recovery.mjs가 준비한 저장소(Rebase 후 CT-001 완료 기록 유실)로 앱을 켠다.
// 문구·줄바꿈·잘림·버튼은 화면 요소로 검사하고, 캡처는 시각 검증용으로 따로 기록한다 (캡처 실패는 미검증).
import { app, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runRecoverySmoke(win: BrowserWindow, service: WorkflowService) {
  const out = process.env.WF_SMOKE_OUT!;
  const repo = process.env.WF_SMOKE_REPO!;
  const origHead = process.env.WF_ORIG_HEAD!;
  const steps: { step: string; ok: boolean; note?: string }[] = [];
  const visual: { step: string; name: string; ok: boolean; note?: string }[] = [];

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
    console.log(`[recovery] ${ok ? 'PASS' : 'FAIL'} ${name}${note ? ` — ${note}` : ''}`);
  };
  /** 시각 검증용 캡처. 제한적으로 재시도하고 끝내 실패하면 미검증으로만 기록한다 (원인은 확정하지 않음). */
  const shot = async (name: string) => {
    let last = '';
    for (let i = 0; i < 4; i++) {
      win.webContents.invalidate();
      await sleep(500 * (i + 1));
      try {
        fs.writeFileSync(path.join(out, `${name}.png`), (await win.webContents.capturePage()).toPNG());
        visual.push({ step: 'recovery', name, ok: true });
        return;
      } catch (e) {
        last = (e as Error).message || String(e);
      }
    }
    visual.push({ step: 'recovery', name, ok: false, note: last });
    console.log(`[recovery] 캡처 미검증 ${name} — ${last} (원인 미확정)`);
  };
  const q = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`);
  /** 안내 영역 안의 글·명령이 영역 밖으로 잘리거나 가로 스크롤이 생기는지, 명령이 각자 한 블록인지 */
  const layout = () =>
    js<{ bad: string[]; blocks: number }>(`(() => {
      const bad = [];
      const sec = document.querySelector('[data-testid="lost"]');
      const sr = sec.getBoundingClientRect();
      const W = document.documentElement.clientWidth;
      if (document.documentElement.scrollWidth > W + 1) bad.push('페이지 가로 스크롤');
      if (sr.right > W + 1) bad.push('안내 영역이 창 밖으로 나감');
      const cmds = [...sec.querySelectorAll('.mono')].filter((e) => e.tagName === 'DIV');
      for (const el of cmds) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const rr = range.getBoundingClientRect();
        if (rr.right > sr.right + 1) bad.push('명령 잘림: ' + el.textContent.slice(0, 40));
        if (el.scrollWidth > el.clientWidth + 1) bad.push('명령 가로 넘침: ' + el.textContent.slice(0, 40));
        if (getComputedStyle(el).display !== 'block') bad.push('명령이 한 블록이 아님: ' + el.textContent.slice(0, 40));
      }
      for (const p of sec.querySelectorAll('p, li')) {
        if (p.scrollWidth > p.clientWidth + 1) bad.push('문장 넘침: ' + p.textContent.slice(0, 40));
      }
      for (const b of document.querySelectorAll('.topbar button, .nextbar button, .tree-head button')) {
        const r = b.getBoundingClientRect();
        if (r.right > W + 1 || r.width < 8) bad.push('버튼 잘림: ' + b.textContent);
      }
      return { bad, blocks: cmds.length };
    })()`);

  try {
    await service.openRepo(repo);
    await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()));
    await js('location.reload()');
    await waitFor('트리', q('wp-WP-T3ST'));
    await js(`[...document.querySelectorAll('.wp-row')].find((r) => r.getAttribute('aria-expanded') === 'false')?.click()`);
    await waitFor('CT-001', q('ct-CT-001'));
    record('확인 필요 CT는 파일 순서 그대로 목록에 표시', (await text('badge-CT-001')).includes('확인 필요'), await text('badge-CT-001'));
    record('배지 툴팁에 전체 문구', (await js<string>(`${q('badge-CT-001')}.title`)) === '확인 필요: Rebase 후 완료 기록을 찾지 못함');
    await js(`${q('ct-CT-001')}.click()`);
    await waitFor('복구 안내', q('lost'));
    const t = await text('lost');
    const must = [
      '확인 필요: Rebase 후 완료 기록을 찾지 못함',
      '코드가 비슷해도 자동으로 완료 처리하지 않아요',
      '앱은 이 작업을 대신 실행하거나 자동으로 완료 처리하지 않아요',
      '사람이 직접 확인한 뒤에만 쓰세요',
      '차단을 없애려는 용도로 쓰면 안 돼요',
      'Rebase 뒤에 만든 Commit은 현재 브랜치 이력에서 빠질 수 있어요',
      '먼저 현재 HEAD를 백업하고 이후 Commit을 확인하세요',
      '최신 작업까지 담고 있다고 가정하지 마세요',
    ];
    const missing = must.filter((m) => !t.includes(m));
    record('안내 문구: 사람 확인 전제·차단 해제 용도 금지·이력 누락·백업 선행·자동 없음', missing.length === 0, missing.join(' / ') || undefined);
    const cmds = await js<string[]>(`[...${q('lost')}.querySelectorAll('div.mono')].map((e) => e.textContent)`);
    const expect = [
      `git commit --allow-empty -m "CT-001: 뺄셈 함수와 문자열 유틸 추가 (완료 조건 확인)" --trailer "Workflow-Package: WP-T3ST" --trailer "Workflow-Task: CT-001"`,
      'git branch wf-manual-backup/feat/wp-t3st-math-utils HEAD',
      `git log --oneline ${origHead.slice(0, 12)}..HEAD`,
      `git reset --keep ${origHead}`,
    ];
    record('명령 4개가 순서대로, 백업·확인이 reset보다 먼저', JSON.stringify(cmds) === JSON.stringify(expect), cmds.join(' | '));
    record('안내 영역에 자동 복구·원클릭 버튼 없음', !(await js<boolean>(`!!${q('lost')}.querySelector('button, a[href]')`)));
    const next = await js<string>(`document.querySelector('.nextbar')?.textContent ?? ''`);
    record('다음 동작: 실행 버튼 없음 + 차단 안내', !(await js<boolean>(`!!${q('run')}`)) && next.includes('확인 필요'), next.slice(0, 100));
    let l = await layout();
    record('기본 크기: 문구·명령 잘림·가로 넘침 없음, 명령은 각자 한 블록', l.bad.length === 0 && l.blocks === 4, l.bad.join(' / ') || `${l.blocks}블록`);
    await shot('recovery-default');
    // 좁은 창 + 큰 글자 (설정은 저장하지 않고 화면에만 적용)
    win.setSize(820, 760);
    await js(`document.documentElement.style.setProperty('--ui-size', '20px'); document.documentElement.style.setProperty('--code-size', '18px')`);
    await sleep(800);
    l = await layout();
    record('좁은 창(820px) + 큰 글자: 잘림·가로 넘침 없음 (긴 명령은 줄바꿈)', l.bad.length === 0, l.bad.join(' / ') || undefined);
    await shot('recovery-narrow-large');
  } catch (e) {
    record('예외', false, (e as Error).message);
    await shot('error');
  }

  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(steps, null, 2), 'utf8');
  fs.writeFileSync(path.join(out, 'visual.json'), JSON.stringify(visual, null, 2), 'utf8');
  app.exit(steps.some((s) => !s.ok) ? 1 : 0);
}
