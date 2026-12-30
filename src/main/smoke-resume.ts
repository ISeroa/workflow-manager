// 한도 초기화 후 자동 재개 UI 스모크: scripts/smoke-resume.mjs가 앱을 다시 켜며 WF_SMOKE_STEP별로 호출한다.
// Claude는 fake-claude (유료 호출 없음). 캡처 실패는 기능 실패와 따로 기록한다.
import { app, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runResumeSmoke(win: BrowserWindow, service: WorkflowService) {
  const step = process.env.WF_SMOKE_STEP ?? '';
  const out = process.env.WF_SMOKE_OUT!;
  const CT = 'CT-001';
  let failed = 0;
  const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const q = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`);
  const waitFor = async (desc: string, cond: string, timeoutMs = 30_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await js<boolean>(`!!(${cond})`).catch(() => false)) return;
      await sleep(150);
    }
    throw new Error(`시간 초과: ${desc}`);
  };
  const click = (id: string) => js(`${q(id)}.click()`);
  const record = (name: string, ok: boolean, note?: string) => {
    if (!ok) failed++;
    console.log(`[resume] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  const shot = async (name: string) => {
    try {
      win.webContents.invalidate();
      await sleep(400);
      fs.writeFileSync(path.join(out, `${step}-${name}.png`), (await win.webContents.capturePage()).toPNG());
    } catch (e) {
      console.log(`[resume] 캡처 미검증 ${step} ${name} — ${(e as Error).message}`);
    }
  };
  const prompts = () => fs.readFileSync(process.env.FAKE_CLAUDE_PROMPT_LOG!, 'utf8').trim().split('\n').length;
  const setLimit = (o: unknown) => fs.writeFileSync(process.env.FAKE_CLAUDE_LIMIT_FILE!, JSON.stringify(o));
  const rejected = (resetIn: number) => ({ resetIn, info: { status: 'rejected', rateLimitType: 'five_hour' }, error: 'rate_limit', status: 429 });
  const idle = `!document.body.dataset.busy && !document.body.dataset.verifying`;

  try {
    if (step !== '2') {
      await waitFor('실행 버튼', `${q('run')} && !${q('run')}.disabled && ${idle}`);
      record('자동 재개 옵션이 있고 기본값은 꺼짐', await js<boolean>(`${q('auto-resume')}?.checked === false`));
    }
    if (step === '1') {
      // 화면을 확인하기 전에 시각이 지나지 않게 넉넉히 두고, 앱을 끈 뒤 smoke-resume.mjs가 예약 시각을 앞당긴다.
      setLimit(rejected(3600));
      await click('auto-resume');
      await waitFor('옵션 켜짐', `${q('auto-resume')}.checked`);
      await shot('option');
      await click('run');
      await waitFor('재개 대기 표시', q('resume-wait'));
      record('검토 화면에 재개 예정 시각과 취소 버튼', !!(await text('resume-at')) && (await js<boolean>(`!!${q('resume-cancel')}`)), await text('resume-at'));
      record('CT 배지에 대기 표시', /한도 초기화 대기/.test(await text(`badge-${CT}`)));
      await shot('waiting');
    }
    if (step === '2') {
      // 앱을 다시 켜면 저장된 예약으로 이어간다. 화면에서는 아무것도 누르지 않는다.
      await waitFor('자동 재개 후 검증 결과', `document.body.dataset.phase === 'review' && !${q('resume-wait')} && /✓ 통과 1/.test(${q('verify')}?.textContent ?? '')`, 90_000);
      record('재실행 후 같은 세션으로 한 번만 실행', prompts() === 2, `Claude 실행 ${prompts()}회`);
      record('검증 통과 표시, 마지막 상태는 검토 대기', (await js<string>('document.body.dataset.phase')) === 'review' && /검토 필요/.test(await text(`badge-${CT}`)));
      record('작업 대화에 자동 재개로 표시', /한도 초기화 후 자동 재개/.test(await text('chat-auto')));
      record('사람 확인 전에는 Commit 불가', await js<boolean>(`${q('commit')}.disabled`));
      await shot('resumed');
    }
    if (step === '3') {
      setLimit(rejected(25));
      await click('auto-resume');
      await waitFor('옵션 켜짐', `${q('auto-resume')}.checked`);
      await click('run');
      await waitFor('재개 대기 표시', q('resume-wait'));
      const { resumeAt } = service.store.getSession(service.repoRoot!, 'WP-T3ST', CT)!.wait!;
      await waitFor('취소 버튼', `${q('resume-cancel')} && !${q('resume-cancel')}.disabled`);
      await click('resume-cancel');
      await waitFor('취소 이유', `${q('resume-note')} && !${q('resume-wait')}`);
      await sleep(resumeAt - Date.now() + 1500);
      record('취소하면 시각이 지나도 실행하지 않고 이유 표시', prompts() === 1 && /취소했어요/.test(await text('resume-note')), await text('resume-note'));
      await shot('cancelled');
      // 부분 수정이 남아 있으면 기존 추가 작업으로 이어간다. 검증이 실패하는 결과를 만든다.
      await js(`(() => { const t = document.querySelector('[data-testid="chat-section"] textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, '그대로 이어서'); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await js(`[...document.querySelectorAll('[data-testid="chat-section"] button')].at(-1).click()`);
      await waitFor('검증 실패 표시', q('verify-failed'));
      record('검증 실패와 로그 표시', !!(await js<string>(`document.querySelector('.check-out')?.textContent ?? ''`)) && !(await js<boolean>(`!!${q('resume-note')}`)), await text('verify-failed'));
      await shot('failed');
    }
    if (step === '4') {
      // 검증을 시작하지 못하는 상황: 로그 폴더 자리에 파일이 있다.
      service.store.verifyLogFile = () => path.join(process.env.FAKE_CLAUDE_PROMPT_LOG!, 'x', 'verify.log');
      await click('run');
      await waitFor('검증 시작 오류', q('verify-note'));
      record('검증 시작 오류 표시', /시작하지 못했어요/.test(await text('verify-note')), await text('verify-note'));
      await shot('verify-error');
    }
  } catch (e) {
    record('실행', false, (e as Error).message);
    await shot('error');
  }
  service.dispose();
  app.exit(failed ? 1 : 0);
}
