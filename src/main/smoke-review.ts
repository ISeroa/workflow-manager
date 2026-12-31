// CT별 Codex 자동 코드 검토 UI 스모크: scripts/smoke-review.mjs가 WF_SMOKE_STEP별로 호출한다.
// Claude·Codex는 fake (실제 모델 호출 없음). 캡처 실패는 기능 실패와 따로 기록한다.
import { app, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runReviewSmoke(win: BrowserWindow, service: WorkflowService) {
  const step = process.env.WF_SMOKE_STEP ?? '';
  const out = process.env.WF_SMOKE_OUT!;
  const codex = (n: string) => path.join(process.env.FAKE_CODEX_DIR!, n);
  let failed = 0;
  const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const q = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`);
  const waitFor = async (desc: string, cond: string, timeoutMs = 60_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await js<boolean>(`!!(${cond})`).catch(() => false)) return;
      await sleep(100);
    }
    throw new Error(`시간 초과: ${desc}`);
  };
  const click = (id: string) => js(`${q(id)}.click()`);
  const record = (name: string, ok: boolean, note?: string) => {
    if (!ok) failed++;
    console.log(`[review] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  const shot = async (name: string, target?: string) => {
    try {
      if (target) await js(`${q(target)}?.scrollIntoView({ block: 'center' })`);
      win.webContents.invalidate();
      await sleep(400);
      fs.writeFileSync(path.join(out, `${step}-${name}.png`), (await win.webContents.capturePage()).toPNG());
    } catch (e) {
      console.log(`[review] 캡처 미검증 ${step} ${name} — ${(e as Error).message}`);
    }
  };
  const turns = () => (fs.existsSync(codex('log.ndjson')) ? fs.readFileSync(codex('log.ndjson'), 'utf8').split('\n').filter((l) => l.includes('"method":"turn/start"')).length : 0);
  const status = (re: string) => `/${re}/.test(${q('codex-review-status')}?.textContent ?? '')`;

  try {
    await waitFor('실행 버튼', `${q('run')} && !${q('run')}.disabled && !document.body.dataset.busy`);
    record('옵션이 있고 기본값은 꺼짐', await js<boolean>(`${q('codex-review-option')}?.checked === false`));
    if (step !== 'off') {
      await click('codex-review-option');
      await waitFor('옵션 켜짐', `${q('codex-review-option')}.checked`);
      await shot('option');
    }
    if (step === 'findings') {
      fs.writeFileSync(codex('review-hold'), '');
      fs.writeFileSync(codex('review.json'), JSON.stringify({
        summary: '완료 조건은 만족하지만 확인할 점이 있어요.',
        findings: [
          { severity: 'high', file: 'src/math.ts', line: 6, title: 'sub가 유한하지 않은 값을 그대로 반환해요', evidence: 'NaN을 넘기면 NaN을 반환해요.\n호출부에서 확인하지 않아요.' },
          { severity: 'low', file: null, line: null, title: '빈 문자열 처리가 정해지지 않았어요', evidence: 'shout("")는 "!"를 반환해요.' },
        ],
      }));
    }
    if (step === 'error') fs.writeFileSync(codex('next.json'), JSON.stringify({ mode: 'fail' }));
    await click('run');
    if (step === 'findings') {
      await waitFor('검토 중 표시', status('검토 중'));
      await waitFor('검토 취소 버튼', `${q('codex-review-cancel')} && ${q('activity-review')}`);
      await waitFor('사람 확인 항목', `document.querySelector('[data-testid^="manual-"]')`);
      await js(`document.querySelector('[data-testid^="manual-"]').click()`);
      await waitFor('Commit 버튼 활성', `${q('commit')} && !${q('commit')}.disabled`);
      record('검토 중에도 Commit 조건은 그대로', true);
      await shot('running', 'codex-review');
      fs.rmSync(codex('review-hold'));
      await waitFor('발견 사항', status('발견 사항 2'));
      const body = await text('codex-review');
      record('중요도·위치·근거 표시', ['높음', '낮음', 'src/math.ts:6', '위치 확인 안 됨', 'NaN을 반환해요'].every((x) => body.includes(x)) && (await js<number>(`document.querySelectorAll('[data-testid="codex-finding"]').length`)) === 2);
      record('검토는 한 번, 마지막 상태는 검토 대기', turns() === 1 && (await js<string>('document.body.dataset.phase')) === 'review');
      record('실행이 끝나면 선택은 초기화', (await service.changes('WP-T3ST', 'CT-001')).codexReview?.status === 'done' && !(await js<boolean>(`!!${q('codex-review-option')}?.checked`)));
      await shot('findings', 'codex-review');
      fs.appendFileSync(path.join(service.repoRoot!, 'src', 'math.ts'), '// 이후 변경\n');
      await waitFor('새로고침 버튼', `!${q('changes-refresh')}.disabled`);
      await click('changes-refresh');
      await waitFor('낡음 표시', q('codex-review-stale'));
      record('이후 변경하면 낡음으로 표시', /지금 내용에 대한 결과가 아니에요/.test(await text('codex-review')));
      await shot('stale', 'codex-review');
    }
    if (step === 'none') {
      await waitFor('발견 사항 없음', status('발견 사항 없음'));
      record('발견 사항 없음 표시', !(await js<boolean>(`!!${q('codex-finding')}`)) && !(await text('codex-review-reason')));
      await shot('none', 'codex-review');
    }
    if (step === 'error') {
      await waitFor('검토 실패', status('검토 실패'));
      record('실패 이유와 보존 안내, 검증 통과 유지', /사용량 한도/.test(await text('codex-review-reason')) && /그대로예요/.test(await text('codex-review-reason')) && /✓ 통과 1/.test(await text('verify')), await text('codex-review-reason'));
      await shot('error', 'codex-review');
      await click('codex-review-retry');
      await waitFor('다시 검토한 결과', status('발견 사항'));
      record('다시 검토: 요청 한 번 더, 결과 표시', turns() === 2 && !(await js<boolean>(`!!${q('codex-review-retry')}`)));
    }
    if (step === 'skip') {
      await waitFor('검토하지 않음', status('검토하지 않음'));
      record('검증 실패면 시작하지 않고 이유 표시', turns() === 0 && /통과하지 못해/.test(await text('codex-review-reason')), await text('codex-review-reason'));
      await shot('skip', 'codex-review');
    }
    if (step === 'off') {
      await waitFor('검증 결과', `/✓ 통과 1/.test(${q('verify')}?.textContent ?? '')`);
      await sleep(800);
      record('옵션을 끄면 검토 영역이 없음', turns() === 0 && !(await js<boolean>(`!!${q('codex-review')}`)));
    }
  } catch (e) {
    record('실행', false, (e as Error).message);
    await shot('error-state');
  }
  service.dispose();
  app.exit(failed ? 1 : 0);
}
