// 최신 base 반영 UI 스모크: scripts/smoke-rebase.mjs가 앱을 다시 켜며 WF_SMOKE_STEP별로 호출한다.
import { app, type BrowserWindow } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runRebaseSmoke(win: BrowserWindow, service: WorkflowService) {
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
    console.log(`[rebase] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo }).toString().trim();

  try {
    await service.openRepo(repo);
    await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()));
    await js('location.reload()');

    if (step === '1' || step === '3') {
      await click('rebase-open');
      await waitFor('계획 표시', `${enabled('rebase-start')}`);
      await shot('plan');
      const panel = await text('rebase-panel');
      record('Fetch 후 대상 브랜치·base·이력 변경 안내', /origin\/main/.test(panel) && /해시가 바뀌어요/.test(panel) && /이미 Push한 브랜치/.test(panel), panel.slice(0, 140));
      await click('rebase-start');
      await waitFor('충돌 화면', q('conflict-files'));
      await shot('conflict');
      record('충돌 파일 목록 표시', (await text('conflict-files')).includes('src/math.ts'));
      record('충돌 중 Claude 실행·Commit 버튼 없음', !(await js<boolean>(`!!${q('run')} || !!${q('commit')}`)));
      record('충돌 중 [계속] 비활성 (미해결)', await js<boolean>(`${q('rebase-continue')}.disabled`));
      if (step === '3') {
        const before = process.env.WF_HEAD_BEFORE;
        await click('rebase-abort');
        await waitFor('취소 후 패널 사라짐', `!${q('gitop-panel')}`);
        await shot('aborted');
        record('[Rebase 취소] 후 원래 HEAD', git('rev-parse', 'HEAD') === before && git('rev-parse', '--abbrev-ref', 'HEAD') === 'feat/wp-t3st-math-utils');
      }
    } else if (step === '2') {
      await waitFor('재시작 후 충돌 화면 복원', q('conflict-files'));
      record('재시작 후 실제 Git 상태로 충돌 화면 복원', (await text('conflict-files')).includes('src/math.ts'));
      // 사용자가 외부 에디터에서 해결·스테이징한 것처럼
      fs.writeFileSync(
        path.join(repo, 'src/math.ts'),
        'export function add(a: number, b: number) {\n  return b + a; // 작업 브랜치 변경\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n',
      );
      git('add', 'src/math.ts');
      await click('gitop-refresh');
      await waitFor('[계속] 활성', enabled('rebase-continue'));
      await shot('resolved');
      await click('rebase-continue');
      await waitFor('완료 알림', `${q('notice')}?.textContent.includes('Rebase를 마쳤어요')`);
      await shot('done');
      record('[계속] 후 Rebase 완료', !(await js<boolean>(`!!${q('gitop-panel')}`)));
      const rows = await js<string>(`[...document.querySelectorAll('.ct-row')].map(r => r.textContent).join(' | ')`);
      record('trailer 기반 완료 상태 유지 (CT-001·CT-002 ✓)', /CT-001[^|]*✓ 커밋 완료/.test(rows) && /CT-002[^|]*✓ 커밋 완료/.test(rows), rows.slice(0, 160));
      record('원격 이력 덮어쓰기 필요 표시', (await text('remote')).includes('이력 덮어쓰기'));
      const ct1 = git('log', '--format=%h', '--grep=^CT-001:', '-1');
      await js(`${q('pr-WP-T3ST')}.click()`);
      await waitFor('PR 본문 갱신', `${q('pr-body')}?.value.includes(${JSON.stringify(ct1)})`, 20_000).catch(() => {});
      record('PR 본문이 Rebase 후 새 해시로 갱신', (await js<string>(`${q('pr-body')}?.value ?? ''`)).includes(ct1), ct1);
      await click('push-top');
      await waitFor('덮어쓰기 승인 화면', q('rewrite-panel'));
      await shot('rewrite-confirm');
      const rw = await text('rewrite-panel');
      record('이미 Push한 브랜치: 별도 승인 화면 (자동 Push 없음)', /force-with-lease/.test(rw) && git('ls-remote', '--heads', 'origin', 'feat/wp-t3st-math-utils').split(/\s+/)[0] !== git('rev-parse', 'HEAD'));
      record('개인 작업 브랜치 확인 전 [이력 덮어쓰기 Push] 비활성', await js<boolean>(`${q('rewrite-push')}.disabled`) && /개인 작업 브랜치/.test(rw));
      await js(`${q('rewrite-personal')}.click()`);
      await click('rewrite-push');
      await waitFor('원격과 같음', `${q('remote')}?.textContent.includes('원격과 같음')`);
      record('승인 후 이력 덮어쓰기 Push', git('ls-remote', '--heads', 'origin', 'feat/wp-t3st-math-utils').split(/\s+/)[0] === git('rev-parse', 'HEAD'));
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
