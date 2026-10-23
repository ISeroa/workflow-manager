// "Unreal Editor에서 할 일" UI 스모크: scripts/smoke-guide.mjs가 앱을 다시 켜며 WF_SMOKE_STEP별로 호출한다.
// Claude는 fake-claude, gh는 fake-gh (유료·실제 GitHub 없음). 캡처는 시각 검증으로 따로 기록한다 (실패하면 미검증).
import { app, clipboard, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runGuideSmoke(win: BrowserWindow, service: WorkflowService) {
  const step = process.env.WF_SMOKE_STEP ?? '';
  const out = process.env.WF_SMOKE_OUT!;
  const repo = process.env.WF_SMOKE_REPO!;
  const steps: { step: string; ok: boolean; note?: string }[] = [];
  const visual: { step: string; name: string; ok: boolean; note?: string }[] = [];
  const WP = 'WP-T3ST';
  const TARGET = '/Game/LB/Character/BP_MeleeMonster';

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
    steps.push({ step: `${step} ${name}`, ok, note });
    console.log(`[guide] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  const shot = async (name: string) => {
    let last = '';
    for (let i = 0; i < 4; i++) {
      win.webContents.invalidate();
      await sleep(500 * (i + 1));
      try {
        fs.writeFileSync(path.join(out, `${step}-${name}.png`), (await win.webContents.capturePage()).toPNG());
        visual.push({ step, name, ok: true });
        return;
      } catch (e) {
        last = (e as Error).message || String(e);
      }
    }
    visual.push({ step, name, ok: false, note: last });
    console.log(`[guide] 캡처 미검증 ${step} ${name} — ${last} (원인 미확정)`);
  };
  const q = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`);
  const card = (id: string) => `guide-${WP}-${id}`;
  const overflow = () =>
    js<string[]>(`[...document.querySelectorAll('.guide-card')].flatMap((c) => {
      const bad = [];
      const r = c.getBoundingClientRect();
      if (c.scrollWidth > c.clientWidth + 1) bad.push('카드 가로 넘침');
      for (const el of c.querySelectorAll('.mono, li, .guide-head')) if (el.getBoundingClientRect().right > r.right + 1) bad.push('잘림: ' + el.textContent.slice(0, 30));
      return bad;
    })`);

  // 화면 오류(렌더러 예외)를 결과에 남긴다
  win.webContents.on('console-message', (...a: unknown[]) => {
    const t = JSON.stringify(a);
    if (/error|Error/.test(t)) console.log(`[guide] console ${t.slice(0, 600)}`);
  });
  try {
    await service.openRepo(repo);
    await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()));
    await js('location.reload()');
    await waitFor('트리', q(`wp-${WP}`));

    if (step === '1') {
      // 선택과 무관한 표시: PR 준비를 고른 상태에서도 미확인 안내가 보인다
      await js(`${q(`pr-${WP}`)}?.click()`);
      await waitFor('미확인 안내 표시', q('guide-pending'));
      record('현재 선택과 무관하게 미확인 에디터 작업 표시', (await text('guide-pending')).includes('E01') && (await text(`guidecount-${WP}`)).includes('에디터 할 일 1'), await text('guide-pending'));
      await js(`${q('guide-show')}.click()`);
      await waitFor('E01 카드', `${q(card('E01'))}?.dataset.open === 'true'`);
      const c = await text(card('E01'));
      record(
        '[에디터에서 할 일 보기] → CT-001 화면의 E01 카드로 이동·펼침 (시점·제목·대상·절차·기대 결과·재시작 안내)',
        (await js<boolean>(`!!document.querySelector('.ct-row.sel')?.textContent.includes('CT-001')`)) &&
          c.includes('CT-001 커밋 완료 후') && c.includes('근접 몬스터 공격 에셋 연결') && c.includes(TARGET) && c.includes('공격 Ability와 Data Asset 연결') && c.includes('필요한 에셋 참조가 지정되어 있음') && c.includes('에디터 종료 → 일반 빌드 → 에디터 재실행'),
        c.slice(0, 120),
      );
      record('항목별 확인 체크박스 2개', (await js<number>(`${q(card('E01'))}.querySelectorAll('input[type=checkbox]').length`)) === 2);
      await clipboard.writeText('');
      await js(`${q('guide-copy-E01-0')}.click()`);
      await sleep(500);
      const clip = await clipboard.readText();
      record('대상 경로 복사', clip === TARGET, clip);
      await shot('e01-open');
      // CT-002: 실행 버튼 없음 + 차단 이유
      await js(`[...document.querySelectorAll('.ct-row')].find((r) => r.textContent.includes('CT-002'))?.click()`);
      await waitFor('CT-002 화면', `document.querySelector('.title-row h1')?.textContent.includes('CT-002')`);
      const next = await js<string>(`document.querySelector('.nextbar')?.textContent ?? ''`);
      record('E01 미확인이면 CT-002 실행 버튼 없음 + 차단 이유', !(await js<boolean>(`!!${q('run')}`)) && next.includes('에디터에서 할 일 E01'), next.slice(0, 100));
      // 접기: 접혀도 미확인 수와 차단 이유
      await js(`${q('guide-toggle-E01')}.click()`);
      await waitFor('접힘', `${q(card('E01'))}?.dataset.open === 'false'`);
      record('접혀도 미확인 항목 수와 진행 차단 이유 표시', (await text('guide-status-E01')).includes('미확인 2/2') && (await text('guide-block-E01')).includes('CT-002 실행과 PR 생성'), await text('guide-block-E01'));
      await js(`${q('guide-toggle-E01')}.click()`);
      // 다크 + 큰 글자에서도 잘림 없이 표시
      await js(`${q('theme-dark')}?.click()`);
      await js(`document.documentElement.style.setProperty('--ui-size', '20px'); document.documentElement.style.setProperty('--code-size', '18px')`);
      win.setSize(900, 800);
      await sleep(800);
      const bad = await overflow();
      record('다크 + 큰 글자 + 좁은 창에서 카드 잘림 없음', bad.length === 0, bad.join(' / ') || undefined);
      await shot('e01-dark-large');
      // 확인 체크 → 진행 가능
      await js(`${q('guide-check-E01-0')}.click()`);
      await waitFor('첫 항목 체크', `${q('guide-check-E01-0')}?.checked`);
      record('일부만 확인하면 여전히 막힘', !(await js<boolean>(`!!${q('run')}`)) && (await text('guide-status-E01')).includes('미확인 1/2'));
      await js(`${q('guide-check-E01-1')}.click()`);
      // 확인이 끝나면 E01은 더 이상 CT-002를 막지 않으므로 CT-002 화면에서는 카드가 빠진다
      await waitFor('실행 버튼', q('run'));
      record('모두 확인 → 미확인 표시 사라지고 CT-002 실행 버튼 표시', !(await js<boolean>(`!!${q('guide-pending')}`)) && (await js<boolean>(`!!${q('run')}`)));
      await shot('e01-done');
    } else if (step === '2') {
      await js(`[...document.querySelectorAll('.ct-row')].find((r) => r.textContent.includes('CT-001'))?.click()`);
      await waitFor('E01 카드', q(card('E01')));
      record('재실행 후 확인 기록 복원 (미확인 표시 없음)', (await text('guide-status-E01')).includes('확인 완료') && !(await js<boolean>(`!!${q('guide-pending')}`)));
    } else if (step === '3') {
      await waitFor('E02 미확인 표시', `${q('guide-pending')}?.textContent.includes('E02')`);
      await js(`${q('guide-show')}.click()`);
      await waitFor('PR 화면 E02 카드', `${q(card('E02'))}?.dataset.open === 'true'`);
      const MANUAL = q('manual-README 미리보기에서 예시가 보기 좋게 표시된다');
      await waitFor('사람 확인 항목', MANUAL);
      await js(`${MANUAL}.click()`);
      await waitFor('사람 확인 체크', `${MANUAL}.checked`);
      const next = await js<string>(`document.querySelector('.nextbar')?.textContent ?? ''`);
      record('PR 준비 화면에 E02 표시 + PR 생성 막힘', (await js<boolean>(`!${q('pr-create')} || ${q('pr-create')}.disabled`)) && next.includes('E02'), next.slice(0, 100));
      await js(`${q('guide-check-E02-0')}.click()`);
      await waitFor('E02 확인 완료', `${q('guide-status-E02')}?.textContent.includes('확인 완료')`);
      await waitFor('PR 화면 다시 그림', MANUAL);
      record('에디터 확인 체크가 verify.manual 체크를 지우지 않음', await js<boolean>(`${MANUAL}.checked`));
      await waitFor('PR 생성 가능', `${q('pr-create')} && !${q('pr-create')}.disabled`, 30_000);
      record('E02 확인 → PR 생성 버튼 활성 (자동 생성 없음)', JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE!, 'utf8')).prs.length === 0);
      await shot('e02-pr');
    }
  } catch (e) {
    record('예외', false, (e as Error).message);
    await shot('error');
  }

  const rf = path.join(out, 'result.json');
  const vf = path.join(out, 'visual.json');
  const prev = fs.existsSync(rf) ? JSON.parse(fs.readFileSync(rf, 'utf8')) : [];
  const prevV = fs.existsSync(vf) ? JSON.parse(fs.readFileSync(vf, 'utf8')) : [];
  fs.writeFileSync(rf, JSON.stringify([...prev, ...steps], null, 2), 'utf8');
  fs.writeFileSync(vf, JSON.stringify([...prevV, ...visual], null, 2), 'utf8');
  app.exit(steps.some((s) => !s.ok) ? 1 : 0);
}
