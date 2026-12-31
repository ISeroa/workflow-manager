// PIE 위임 UI 스모크: scripts/smoke-pie.mjs가 WF_SMOKE_STEP별로 호출한다.
// Claude·Codex·에디터는 모두 가짜. 캡처 실패는 기능 실패와 따로 기록한다.
import { app, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runPieSmoke(win: BrowserWindow, service: WorkflowService) {
  const step = process.env.WF_SMOKE_STEP ?? '';
  const out = process.env.WF_SMOKE_OUT!;
  const file = (n: string) => path.join(process.env.FAKE_PIE_DIR!, n);
  let failed = 0;
  const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const q = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`);
  const has = (id: string) => js<boolean>(`!!${q(id)}`);
  const click = (id: string) => js(`${q(id)}.click()`);
  const waitFor = async (desc: string, cond: string, timeoutMs = 40_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await js<boolean>(`!!(${cond})`).catch(() => false)) return;
      await sleep(100);
    }
    throw new Error(`시간 초과: ${desc}`);
  };
  const record = (name: string, ok: boolean, note?: string) => {
    if (!ok) failed++;
    console.log(`[pie] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  const shot = async (name: string, target?: string) => {
    try {
      if (target) await js(`${q(target)}?.scrollIntoView({ block: 'center' })`);
      win.webContents.invalidate();
      await sleep(400);
      fs.writeFileSync(path.join(out, `${step}-${name}.png`), (await win.webContents.capturePage()).toPNG());
    } catch (e) {
      console.log(`[pie] 캡처 미검증 ${step} ${name} — ${(e as Error).message}`);
    }
  };
  const count = (n: string, has: string) => (fs.existsSync(file(n)) ? fs.readFileSync(file(n), 'utf8').split('\n').filter((l) => l.includes(has)).length : 0);
  const requests = () => `claude ${count('prompts.ndjson', '"prompt"')} codex ${count('log.ndjson', '"method":"turn/start"')}`;
  const open = async () => {
    await click('pie-open-E01-0');
    await waitFor('확인 창', q('pie-dialog'));
    await waitFor('사용량 조회 끝', `!/조회 중/.test(${q('pie-dialog')}.textContent) && !/에디터 확인 중/.test(${q('pie-ready')}.textContent)`);
  };
  const pick = async (m: string) => {
    record('모델을 고르기 전에는 실행할 수 없음', await js<boolean>(`${q('pie-start')}.disabled`));
    await click(`pie-model-${m}`);
    await waitFor('실행 가능', `!${q('pie-start')}.disabled`);
  };
  const status = (re: string) => `/${re}/.test(${q('pie-status-E01-0')}?.textContent ?? '')`;

  try {
    await waitFor('안내 카드', `${q('pie-open-E01-0')} && !${q('pie-open-E01-0')}.disabled`);
    record('pie 설정이 있는 항목에만 버튼', !(await has('pie-open-E01-1')) && (await has('guide-item-E01-1')));
    await open();
    const claude = await text('pie-usage-claude');
    const codex = await text('pie-usage-codex');
    if (step === 'claude') {
      const cfg = await text('pie-config');
      record('맵·PIE 모드·조건 표시', ['/Game/LB/Maps/Lvl_GameplayTest', 'Listen Server + Client 1', '클라이언트에서 Health가 90'].every((x) => cfg.includes(x)));
      record('남은 비율·초기화·조회 시각, 최신 값', /최신 값/.test(claude) && /5시간 한도 32% 남음 · .*\d\d:\d\d 초기화/.test(claude) && /주간 한도 93% 남음 · 초기화 시각 확인 불가/.test(claude) && /조회/.test(claude) && /5시간 한도 60% 남음/.test(codex), claude);
      await shot('dialog');
      await click('pie-refresh');
      await waitFor('새로고침', `/최신 값/.test(${q('pie-usage-codex')}.textContent) && /최신 값/.test(${q('pie-usage-claude')}.textContent) && /준비됐어요/.test(${q('pie-ready')}.textContent)`);
      record('창을 열고 새로고침해도 모델 요청 0회', requests() === 'claude 0 codex 0', requests());
      await pick('claude');
      await click('pie-start');
      await waitFor('통과', status('통과'));
      const r = await text('pie-result-E01-0');
      record('항목에 모델·결과·관찰 값·절차 표시', /Claude/.test(r) && /Health 90/.test(r) && /수행한 절차와 근거 6개/.test(r) && requests() === 'claude 1 codex 0', requests());
      record('확인 체크와 차단은 그대로', !(await js<boolean>(`${q('guide-check-E01-0')}.checked`)) && /미확인 2\/2/.test(await text('guide-status-E01')));
      await js(`${q('pie-evidence-E01-0')}.open = true`);
      await click('pie-shot-e5');
      await waitFor('캡처 표시', `${q('pie-result-E01-0')}.querySelector('img')?.naturalWidth > 0`);
      record('캡처 보기', true);
      const first = await js<string>(`${q('pie-evidence-E01-0')}.textContent`);
      await click('pie-open-E01-0');
      await waitFor('확인 창', q('pie-dialog'));
      await pick('claude');
      await click('pie-start');
      await waitFor('두 번째 결과', `${status('통과')} && ${q('pie-evidence-E01-0')}?.textContent !== ${JSON.stringify(first)} && /근거 6개/.test(${q('pie-result-E01-0')}.textContent)`);
      record('다시 실행하면 이전 캡처를 보여 주지 않음', !(await js<boolean>(`!!${q('pie-result-E01-0')}.querySelector('img')`)));
      await shot('pass', 'pie-result-E01-0');
      await click('guide-check-E01-0');
      await waitFor('직접 체크', `${q('guide-check-E01-0')}.checked && /미확인 1\\/2/.test(${q('guide-status-E01')}.textContent)`);
      record('직접 체크하는 기존 흐름', await has('pie-result-E01-0'));
    }
    if (step === 'codex') {
      record('조회할 수 없으면 확인 불가', /확인 불가/.test(claude) && /확인 불가/.test(codex) && !/%/.test(claude + codex), codex);
      await pick('codex');
      record('사용량을 몰라도 알린 뒤 직접 실행할 수 있음', /실행 여부는 직접 정하세요/.test(await text('pie-dialog')));
      await shot('unknown');
      await click('pie-start');
      await waitFor('실행 중', `${status('실행 중')} && ${q('activity-pie')}`);
      record('실행 중에는 겹쳐 맡길 수 없음', await js<boolean>(`${q('pie-open-E01-0')}.disabled`));
      await waitFor('취소 버튼', `${q('pie-cancel-E01-0')} && !${q('pie-cancel-E01-0')}.disabled`);
      await shot('running', 'pie-result-E01-0');
      await click('pie-cancel-E01-0');
      await waitFor('취소됨', status('^취소$'));
      record('취소하면 PIE 정리, 다른 모델 실행 없음', !JSON.parse(fs.readFileSync(file('editor.json'), 'utf8')).pie && requests() === 'claude 0 codex 1' && !(await has('pie-cleanup-E01-0')), requests());
    }
    if (step === 'quit') {
      await pick('codex');
      await click('pie-start');
      const t0 = Date.now();
      while (!JSON.parse(fs.readFileSync(file('editor.json'), 'utf8') || '{}').pie && Date.now() - t0 < 30_000) await sleep(100);
      record('PIE 시작됨', !!JSON.parse(fs.readFileSync(file('editor.json'), 'utf8')).pie);
      // 종료 확인 창을 건너뛰고 창을 닫는다. 이후는 앱의 실제 종료 절차를 따른다.
      win.destroy();
      return;
    }
    if (step === 'limit') {
      record('한도 도달 구분', /한도 도달/.test(codex) && /0% 남음/.test(codex) && !/한도 도달/.test(claude), codex);
      record('마지막 확인 값과 만료 구분', /마지막 확인 값/.test(claude) && /5시간 한도 확인 불가/.test(claude) && /주간 한도 55% 남음/.test(claude) && !/80%/.test(claude) && /관찰/.test(claude), claude);
      await shot('dialog');
      await pick('claude');
      await click('pie-start');
      await waitFor('실패', status('실패'));
      record('실패와 확인하지 못한 조건을 구분', /확인 불가/.test(await text('pie-result-E01-0')) && !(await js<boolean>(`${q('guide-check-E01-0')}.checked`)));
      await shot('fail', 'pie-result-E01-0');
    }
    if (step === 'input') {
      const why = await text('pie-ready');
      for (const m of ['claude', 'codex']) {
        await click(`pie-model-${m}`);
        await sleep(200);
        record(`${m}를 골라도 실행 불가, 이유 표시`, /입력을 넣을 수 없어/.test(why) && /관찰만 맡기세요/.test(why) && (await js<boolean>(`${q('pie-start')}.disabled`)), why);
      }
      await shot('dialog');
      await click('pie-close');
      record('모델 요청 없음, 직접 체크는 그대로 가능', requests() === 'claude 0 codex 0' && !(await js<boolean>(`${q('guide-check-E01-0')}.disabled`)));
    }
    if (step === 'blocked') {
      await click('pie-model-codex');
      record('사용자가 PIE 중이면 이유를 보이고 실행 불가', /이미 PIE/.test(await text('pie-ready')) && (await js<boolean>(`${q('pie-start')}.disabled`)), await text('pie-ready'));
      await shot('dialog');
      await click('pie-close');
      record('모델 요청 없음, 결과 없음', requests() === 'claude 0 codex 0' && !(await has('pie-result-E01-0')));
    }
  } catch (e) {
    record('실행', false, (e as Error).message);
    await shot('error-state');
  }
  service.dispose();
  app.exit(failed ? 1 : 0);
}
