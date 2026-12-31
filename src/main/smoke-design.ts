// 앱 안의 WP 설계 UI 스모크: scripts/smoke-design.mjs가 앱을 다시 켜며 WF_SMOKE_STEP별로 호출한다.
// Codex는 fake-codex, Claude는 fake-claude (모델 호출 없음). 캡처 실패는 기능 실패와 따로 기록한다.
import { app, dialog, type BrowserWindow } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runDesignSmoke(win: BrowserWindow, service: WorkflowService) {
  const step = process.env.WF_SMOKE_STEP ?? '';
  const out = process.env.WF_SMOKE_OUT!;
  let failed = 0;
  const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const q = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`);
  const waitFor = async (desc: string, cond: string, timeoutMs = 30_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await js<boolean>(`!!(${cond})`).catch(() => false)) return;
      await sleep(100);
    }
    throw new Error(`시간 초과: ${desc}`);
  };
  const click = async (id: string) => {
    await waitFor(`${id} 버튼`, `${q(id)} && !${q(id)}.disabled`);
    await js(`${q(id)}.click()`);
  };
  const type = (id: string, value: string) =>
    js(`(() => { const t = ${q(id)}; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(t), 'value').set.call(t, ${JSON.stringify(value)}); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const say = async (value: string) => {
    await type('design-text', value);
    await click('design-send');
  };
  const settled = `${q('design')} && !${q('design')}.dataset.running`;
  const record = (name: string, ok: boolean, note?: string) => {
    if (!ok) failed++;
    console.log(`[design] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  const shot = async (name: string) => {
    try {
      win.webContents.invalidate();
      await sleep(400);
      fs.writeFileSync(path.join(out, `${step}-${name}.png`), (await win.webContents.capturePage()).toPNG());
    } catch (e) {
      console.log(`[design] 캡처 미검증 ${step} ${name} — ${(e as Error).message}`);
    }
  };
  const git = (...a: string[]) => execFileSync('git', a, { cwd: service.repoRoot }).toString().trim();
  const next = (o: unknown) => fs.writeFileSync(path.join(process.env.FAKE_CODEX_DIR!, 'next.json'), JSON.stringify(o));

  try {
    await waitFor('앱 준비', q('design-open'));
    await click('design-open');
    if (step === '1') {
      await waitFor('Codex 상태', `/연결됨/.test(${q('codex-status')}?.textContent ?? '')`);
      record('Codex 로그인 상태 표시', true, await text('codex-status'));
      await click('design-new');
      await waitFor('대화 입력', q('design-text'));
      await say('뺄셈 함수가 필요해');
      await waitFor('질문 응답', `${q('design-codex')} && ${settled}`);
      record('질문 단계에는 미리 보기가 없음', await js<boolean>(`!${q('design-preview')}`));
      await say('sub와 shout만 추가. 초안 만들어 줘');
      await waitFor('응답 중 표시', q('design-live'));
      await waitFor('진행 표시', `/확인 중: math.ts/.test(${q('design-live')}?.textContent ?? '')`);
      record('응답 중 취소 버튼', await js<boolean>(`!!${q('design-cancel')}`));
      await waitFor('미리 보기', `${q('design-preview')} && ${settled}`);
      const tabs = await js<string[]>(`[...document.querySelectorAll('[role=tab]')].map((x) => x.textContent)`);
      record('package·CT·실행 가이드 미리 보기', tabs.join() === 'package.yaml,tasks/CT-001.yaml,execution-guide.md', tabs.join());
      await type('design-branch', 'main');
      await click('design-fields-save');
      await waitFor('잘못된 브랜치 표시', `/브랜치 이름/.test(${q('design-check')}?.textContent ?? '')`);
      record('문제가 있으면 등록 버튼 꺼짐', await js<boolean>(`${q('design-register')}.disabled`));
      await type('design-branch', 'feat/ui-sub');
      await click('design-fields-save');
      await click('design-file-execution-guide.md');
      await click('design-edit');
      await waitFor('편집기', q('design-edit-text'));
      await type('design-edit-text', '# 화면에서 고친 가이드\n');
      await click('design-close');
      await waitFor('설계 화면 닫힘', `!${q('design')}`);
      await click('design-open');
      await waitFor('편집 중이던 내용', q('design-edit-text'));
      record('저장하지 않은 수정은 화면을 닫았다 열어도 남음', (await js<string>(`${q('design-edit-text')}.value`)) === '# 화면에서 고친 가이드\n' && (await js<string>(`document.querySelector('[role=tab][aria-selected=true]').textContent`)) === 'execution-guide.md');
      await click('design-edit-save');
      await waitFor('등록 가능', `!${q('design-register')}.disabled`);
      record('기준 ref·새 브랜치·저장 위치 표시', /origin\/main.*feat\/ui-sub.*\.workflow\/changes\/WP-/.test(await text('design-target')), await text('design-target'));
      record('등록 전에는 브랜치·파일 없음', !git('branch', '--list', 'feat/ui-sub') && !git('status', '--porcelain'));
      await shot('preview');
    }
    if (step === '2') {
      // 앱을 다시 켠 뒤 초안을 이어서 등록하고 첫 CT까지 실행한다.
      await waitFor('저장된 초안', q('design-preview'));
      await click('design-file-execution-guide.md');
      await sleep(200);
      record('앱을 다시 켜도 초안과 대화가 남음', /화면에서 고친 가이드/.test(await text('design-content')) && (await js<number>(`document.querySelectorAll('[data-testid="design-user"]').length`)) === 2);
      await click('design-register');
      await waitFor('계획 Commit 안내', q('plan-commit'));
      record('등록 후 새 브랜치와 WP 목록', (await text('current-branch')).includes('feat/ui-sub') && !(await js<boolean>(`!!${q('design')}`)), await text('notice'));
      await shot('registered');
      await click('plan-commit');
      await waitFor('첫 CT 실행 버튼', `${q('run')} && !${q('run')}.disabled`);
      await js(`${q('auto-resume')}.click()`);
      await waitFor('자동 재개 옵션', `${q('auto-resume')}.checked`);
      await click('run');
      await waitFor('검증 결과', `document.body.dataset.phase === 'review' && /✓ 통과 1/.test(${q('verify')}?.textContent ?? '')`);
      record('계획 Commit → 첫 CT 실행 → 검증 결과 표시', git('branch', '--show-current') === 'feat/ui-sub' && git('log', '--oneline', 'origin/main..HEAD').split('\n').length === 1);
      await shot('first-ct');
    }
    if (step === '3') {
      // 쓸 수 없는 모델: 보내기 전에 이유가 보이고, 고친 뒤 다시 확인할 수 있다.
      const model = path.join(process.env.FAKE_CODEX_DIR!, 'model');
      fs.writeFileSync(model, 'gone-9');
      await click('design-close');
      await click('design-open');
      await waitFor('모델 안내', q('codex-model-error'));
      record('쓸 수 없는 모델을 보내기 전에 안내', /gone-9.*codex update/.test(await text('codex-model-error')), await text('codex-model-error'));
      await shot('model');
      fs.rmSync(model);
      await click('codex-recheck');
      await waitFor('다시 확인', `!${q('codex-model-error')} && /fake-1/.test(${q('codex-status')}?.textContent ?? '')`);
      record('다시 확인하면 안내가 사라짐', true, await text('codex-status'));
      await click('design-new');
      await waitFor('대화 입력', q('design-text'));
      await say('초안');
      await waitFor('미리 보기', `${q('design-preview')} && ${settled}`);
      next({ mode: 'hang' });
      await say('오래 걸리는 요청');
      await waitFor('응답 중', q('design-live'));
      // 확인 창은 화면을 막으므로 [계속 실행]을 고른 것처럼 답하게 한다.
      const asked: string[] = [];
      const original = dialog.showMessageBoxSync;
      dialog.showMessageBoxSync = ((_w: unknown, o: { detail?: string }) => (asked.push(o.detail ?? ''), 0)) as unknown as typeof dialog.showMessageBoxSync;
      win.close();
      await sleep(300);
      dialog.showMessageBoxSync = original;
      record('응답 중에 창을 닫으면 확인을 받음', !win.isDestroyed() && asked.length === 1 && /설계 응답/.test(asked[0]), asked.join());
      await click('design-cancel');
      await waitFor('취소 표시', `${q('design-note')} && ${settled}`);
      record('응답 취소', /취소했어요/.test(await text('design-note')));
      next({ mode: 'crash' });
      await say('다시');
      await waitFor('오류 표시', `${q('design-error')} && ${settled}`);
      record('연결 끊김 이유 표시, 초안 유지', /연결이 끊겼어요/.test(await text('design-error')) && (await js<boolean>(`!!${q('design-preview')}`)), await text('design-error'));
      fs.writeFileSync(path.join(service.repoRoot!, 'user.txt'), 'x');
      await click('tree-refresh');
      await waitFor('미커밋 변경 표시', `/미커밋 변경 1개/.test(${q('design-check')}?.textContent ?? '')`);
      record('미커밋 변경이 있으면 등록 버튼 꺼짐', await js<boolean>(`${q('design-register')}.disabled`));
      await shot('blocked');
    }
  } catch (e) {
    record('실행', false, (e as Error).message);
    await shot('error');
  }
  service.dispose();
  app.exit(failed ? 1 : 0);
}
