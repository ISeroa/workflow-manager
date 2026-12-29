// 작업 대화·외부 변경 동기화 UI 스모크: scripts/smoke-followup.mjs가 앱을 켜며 WF_SMOKE_STEP별로 호출한다.
// Claude는 fake-claude (유료 호출 없음). 캡처는 증거용이라 실패해도 기능 검사와 분리해 기록한다.
import { app, BrowserWindow } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runFollowupSmoke(win: BrowserWindow, service: WorkflowService) {
  const step = process.env.WF_SMOKE_STEP ?? '';
  const out = process.env.WF_SMOKE_OUT!;
  const repo = process.env.WF_SMOKE_REPO!;
  const authFile = process.env.FAKE_CLAUDE_AUTH_FILE!;
  const promptLog = process.env.FAKE_CLAUDE_PROMPT_LOG!;
  const holdFile = process.env.FAKE_CLAUDE_HOLD_FILE!;
  const WP = 'WP-T3ST';
  const MANUAL = 'manual-함수 이름이 작업 정의와 같다';
  const steps: { step: string; ok: boolean; note?: string }[] = [];

  const jsIn = <T>(w: BrowserWindow, code: string): Promise<T> => w.webContents.executeJavaScript(code, true);
  const js = <T>(code: string) => jsIn<T>(win, code);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (desc: string, cond: string, w = win, timeoutMs = 40_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await jsIn<boolean>(w, `!!(${cond})`).catch(() => false)) return;
      await sleep(100);
    }
    throw new Error(`시간 초과: ${desc} (화면 오류: ${await text('error')})`);
  };
  const record = (name: string, ok: boolean, note?: string) => {
    steps.push({ step: `${step} ${name}`, ok, note });
    console.log(`[followup] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  const shot = async (name: string, target?: string) => {
    if (target) await js(`document.querySelector('[data-testid="${target}"]')?.scrollIntoView({ block: 'start' })`);
    win.webContents.invalidate();
    await sleep(500);
    try {
      fs.writeFileSync(path.join(out, `${step}-${name}.png`), (await win.webContents.capturePage()).toPNG());
    } catch (e) {
      console.log(`[followup] 캡처 미검증 ${name} — ${(e as Error).message}`);
    }
  };
  const q = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`).catch(() => '');
  const value = (id: string) => js<string>(`${q(id)}?.value ?? ''`);
  const click = async (id: string) => {
    await waitFor(`${id} 활성`, `${q(id)} && !${q(id)}.disabled`);
    await js(`${q(id)}.click()`);
  };
  const type = (id: string, v: string) =>
    js(`(() => { const el = ${q(id)}; Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const key = (ctrl: boolean) => `${q('revise-text')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: ${ctrl}, bubbles: true, cancelable: true }))`;
  const focus = (w = win, times = 1) => jsIn(w, `for (let i = 0; i < ${times}; i++) window.dispatchEvent(new Event('focus'))`);
  const files = () => js<string>(`[...document.querySelectorAll('[data-testid="changes"] .file')].map((f) => f.textContent).join(' | ')`);
  const has = (p: string) => `[...document.querySelectorAll('[data-testid="changes"] .file .name')].some((f) => f.textContent === '${p}')`;
  const ready = `(document.body.dataset.phase === 'review' && document.body.dataset.changes && document.body.dataset.busy !== '1' && document.body.dataset.verifying !== '1' && ${q('activity')}?.classList.contains('idle') !== false)`;
  const verified = `${ready} && ${q('verify')}?.textContent.includes('통과') && !${q('verify')}.textContent.includes('낡음')`;
  const write = (rel: string, body: string | Buffer) => (fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }), fs.writeFileSync(path.join(repo, rel), body));
  const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim();
  const prompts = () => (fs.existsSync(promptLog) ? fs.readFileSync(promptLog, 'utf8').trim().split('\n').length : 0);

  // 화면이 서비스를 몇 번 부르는지 세고, 필요하면 응답을 늦춘다.
  const calls = { snapshot: 0, changes: 0, revise: 0 };
  const delay: Record<string, number> = {};
  const s = service as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const k of ['snapshot', 'changes', 'revise'] as const) {
    const orig = s[k].bind(service);
    s[k] = async (...a) => {
      calls[k]++;
      const r = await orig(...a);
      if (k === 'changes' && delay[String(a[1])]) await sleep(delay[String(a[1])]);
      return r;
    };
  }

  try {
    await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()));
    if (step === '1') {
      await click('run');
      await waitFor('최초 실행·검증', verified);
      record('최초 실행 결과가 작업 대화에 표시', (await text('chat')).includes('최초 실행') && (await text('chat')).includes('최초 작업을 마쳤어요.') && !(await js<boolean>(`!!${q('chat-user')}`)));
      record('빈 요청은 전송 불가', await js<boolean>(`${q('revise')}.disabled`));

      // ── 입력과 전송 ──
      await type('revise-text', '첫 요청\nfake-append src/notes.ts // one');
      await js(key(false));
      await sleep(300);
      record('Enter만으로는 전송하지 않음', calls.revise === 0);
      fs.writeFileSync(holdFile, '');
      await js(`${key(true)}; ${key(true)}; ${q('revise')}.click()`);
      await waitFor('추가 작업 실행', `document.body.dataset.phase === 'running'`);
      await waitFor('실행 중인 요청 표시', `${q('chat')}?.textContent.includes('첫 요청') && document.querySelector('[data-testid="chat-claude"][data-outcome="running"]')`);
      record('Ctrl+Enter 전송, 연속 입력해도 한 번만 접수', calls.revise === 1, `${calls.revise}회`);
      record('접수되면 입력창 초기화', (await value('revise-text')) === '');
      await type('revise-text', '다음 요청 초안');
      await js(key(true));
      record('실행 중 작성 가능, 전송은 차단', (await value('revise-text')) === '다음 요청 초안' && (await js<boolean>(`${q('revise')}.disabled`)) && calls.revise === 1, await text('revise-hint'));
      fs.rmSync(holdFile);
      await waitFor('추가 작업 완료·검증', verified);
      await waitFor('응답 표시', `${q('chat')}?.textContent.includes('처리: 첫 요청')`);
      const order = await js<string>(`[...document.querySelectorAll('.chat-sys, .chat-msg')].map((e) => e.classList.contains('user') ? 'U' : e.classList.contains('claude') ? 'C' : 'S').join('')`);
      record('요청과 응답이 순서대로 표시', order === 'SCUC', order);
      record('도구 호출은 대화가 아니라 실행 로그에만 표시', !(await text('chat')).includes('Write') && (await text('log')).includes('Write'));
      record('실행 중에 쓴 초안 유지', (await value('revise-text')) === '다음 요청 초안');

      // ── 접수 실패 ──
      fs.writeFileSync(authFile, 'logged-out');
      await click('revise');
      await waitFor('접수 실패 오류', `${q('error')}?.textContent.includes('로그인') && document.body.dataset.busy !== '1'`);
      record('접수 실패 시 입력 내용 유지', (await value('revise-text')) === '다음 요청 초안');
      fs.rmSync(authFile);
      await js(`${q('error')}.querySelector('button').click()`);
      await js(`${q('doctor-toggle')}.click()`);

      // ── 포커스 동기화 ──
      await waitFor('동기화 전 준비', verified);
      record('추가 작업으로 바뀐 파일도 표시', (await files()).includes('src/notes.ts[신규]') && (await text('changes-note')).includes('추가 변경사항 1건'), await files());
      await click('changes-note-close');
      await type('subject', '작성 중인 제목');
      await js(`${q(MANUAL)}.click()`);
      await js(`[...document.querySelectorAll('[data-testid="changes"] .file')].find((f) => f.textContent.includes('src/notes.ts')).click()`);
      await js(`${q('fold-def')}.click()`);
      await sleep(1000);
      const runs = prompts();
      let base = { ...calls };
      await focus(win, 5);
      await sleep(1500);
      record('포커스가 연달아 와도 변경만 한 번 조회 (전체 상태 조회 없음)', calls.changes - base.changes === 1 && calls.snapshot === base.snapshot, `changes ${calls.changes - base.changes}, snapshot ${calls.snapshot - base.snapshot}`);
      record('실제 변경이 없으면 확인 체크와 Commit 가능 상태 유지', (await js<boolean>(`${q(MANUAL)}.checked && !${q('commit')}.disabled`)) && !(await js<boolean>(`!!${q('changes-note')}`)));

      write('src/extern.ts', 'export const x = 1;\n');
      write('src/BP_Player.uasset', Buffer.from([0, 1, 2]));
      fs.appendFileSync(path.join(repo, 'src/notes.ts'), '// from outside\n');
      fs.rmSync(path.join(repo, 'src/strings.ts'));
      await js(`${q('revise-text')}.focus()`);
      delay['CT-001'] = 700;
      await focus();
      await sleep(650);
      const during = await js<boolean>(`!!${q('changes-count')} && !!${q('diff')} && !!${q('commit-area')}`);
      delay['CT-001'] = 0;
      await waitFor('외부 변경 표시', has('src/extern.ts'));
      record('갱신하는 동안 화면이 비지 않음', during);
      const list = await files();
      record('추가·재수정·바이너리·되돌린 파일 반영', /src\/extern\.ts\[신규\]/.test(list) && /src\/notes\.ts\[추가 변경\]/.test(list) && /BP_Player\.uasset\[신규\]바이너리/.test(list) && !/strings\.ts/.test(list) && !/math\.ts\[/.test(list), list);
      const note = await text('changes-note');
      record('추가 변경 건수와 확인 해제 안내, 작업 주체를 추측하지 않음', /추가 변경사항 3건이 반영되었습니다/.test(note) && /확인 체크를 해제/.test(note) && !/Claude|Codex|사용자/.test(note), note);
      record('선택한 파일의 Diff가 최신 내용으로 갱신', (await js<string>(`document.querySelector('[data-testid="changes"] .file.sel .name').textContent`)) === 'src/notes.ts' && (await text('diff')).includes('+// from outside'));
      record('Commit 제목·추가 요청 초안·접힘·입력 포커스 유지', (await value('subject')) === '작성 중인 제목' && (await value('revise-text')) === '다음 요청 초안' && (await js<boolean>(`${q('fold-def')}.getAttribute('aria-expanded') === 'false' && document.activeElement === ${q('revise-text')}`)));
      record('내용이 바뀌면 확인 체크·검증 무효', !(await js<boolean>(`${q(MANUAL)}.checked`)) && (await text('verify')).includes('낡음') && (await js<boolean>(`${q('commit')}.disabled`)));
      record('마지막 갱신 시각 표시', /\d.*갱신/.test(await text('changes-at')), await text('changes-at'));
      record('외부 변경 동기화 중 Claude 호출 없음', prompts() === runs && calls.revise === 2);
      await shot('chat', 'chat-section');
      await shot('changes', 'changes');

      // ── 수동 새로고침, 별도 Diff 창 ──
      fs.rmSync(path.join(repo, 'src/BP_Player.uasset'));
      write('src/strings.ts', 'export function shout(s: string) {\n  return s.toUpperCase() + "!";\n}\n');
      await click('changes-refresh');
      await waitFor('수동 새로고침', `${has('src/strings.ts')} && !${has('src/BP_Player.uasset')}`);
      record('수동 새로고침', true);
      await click('open-diff-window');
      await sleep(500);
      const viewer = BrowserWindow.getAllWindows().find((w) => w !== win)!;
      await waitFor('Diff 창', `document.querySelectorAll('.file').length`, viewer);
      await sleep(700);
      write('src/viewer.ts', 'export const v = 1;\n');
      base = { ...calls };
      await focus(viewer);
      await waitFor('Diff 창 갱신', `document.body.textContent.includes('src/viewer.ts')`, viewer);
      record('별도 Diff 창을 다시 활성화하면 최신 변경 표시 (전체 상태 조회 없음)', calls.snapshot === base.snapshot, `snapshot ${calls.snapshot - base.snapshot}`);
      viewer.close();

      // ── CT 전환 ──
      const rec = service.store.getSession(repo, WP, 'CT-001')!;
      service.store.setSession(repo, WP, 'CT-002', { ...rec, sessionId: 'smoke-ct2' });
      await click('tree-refresh');
      await sleep(300);
      await waitFor('갱신', ready);
      await js(`${q('ct-CT-002')}.click()`);
      await waitFor('CT-002 표시', `${ready} && ${q('commit-area')}?.textContent.includes('Workflow-Task: CT-002')`);
      record('CT별 대화·입력 분리', (await value('revise-text')) === '' && (await value('subject')) === 'README에 사용법 추가' && !(await text('chat-section')).includes('첫 요청'));
      await type('revise-text', 'CT-002 초안');
      delay['CT-001'] = 1500;
      await js(`${q('ct-CT-001')}.click()`);
      await sleep(150);
      await js(`${q('ct-CT-002')}.click()`);
      await sleep(2300);
      record('빠르게 전환해도 늦게 온 다른 CT의 결과가 섞이지 않음', (await text('commit-area')).includes('Workflow-Task: CT-002') && (await value('revise-text')) === 'CT-002 초안');
      delay['CT-001'] = 0;
      await js(`${q('ct-CT-001')}.click()`);
      await waitFor('CT-001 복귀', `${ready} && ${q('commit-area')}?.textContent.includes('Workflow-Task: CT-001') && ${q('chat')}?.textContent.includes('처리: 첫 요청')`);
      record('돌아오면 대화·초안·제목 그대로', (await value('revise-text')) === '다음 요청 초안' && (await value('subject')) === '작성 중인 제목');
      service.store.deleteSession(repo, WP, 'CT-002');

      // ── Commit 안전장치 ──
      await click('verify-run');
      await waitFor('재검증', verified);
      await js(`${q(MANUAL)}.click()`);
      await waitFor('Commit 가능', `!${q('commit')}.disabled`);
      const before = head();
      write('src/late.ts', 'export const late = 1;\n');
      await js(`${q('commit')}.click()`);
      await waitFor('Commit 차단 안내', `${q('error')}?.textContent.includes('검토 이후 변경사항이 추가되었습니다') && ${has('src/late.ts')}`);
      record('검토 이후 변경이 있으면 Commit을 막고 최신 목록 표시', head() === before && (await files()).includes('src/late.ts[신규]') && !(await js<boolean>(`${q(MANUAL)}.checked`)));
      await shot('commit-blocked');
      await click('verify-run');
      await waitFor('재검증', verified);
      await js(`${q(MANUAL)}.click()`);
      await click('commit');
      await waitFor('Commit 완료', q('committed'));
      const msg = execFileSync('git', ['log', '-1', '--format=%B'], { cwd: repo }).toString();
      record('다시 검토하면 작성한 제목으로 Commit', msg.startsWith('CT-001: 작성 중인 제목') && msg.includes('Workflow-Task: CT-001'), msg.split('\n')[0]);
    }
    if (step === '2') {
      await waitFor('화면', q('ct-CT-001'));
      await js(`${q('ct-CT-001')}.click()`);
      await waitFor('대화 복원', `${q('chat')}?.textContent.includes('처리: 첫 요청')`);
      record('앱 재시작·Commit 뒤에도 대화 복원, 입력창은 없음', (await text('chat')).includes('최초 작업을 마쳤어요.') && !(await js<boolean>(`!!${q('revise-text')}`)));
      await shot('restored', 'chat-section');
    }
  } catch (e) {
    record('예외', false, (e as Error).message);
    await shot('error');
  }
  const file = path.join(out, 'result.json');
  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  fs.writeFileSync(file, JSON.stringify([...prev, ...steps], null, 2));
  app.exit(steps.some((x) => !x.ok) ? 1 : 0);
}
