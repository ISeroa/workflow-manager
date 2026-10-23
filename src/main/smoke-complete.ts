// 완료 작업 정리 UI 스모크: scripts/smoke-complete.mjs가 앱을 다시 켜며 WF_SMOKE_STEP별로 호출한다.
// gh는 scripts/fake-gh.js, Claude는 scripts/fake-claude.js (실제 GitHub·유료 Claude 없음).
import { app, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runCompleteSmoke(win: BrowserWindow, service: WorkflowService) {
  const step = process.env.WF_SMOKE_STEP ?? '';
  const out = process.env.WF_SMOKE_OUT!;
  const repo = process.env.WF_SMOKE_REPO!;
  const ghState = process.env.FAKE_GH_STATE!;
  const steps: { step: string; ok: boolean; note?: string }[] = [];
  const WP = 'WP-T3ST';

  const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (desc: string, cond: string, timeoutMs = 30_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await js<boolean>(`!!(${cond})`).catch(() => false)) return;
      await sleep(300);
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
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`);
  const record = (name: string, ok: boolean, note?: string) => {
    steps.push({ step: `${step} ${name}`, ok, note });
    console.log(`[complete] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  const editGh = (fn: (s: { prs: Record<string, unknown>[]; fail?: string }) => void) => {
    const s = JSON.parse(fs.readFileSync(ghState, 'utf8'));
    fn(s);
    fs.writeFileSync(ghState, JSON.stringify(s, null, 2));
  };
  const checksDone = () => waitFor('PR 확인 끝', `!${q('pr-checking')}`);

  try {
    await service.openRepo(repo);
    await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()));
    await js('location.reload()');
    await waitFor('트리', step === '3' ? `document.querySelector('.tree')` : q(`wp-${WP}`));

    if (step === '1') {
      await waitFor('PR 상태 확인 결과', `${q(`wpstate-${WP}`)}?.textContent.includes('Merge 대기')`);
      await js(`[...document.querySelectorAll('.wp-row')].find(r => r.textContent.includes('${WP}') && r.getAttribute('aria-expanded') === 'false')?.click()`);
      await waitFor('CT 목록', q('ct-CT-001'));
      const order = await js<string[]>(`[...document.querySelectorAll('[data-testid="wp-${WP}"] .ct-row:not(.pr-row) .ct-id')].map((e) => e.textContent)`);
      record('모든 CT를 원래 파일 순서로 표시 (완료 CT 묶음 없음)', JSON.stringify(order) === JSON.stringify(['CT-001', 'CT-002']) && !(await js<boolean>(`!!document.querySelector('.done-group')`)), order.join(','));
      record('WP 완료 수 표시', (await text(`count-${WP}`)).includes('커밋 완료 2 / 전체 2'));
      record('CT 전체 완료 + PR OPEN은 "Merge 대기" (완료 WP 아님)', (await text(`wpstate-${WP}`)).includes('Merge 대기 · PR #1') && !(await js<boolean>(`!!${q('completed-area')}`)));
      await shot('open');
      const row = await text('ct-CT-001');
      record('완료 CT 행: CT ID·제목·완료 문구·Commit 해시', /CT-001/.test(row) && /커밋 완료/.test(row) && /[0-9a-f]{7}/.test(row), row);
      await js(`${q('ct-CT-001')}.click()`);
      await waitFor('상세', `document.querySelector('.title-row h1')?.textContent.includes('CT-001')`);
      record('완료 CT 클릭 → 기존 상세 화면', true);
      await shot('done-open');
      // 조회 실패: 이전 상태 유지 + 확인 불가 표시
      editGh((s) => (s.fail = 'error connecting to api.github.com'));
      // 다른 작업 중이면 [새로고침]이 비활성이라 클릭이 무시된다: 활성될 때까지 기다린다
      await waitFor('새로고침 활성', `${q('tree-refresh')} && !${q('tree-refresh')}.disabled`);
      await js(`${q('tree-refresh')}.click()`);
      await waitFor('확인 불가 표시', `${q(`wpstate-${WP}`)}?.textContent.includes('확인 불가')`);
      await checksDone();
      const b = await text(`wpstate-${WP}`);
      record('네트워크 실패: 이전 "Merge 대기" 유지 + 확인 불가 (완료 아님)', b.includes('Merge 대기') && b.includes('확인 불가') && !(await js<boolean>(`!!${q('completed-area')}`)), b);
      await shot('check-failed');
      editGh((s) => delete s.fail);
    } else if (step === '2') {
      await waitFor('완료 WP 영역', q('completed-area'));
      await waitFor('완료 WP 영역 펼침 (선택 유지)', `${q('completed-area')}?.querySelector('[data-testid="wp-${WP}"]')`);
      const area = await text('completed-area');
      record('Merge 확인 → "완료한 WP (1)"로 자동 이동 + 선택 유지로 펼침', area.includes('완료한 WP (1)') && area.includes('WP 완료 · PR #1 Merged'), area.slice(0, 120));
      record('진행 중 목록에서는 빠짐', !(await js<boolean>(`[...document.querySelectorAll('.tree > .wp')].some(w => w.dataset.testid === 'wp-${WP}')`)));
      record('완료 WP에는 실행·시작 버튼 없음', !(await js<boolean>(`!!${q('run')} || !!${q(`start-${WP}`)} || !!${q(`stack-start-${WP}`)}`)));
      const next = await js<string>(`document.querySelector('.nextbar')?.textContent ?? ''`);
      record('다음 동작 안내: Merge로 완료, 새 WP로 진행', next.includes('Merge돼 완료된 WP') || next.includes('PR Merge로 완료된 WP'), next);
      await js(`${q(`pr-${WP}`)}.click()`);
      await sleep(800);
      await waitFor('PR 링크', q('pr-link'));
      record('완료 WP의 PR 링크 조회 가능 + 검증·PR 생성 버튼 없음', !!(await js<boolean>(`!!${q('pr-merged-note')}`)) && !(await js<boolean>(`!!${q('verify-run')} || !!${q('pr-create')}`)));
      await shot('merged');
    } else if (step === '3') {
      await waitFor('완료 WP 요약 행', q(`completed-${WP}`));
      await js(`${q(`completed-${WP}`)}.click()`);
      await waitFor('요약 화면', q('completed-summary'));
      const sum = await text('completed-summary');
      record('계획 없는 브랜치: 완료 요약·PR 링크 유지, CT 내용은 만들지 않음', sum.includes('수학 유틸 정리') && (await text('completed-pr-link')).includes('#1') && (await text('completed-noplan')).includes('계획 파일이 없어'), sum.slice(0, 120));
      await sleep(800);
      const err = await text('error');
      record('계획 없는 완료 WP 선택 시 오류 없음', !err.includes('찾지 못했어요'), err);
      await shot('summary');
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
