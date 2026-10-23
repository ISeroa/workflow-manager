// Stacked WP UI 스모크: scripts/smoke-stack.mjs가 앱을 다시 켜며 WF_SMOKE_STEP별로 호출한다.
import { app, type BrowserWindow } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runStackSmoke(win: BrowserWindow, service: WorkflowService) {
  const step = process.env.WF_SMOKE_STEP ?? '';
  const out = process.env.WF_SMOKE_OUT!;
  const repo = process.env.WF_SMOKE_REPO!;
  const steps: { step: string; ok: boolean; note?: string }[] = [];

  const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (desc: string, cond: string, timeoutMs = 60_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await js<boolean>(`!!(${cond})`).catch(() => false)) return;
      await sleep(300);
    }
    const err = await js<string>(`document.querySelector('[data-testid="error"]')?.textContent ?? ''`).catch(() => '');
    throw new Error(`시간 초과: ${desc}${err ? ` (화면 오류: ${err})` : ''}`);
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
  const enabled = (id: string) => `(${q(id)} && !${q(id)}.disabled)`;
  const click = async (id: string) => {
    await waitFor(`${id} 활성`, enabled(id));
    await js(`${q(id)}.click()`);
  };
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`);
  const record = (name: string, ok: boolean, note?: string) => {
    steps.push({ step: `${step} ${name}`, ok, note });
    console.log(`[stack] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo }).toString().trim();
  const WP = 'WP-T3ST';
  const BRANCH = 'feat/wp-t3st-math-utils';

  try {
    await service.openRepo(repo);
    await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()));
    await js('location.reload()');
    await click('expand-all');

    if (step === '1') {
      await click(`stack-start-${WP}`);
      await waitFor('선행 브랜치 목록', `${q('stack-parent')}?.options.length > 1`);
      await js(`(() => { const s = ${q('stack-parent')}; s.value = 'design/wp-t3st'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await waitFor('Stack Anchor 표시', `${enabled('stack-start')} && ${q('stack-anchor')}`);
      await shot('start-plan');
      const panel = await text('stack-panel');
      const anchor = git('rev-parse', 'origin/design/wp-t3st');
      record('Start Stacked: 대상·임시 기반·구현 브랜치·Stack Anchor 표시', panel.includes('main') && panel.includes(BRANCH) && (await text('stack-anchor')) === anchor.slice(0, 7), panel.slice(0, 160));
      await click('stack-start');
      await waitFor('Stacked 배지', `${q(`stack-${WP}`)}?.textContent.includes('Stacked')`);
      await shot('stacked');
      record('Stacked 시작 후 브랜치·배지', git('rev-parse', '--abbrev-ref', 'HEAD') === BRANCH && git('rev-parse', 'HEAD') === anchor);
      record('Update from Parent / Rebase onto Target 버튼 (최신 base 반영 대신)', !!(await js<boolean>(`!!${q('stack-update')} && !!${q('stack-target')} && !${q('rebase-open')}`)));
      await click('stack-target');
      await waitFor('계획 표시', q('rebase-blockers'));
      await shot('target-blocked');
      record('선행 PR 미병합이면 Rebase onto Target 차단 표시', (await text('rebase-blockers')).includes('Merge를 확인하지 못해') && (await js<boolean>(`${q('rebase-start')}.disabled`)));
    } else if (step === '2') {
      await waitFor('Ready to Rebase 배지', `${q(`stack-${WP}`)}?.textContent.includes('Ready to Rebase')`);
      record('재시작 후 Stacked 기록 유지 + 병합 감지 → Ready to Rebase', true, await text(`stack-${WP}`));
      await click('stack-target');
      await waitFor('계획 표시', enabled('rebase-start'));
      await shot('target-plan');
      const panel = await text('rebase-panel');
      record('리베이스할 Commit 목록(구현 Commit만)과 --onto·백업 안내', /CT-001: 뺄셈 함수 추가/.test(panel) && !/design: /.test(panel.split('옮길 Commit:')[1]?.split('!')[0] ?? '') && /--onto origin\/main/.test(panel) && /wf-backup\//.test(panel), panel.slice(0, 200));
      await click('rebase-start');
      await waitFor('충돌 화면', q('conflict-files'));
      await shot('conflict');
      record('Rebase Conflict 표시 (자동 해결 없음)', (await text('gitop-panel')).includes('Rebase Conflict · Stacked') && (await text('conflict-files')).includes('src/math.ts'));
      fs.writeFileSync(path.join(repo, 'src/math.ts'), process.env.WF_RESOLVED!);
      git('add', 'src/math.ts');
      await click('gitop-refresh');
      await click('rebase-continue');
      await waitFor('완료 알림', `${q('notice')}?.textContent.includes('Stacked 상태를 마쳤어요')`);
      await shot('done');
      const subjects = git('log', '--format=%s', 'origin/main..HEAD');
      record('origin/main 위에 구현 Commit만', subjects === 'CT-001: 뺄셈 함수 추가', subjects);
      record('이동 완료 배지 + [최신 base 반영] 복귀', (await text(`stack-${WP}`)).includes('대상으로 이동 완료') && (await js<boolean>(`!!${q('rebase-open')}`)));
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
