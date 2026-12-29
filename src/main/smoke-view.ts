// 화면 가독성·상태 구분·글자 크기·접기 복원 스모크: scripts/smoke-view.mjs가 앱을 다시 켜며 WF_SMOKE_STEP별로 호출한다.
// Claude는 scripts/fake-claude.js로 대체한다 (유료 실행 없음).
import { app, BrowserWindow, nativeTheme } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowService } from '../core/service.js';

export async function runViewSmoke(win: BrowserWindow, service: WorkflowService) {
  const step = process.env.WF_SMOKE_STEP ?? '';
  const out = process.env.WF_SMOKE_OUT!;
  const repo = process.env.WF_SMOKE_REPO!;
  const steps: { step: string; ok: boolean; note?: string }[] = [];
  const WP = 'WP-T3ST';

  const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (desc: string, cond: string | (() => Promise<boolean>), timeoutMs = 60_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const ok = typeof cond === 'string' ? await js<boolean>(`!!(${cond})`).catch(() => false) : await cond();
      if (ok) return;
      await sleep(250);
    }
    throw new Error(`시간 초과: ${desc}`);
  };
  // 화면 캡처는 시각 검증용이라 기능 검사와 따로 기록한다.
  const visual: { step: string; name: string; ok: boolean; note?: string }[] = [];
  /**
   * 화면 캡처 (본창 또는 별도 창). 제한적으로 재시도하고, 끝내 실패하면 그 캡처만 "미검증"으로 기록하고 기능 검사는 계속한다.
   * 실패를 성공으로 치지 않는다. 원인(예: UnknownVizError)은 확정하지 않는다.
   */
  const shot = async (name: string, w: BrowserWindow = win) => {
    let last = '';
    for (let i = 0; i < 4; i++) {
      if (w.isDestroyed()) {
        last = '창이 닫혔어요';
        break;
      }
      w.webContents.invalidate();
      await sleep(500 * (i + 1));
      try {
        // 테스트용: 캡처 실패 처리를 확인할 때 이름이 일치하는 캡처를 일부러 실패시킨다.
        if (process.env.WF_SMOKE_FORCE_CAPTURE_FAIL && name.includes(process.env.WF_SMOKE_FORCE_CAPTURE_FAIL)) throw new Error('강제 캡처 실패 (테스트)');
        fs.writeFileSync(path.join(out, `${step}-${name}.png`), (await w.webContents.capturePage()).toPNG());
        visual.push({ step, name, ok: true });
        return;
      } catch (e) {
        last = (e as Error).message || String(e);
      }
    }
    visual.push({ step, name, ok: false, note: last });
    console.log(`[view] 캡처 미검증 ${step} ${name} — ${last} (원인 미확정)`);
  };
  const q = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
  /** 같은 CT id가 여러 WP에 있으므로 WP 안에서 찾는다 */
  const qw = (id: string) => `document.querySelector('[data-testid="wp-${WP}"] [data-testid="${id}"]')`;
  const textw = (id: string) => js<string>(`${qw(id)}?.textContent ?? ''`);
  const text = (id: string) => js<string>(`${q(id)}?.textContent ?? ''`);
  const record = (name: string, ok: boolean, note?: string) => {
    steps.push({ step: `${step} ${name}`, ok, note });
    console.log(`[view] ${ok ? 'PASS' : 'FAIL'} ${step} ${name}${note ? ` — ${note}` : ''}`);
  };
  /** 화면 밖으로 잘리거나 겹친 주요 조작이 있는지 (상단 버튼, CT 배지, 하단 버튼) */
  const layoutProblems = () =>
    js<string[]>(`(() => {
      const bad = [];
      const W = document.documentElement.clientWidth;
      for (const b of document.querySelectorAll('.topbar button, .nextbar button, .tree-head button')) {
        const r = b.getBoundingClientRect();
        if (r.right > W + 1 || r.width < 8) bad.push('잘림: ' + b.textContent);
      }
      if (document.documentElement.scrollWidth > W + 1) bad.push('가로 스크롤 발생');
      for (const row of document.querySelectorAll('.ct-row')) {
        const badge = row.querySelector('.badge');
        if (!badge) { bad.push('배지 없음: ' + row.textContent); continue; }
        const rr = row.getBoundingClientRect(), br = badge.getBoundingClientRect(), lr = row.querySelector('.label').getBoundingClientRect();
        if (br.right > rr.right + 1) bad.push('배지 잘림: ' + row.textContent);
        if (lr.right > br.left + 1) bad.push('제목·배지 겹침: ' + row.textContent);
      }
      return bad;
    })()`);

  try {
    await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()));
    if (step === '1') {
      // 상태 만들기: CT-001 커밋 완료(Push 전), CT-002 실행 중, WP-L0NG/CT-001 검토 필요
      await service.openRepo(repo);
      await service.startPackage(WP);
      await service.push(WP);
      await service.start(WP, 'CT-001');
      await waitFor('CT-001 실행·자동 검증 끝', async () => {
        const s = await service.snapshot();
        return !s.running && !s.verifying && s.packages.find((p) => p.id === WP)!.tasks[0].state === 'review' && (await service.changes(WP, 'CT-001')).verify.passed;
      });
      await service.commit(WP, 'CT-001', { reviewed: (await service.changes(WP, 'CT-001')).fingerprint, subject: '', approveOutOfScope: false, approveProtected: false, ackBinary: false, manualChecked: ['함수 이름이 작업 정의와 같다'] });
      service.store.setSession(repo, 'WP-L0NG', 'CT-001', { sessionId: 'smoke-review', branch: 'feat/wp-l0ng', startHead: 'x', runs: 1, lastOutcome: 'success' });
      // team 모드는 Push 후에 다음 CT를 실행한다.
      await service.push(WP);
      await service.start(WP, 'CT-002');
      await js('location.reload()');
      await waitFor('화면', `document.querySelector('.ct-row')`);
      await js(`${qw('ct-CT-001')}.click()`);
      await js(`${q('expand-all')}.click()`);
      await sleep(600);
      const b1 = await textw('badge-CT-001');
      const b2 = await textw('badge-CT-002');
      record('커밋 완료 배지에 Push 상태 구분', /커밋 완료/.test(b1) && /Push 완료/.test(b1), b1);
      record('실행 중 배지 (선택과 별개)', /실행 중/.test(b2) && !(await js<boolean>(`${qw('ct-CT-002')}.classList.contains('sel')`)), b2);
      record('선택 표시는 CT-001', await js<boolean>(`${qw('ct-CT-001')}.classList.contains('sel')`));
      const wp2 = await js<string>(`${q('wp-WP-L0NG')}?.textContent ?? ''`);
      record('검토 필요·대기 배지', /검토 필요/.test(wp2) && /대기/.test(wp2), wp2.slice(0, 80));
      record('진행 수 의미 표시', /커밋 완료 1 \/ 전체 2/.test(await text(`count-${WP}`)), await text(`count-${WP}`));
      record('기본 글자 14px', (await js<string>(`getComputedStyle(document.body).fontSize`)) === '14px');
      record('기본 크기 레이아웃', (await layoutProblems()).length === 0, (await layoutProblems()).join(' / '));
      await shot('states-default');

      // 글자 확대 + 좁은 창
      win.setSize(980, 720);
      await js(`${q('view-toggle')}.click()`);
      for (let i = 0; i < 6; i++) await js(`${q('font-ui')}.querySelectorAll('button')[1].click()`), await sleep(150);
      for (let i = 0; i < 5; i++) await js(`${q('font-code')}.querySelectorAll('button')[1].click()`), await sleep(150);
      await sleep(500);
      const fs1 = await js<string>(`getComputedStyle(document.body).fontSize`);
      const fsTitle = await js<string>(`getComputedStyle(document.querySelector('.wp-title')).fontSize`);
      const fsHash = await js<string>(`getComputedStyle(document.querySelector('.wp-id')).fontSize`);
      record('UI 글자 20px로 확대, 제목·보조 글자도 함께 커짐', fs1 === '20px' && parseFloat(fsTitle) > 20 && fsHash === '18px', `${fs1} / 제목 ${fsTitle} / 코드 ${fsHash}`);
      const probs = await layoutProblems();
      record('확대 + 좁은 창에서 조작 잘림·겹침 없음', probs.length === 0, probs.join(' / '));
      await shot('states-large');

      // 모든 CT를 원래 파일 순서로 표시 (커밋 완료 CT를 따로 묶지 않음). 상세 영역 접기, WP-L0NG 접기
      const order = await js<string[]>(`[...document.querySelectorAll('[data-testid="wp-${WP}"] .ct-row:not(.pr-row) .ct-id')].map((e) => e.textContent)`);
      record('모든 CT를 파일 순서대로 표시 (완료 CT도 같은 목록)', JSON.stringify(order) === JSON.stringify(['CT-001', 'CT-002']) && !(await js<boolean>(`!!document.querySelector('.done-group')`)), order.join(','));
      record('완료 CT 행에 Commit 해시 표시 + WP 완료 수 표시', /[0-9a-f]{7}/.test(await textw('ct-CT-001')) && (await text(`count-${WP}`)).includes('커밋 완료 1 / 전체'));
      await js(`${qw('ct-CT-002')}.click()`);
      await sleep(300);
      await js(`${q('fold-def')}.click()`);
      await sleep(300);
      record('작업 정의 접힘 + 요약 유지', /허용 경로 1/.test(await js<string>(`document.querySelector('[data-section="def"]').textContent`)));
      await js(`[...document.querySelectorAll('.wp-row')].find(r => r.textContent.includes('WP-L0NG')).click()`);
      await sleep(600);
      await shot('collapsed');
    } else if (step === '2') {
      await waitFor('복원된 화면', `document.querySelector('.ct-row.sel')`);
      await sleep(800);
      record('재실행 후 글자 크기 복원', (await js<string>(`getComputedStyle(document.body).fontSize`)) === '20px' && (await js<string>(`getComputedStyle(document.querySelector('.wp-id')).fontSize`)) === '18px');
      record('재실행 후 상세 접힘 복원', await js<boolean>(`document.querySelector('[data-section="def"]').classList.contains('collapsed')`));
      const err = await text('error');
      record('저장된 펼침 목록의 없는 WP는 무시 (오류 없음)', !err && !(await js<boolean>(`!!${q('wp-WP-GONE')}`)), err);
      const b2 = await textw('badge-CT-002');
      record('재실행 후 이전 "실행 중"을 믿지 않음', !/실행 중/.test(b2), b2);
      record('다크 테마', nativeTheme.shouldUseDarkColors);
      await shot('restored-dark');
      await js(`${q('view-toggle')}.click()`);
      await js(`${q('font-ui')}.querySelectorAll('button')[2].click()`);
      await js(`${q('font-code')}.querySelectorAll('button')[2].click()`);
      await sleep(400);
      record('기본 크기로 되돌리기', (await js<string>(`getComputedStyle(document.body).fontSize`)) === '14px');
      await shot('dark-default');
    } else if (step === '3' || step === '4') {
      // 실행 상태 표시 (3: 출력이 계속 오는 실행, 4: 출력이 없는 실행)
      const kinds = new Set<string>();
      service.on('activity', (l: { kind: string }[]) => l.forEach((a) => kinds.add(a.kind)));
      const bar = () => text('activity');
      await waitFor('화면', `document.querySelector('.ct-row')`);
      await js(`${qw('ct-CT-002')}.click()`);
      // 재실행 뒤라 CT-002는 검토 필요 상태 → 같은 세션으로 수정 요청해 다시 실행한다.
      await waitFor('수정 요청 입력', q('revise-text'), 30_000);
      await js(`(() => { const el = ${q('revise-text')}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '사용법 예시를 다시 써줘'); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await waitFor('수정 요청 버튼', `${q('revise')} && !${q('revise')}.disabled`, 30_000);
      record(`${step} 실행 전 상태 표시는 대기`, /대기/.test(await bar()) && (await js<string>(`${q('activity')}.dataset.state`)) === 'idle');
      await js(`${q('revise')}.click()`);
      await waitFor('실행 상태 표시', q('activity-claude'), 30_000);
      await js(`${qw('ct-CT-001')}.click()`);
      await sleep(4500);
      const t = await bar();
      record(`${step} 다른 CT를 보는 동안에도 실행 대상 표시`, /Claude 추가 작업 실행 중/.test(t) && /WP-T3ST \/ CT-002/.test(t) && (await js<boolean>(`${qw('ct-CT-001')}.classList.contains('sel')`)), t);
      const el = await text('activity-elapsed');
      record(`${step} 경과 시간 증가`, /경과 00:0[4-9]/.test(el), el);
      const outText = await text('activity-output');
      if (step === '3') record('3 마지막 출력 시각 표시 (경과와 구분)', /마지막 출력 [0-2]초 전/.test(outText), outText);
      // init 이후 출력이 없으면 마지막 출력 시각이 경과와 따로 늘어나고, 멈춤·실패로 단정하지 않는다.
      else record('4 출력이 없어도 멈춤·실패로 단정하지 않음 (마지막 출력 시각만 늘어남)', /마지막 출력 [3-9]초 전|아직 출력 없음/.test(outText) && !/멈|실패|%/.test(t), outText);
      record(`${step} 진행률 % 표시 없음`, !/%/.test(t));
      record(`${step} 실행 중 CT 배지와 선택은 별개`, /실행 중/.test(await textw('badge-CT-002')) && !(await js<boolean>(`${qw('ct-CT-002')}.classList.contains('sel')`)));
      await shot('running-other-ct');
      if (step === '3') {
        await js(`${q('activity-show-claude')}.click()`);
        await sleep(400);
        record('3 [보기]로 실행 중 CT 선택', await js<boolean>(`${qw('ct-CT-002')}.classList.contains('sel')`));
      }
      await js(`${q('activity-cancel-claude')}.click()`);
      await waitFor('중단 후 대기', `${q('activity')}?.dataset.state === 'idle'`, 30_000);
      await waitFor('CT 상태 갱신', async () => /검토 필요/.test(await textw('badge-CT-002')), 15_000).catch(() => {});
      record(`${step} 중단 버튼 → 실행 상태 해제`, /검토 필요/.test(await textw('badge-CT-002')), await textw('badge-CT-002'));
      if (step === '3') {
        // 검증·Fetch도 실제 작업 상태로 올라오는지, Git 작업끼리 겹치지 않는지
        await js(`${qw('ct-CT-002')}.click()`);
        await waitFor('검증 버튼', `${q('verify-run')} && !${q('verify-run')}.disabled`, 30_000);
        await js(`${q('verify-run')}.click()`);
        await waitFor('검증 끝', `document.body.dataset.verifying !== '1' && ${q('activity')}?.dataset.state === 'idle' && ${q('verify')}?.textContent.includes('실패')`, 60_000);
        record('3 검증 실행이 실행 상태에 표시됨', kinds.has('verify') && !(await js<boolean>(`!!${q('activity-cancel-verify')}`)));
        const both = await Promise.allSettled([service.fetch(), service.fetch()]);
        const rejected = both.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
        record('3 Fetch가 실행 상태에 표시 + Git 작업 겹침 차단', kinds.has('fetch') && /다른 Git 작업/.test(rejected?.reason?.message ?? ''), rejected?.reason?.message);
        record('3 Claude 실행이 실행 상태 이벤트로 전달됨', kinds.has('claude'));
      }
    } else if (step === '5') {
      // 브랜치 변경: 실행 중·미커밋 변경·진행 중 Git 작업이면 차단, 전환 후 계획·선택 다시 읽기
      const BR = 'feat/wp-t3st-math-utils';
      const panelText = () => text('branch-panel');
      const expectReject = async (name: string, re: RegExp) => {
        try {
          await service.switchBranch('main');
          record(name, false, '전환됨');
        } catch (e) {
          record(name, re.test((e as Error).message), (e as Error).message.slice(0, 120));
        }
      };
      await waitFor('화면', `document.querySelector('.ct-row')`);
      await js(`${qw('ct-CT-002')}.click()`);
      // 실행 중 차단
      await waitFor('수정 요청 입력', q('revise-text'), 30_000);
      await js(`(() => { const el = ${q('revise-text')}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '사용법 예시를 다시 써줘'); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await waitFor('수정 요청 버튼', `${q('revise')} && !${q('revise')}.disabled`, 30_000);
      await js(`${q('revise')}.click()`);
      await waitFor('실행 상태', q('activity-claude'), 30_000);
      await waitFor('화면 조작 가능', `document.body.dataset.busy !== '1'`, 15_000);
      await js(`${q('branch-open')}.click()`);
      await waitFor('브랜치 패널', q('branch-blockers'), 15_000);
      record('5 Claude 실행 중이면 전환 차단 (이유 표시)', /Claude가 실행 중/.test(await panelText()) && (await js<boolean>(`${q('branch-switch')}.disabled`)));
      await expectReject('5 실행 중 전환 요청은 서비스에서도 거부', /Claude가 실행 중/);
      await js(`${q('activity-cancel-claude')}.click()`);
      await waitFor('중단', `${q('activity')}?.dataset.state === 'idle'`, 30_000);
      // 미커밋 변경 차단 (파일 목록 표시, 자동 stash 없음)
      fs.writeFileSync(path.join(repo, 'src', 'dirty.ts'), 'export const dirty = 1;\n');
      await js(`[...document.querySelectorAll('[data-testid="branch-panel"] button')].find(b => b.textContent === '다시 확인').click()`);
      await waitFor('dirty 차단', `${q('branch-dirty')}?.textContent.includes('src/dirty.ts')`, 15_000);
      record('5 미커밋 변경이면 파일 목록과 이유를 보여 주고 차단', /미커밋 변경 1개/.test(await panelText()) && /자동 stash/.test(await panelText()) && (await js<boolean>(`${q('branch-switch')}.disabled`)));
      await expectReject('5 미커밋 변경 전환 요청 거부', /src\/dirty\.ts/);
      record('5 차단 후에도 변경 파일 그대로 (stash·폐기 없음)', fs.existsSync(path.join(repo, 'src', 'dirty.ts')));
      await shot('branch-blocked-dirty');
      fs.rmSync(path.join(repo, 'src', 'dirty.ts'));
      // 진행 중 Git 작업 차단 (merge 중 흉내: MERGE_HEAD)
      const head = (await service.snapshot()).head;
      const mergeHead = path.join(repo, '.git', 'MERGE_HEAD');
      fs.writeFileSync(mergeHead, head + '\n');
      await expectReject('5 Merge 진행 중이면 전환 거부', /merge/);
      fs.rmSync(mergeHead);
      // 전환: WP 브랜치 → main (WP-T3ST 계획이 없는 브랜치)
      await js(`[...document.querySelectorAll('[data-testid="branch-panel"] button')].find(b => b.textContent === '다시 확인').click()`);
      await waitFor('차단 해제', `${q('branch-panel')} && !${q('branch-blockers')} && ${q('branch-main')}`, 15_000);
      await js(`${q('branch-main')}.click()`);
      await sleep(200);
      await js(`${q('branch-switch')}.click()`);
      await waitFor('main 전환', `document.body.dataset.branch === 'main'`, 30_000);
      await sleep(500);
      const n = await text('notice');
      record('5 전환 후 현재 브랜치·계획 다시 읽기', (await text('current-branch')).includes('main') && !(await js<boolean>(`!!${q('wp-WP-T3ST')}`)), n);
      record('5 기존 선택이 사라지면 안내', /선택했던 WP-T3ST\/CT-002/.test(n) && /선택을 바꿨어요/.test(n), n);
      record('5 WP 브랜치가 아니면 안내', /어떤 WP의 작업 브랜치도 아니에요/.test(n));
      await shot('switched-main');
      // 다시 WP 브랜치로: CT 상태 다시 계산
      await service.switchBranch(BR);
      await js('location.reload()');
      await waitFor('WP 다시 보임', qw('ct-CT-001'), 30_000);
      record('5 WP 브랜치로 돌아오면 CT 상태 다시 계산', /커밋 완료/.test(await textw('badge-CT-001')) && /검토 필요/.test(await textw('badge-CT-002')));
      // WP 클릭은 화면 탐색일 뿐 브랜치를 바꾸지 않는다
      await js(`[...document.querySelectorAll('.wp-row')].find(r => r.textContent.includes('WP-L0NG')).click()`);
      await sleep(300);
      record('5 WP 클릭만으로 브랜치가 바뀌지 않음', (await service.snapshot()).branch === BR);
    } else if (step === '6') {
      // 로그·Diff 별도 창: 같은 상태 구독, 실행 중복 없음, 읽기 전용, 닫아도 실행 계속, 대상 섞임 없음
      const BR = 'feat/wp-t3st-math-utils';
      const viewerWins = () => BrowserWindow.getAllWindows().filter((w) => w !== win && !w.isDestroyed());
      const vjs = <T>(w: BrowserWindow, code: string): Promise<T> => w.webContents.executeJavaScript(code, true);
      const waitV = async (desc: string, w: BrowserWindow, cond: string, ms = 20_000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          if (await vjs<boolean>(w, `!!(${cond})`).catch(() => false)) return;
          await sleep(250);
        }
        throw new Error(`시간 초과: ${desc}`);
      };
      const vshot = (w: BrowserWindow, name: string) => shot(name, w);
      await waitFor('화면', `document.querySelector('.ct-row')`);
      await js(`${qw('ct-CT-002')}.click()`);
      await waitFor('수정 요청 입력', q('revise-text'), 30_000);
      await js(`(() => { const el = ${q('revise-text')}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '사용법 예시를 다시 써줘'); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await waitFor('수정 요청 버튼', `${q('revise')} && !${q('revise')}.disabled`, 30_000);
      await js(`${q('revise')}.click()`);
      await waitFor('실행 상태', q('activity-claude'), 30_000);
      await waitFor('로그 창 버튼', q('open-log-window'), 15_000);
      await js(`${q('open-log-window')}.click()`);
      await waitFor('로그 창', async () => viewerWins().length === 1);
      const lv = viewerWins()[0];
      await new Promise<void>((r) => (lv.webContents.isLoading() ? lv.webContents.once('did-finish-load', () => r()) : r()));
      await waitV('로그 표시', lv, `document.querySelector('[data-testid="viewer-log"] .line.txt')`);
      const title = lv.getTitle();
      record('6 별도 창에 프로젝트·WP·CT·대상 표시', /실행 로그/.test(title) && /view-repo/.test(title) && /WP-T3ST\/CT-002/.test(title) && /읽기 전용/.test(title), title);
      const n1 = await vjs<number>(lv, `document.querySelectorAll('[data-testid="viewer-log"] .line').length`);
      await sleep(2500);
      const n2 = await vjs<number>(lv, `document.querySelectorAll('[data-testid="viewer-log"] .line').length`);
      const mainLines = await js<number>(`document.querySelectorAll('[data-testid="log"] .line.txt').length`);
      const viewLines = await vjs<number>(lv, `document.querySelectorAll('[data-testid="viewer-log"] .line.txt').length`);
      record('6 별도 창 로그가 실시간으로 늘어남', n2 > n1, `${n1} → ${n2}`);
      record('6 본창과 별도 창 로그 일치 (같은 메인 상태 구독)', Math.abs(mainLines - viewLines) <= 1, `본창 ${mainLines} / 별도 창 ${viewLines}`);
      record('6 별도 창에도 실행 상태 표시', /Claude 추가 작업 실행 중/.test(await vjs<string>(lv, `document.querySelector('[data-testid="activity"]').textContent`)));
      await js(`${q('open-log-window')}.click()`);
      await sleep(800);
      record('6 같은 대상은 창을 하나만 연다', viewerWins().length === 1);
      record('6 실행 프로세스 중복 없음', service.activities.filter((a) => a.kind === 'claude').length === 1);
      const blocked = await vjs<{ ok: boolean; error?: string }>(lv, `window.wf.start('WP-T3ST', 'CT-002')`);
      const blocked2 = await vjs<{ ok: boolean; error?: string }>(lv, `window.wf.cancel()`);
      record('6 별도 창에서 실행·중단 같은 변경 조작 거부', !blocked.ok && !blocked2.ok && /볼 수만/.test(blocked.error ?? ''), blocked.error);
      record('6 별도 창에 변경 조작 버튼 없음', !(await vjs<boolean>(lv, `[...document.querySelectorAll('button')].some(b => /실행|Commit|Push|중단|수정 요청/.test(b.textContent))`)));
      // 글자·테마 설정이 모든 창에 반영
      await js(`${q('view-toggle')}.click()`);
      await js(`${q('font-ui')}.querySelectorAll('button')[1].click()`);
      await sleep(600);
      const vfs = await vjs<string>(lv, `getComputedStyle(document.body).fontSize`);
      await js(`${q('theme-dark')}.click()`);
      await sleep(600);
      record('6 글자·테마 설정이 별도 창에도 반영', vfs === '15px' && (await vjs<boolean>(lv, `matchMedia('(prefers-color-scheme: dark)').matches`)), vfs);
      await vshot(lv, 'log-window-dark');
      await js(`${q('font-ui')}.querySelectorAll('button')[2].click()`);
      await js(`${q('theme-light')}.click()`);
      lv.close();
      await sleep(800);
      record('6 로그 창을 닫아도 실행 계속', service.activities.some((a) => a.kind === 'claude') && /실행 중/.test(await textw('badge-CT-002')));
      // 다시 열기: 새 창이 지금까지의 로그와 실행 상태를 본창과 같게 보여 준다 (실행은 하나 그대로)
      await js(`${q('open-log-window')}.click()`);
      await waitFor('로그 창 다시 열림', async () => viewerWins().length === 1);
      const lv2 = viewerWins()[0];
      await new Promise<void>((r) => (lv2.webContents.isLoading() ? lv2.webContents.once('did-finish-load', () => r()) : r()));
      await waitV('다시 연 창 로그 표시', lv2, `document.querySelector('[data-testid="viewer-log"] .line.txt')`);
      await sleep(500);
      const mainNow = await js<number>(`document.querySelectorAll('[data-testid="log"] .line.txt').length`);
      const viewNow = await vjs<number>(lv2, `document.querySelectorAll('[data-testid="viewer-log"] .line.txt').length`);
      // 다시 연 창의 실행 상태 표시가 그려질 때까지 기다린 뒤 읽는다 (로그 줄보다 늦게 그려질 수 있음)
      await waitV('다시 연 창 실행 상태', lv2, `document.querySelector('[data-testid="activity"]')?.textContent.includes('실행 중')`).catch(() => {});
      const actNow = await vjs<string>(lv2, `document.querySelector('[data-testid="activity"]')?.textContent ?? ''`);
      record(
        '6 로그 창 다시 열기: 본창과 같은 로그·실행 상태, 실행은 하나',
        lv2 !== lv && Math.abs(mainNow - viewNow) <= 1 && viewNow >= mainLines - 1 && /Claude 추가 작업 실행 중/.test(actNow) && service.activities.filter((a) => a.kind === 'claude').length === 1,
        `본창 ${mainNow} / 다시 연 창 ${viewNow} / 새 창 ${lv2 !== lv} / 처음 ${mainLines} / 실행 ${service.activities.filter((a) => a.kind === 'claude').length} / 상태 "${actNow.slice(0, 40)}"`,
      );
      await vshot(lv2, 'log-window-reopened');
      lv2.close();
      await sleep(500);
      await js(`${q('activity-cancel-claude')}.click()`);
      await waitFor('중단', `${q('activity')}?.dataset.state === 'idle'`, 30_000);

      // Diff 창: 검토 중 변경 표시 → 브랜치가 바뀌면 다른 대상 내용을 보여 주지 않음
      fs.writeFileSync(path.join(repo, 'docs', 'README.md'), '# 테스트 저장소\n\nadd(1, 2)\n');
      await js(`[...document.querySelectorAll('button')].find(b => b.textContent === '새로고침').click()`);
      await waitFor('Diff 창 버튼', q('open-diff-window'), 15_000);
      await js(`${q('open-diff-window')}.click()`);
      await waitFor('Diff 창', async () => viewerWins().length === 1);
      const dv = viewerWins()[0];
      await new Promise<void>((r) => (dv.webContents.isLoading() ? dv.webContents.once('did-finish-load', () => r()) : r()));
      await waitV('Diff 표시', dv, `document.querySelector('[data-testid="viewer-diff"] .file')?.textContent.includes('docs/README.md') && document.querySelector('[data-testid="diff"]')`);
      record('6 Diff 창에 검토 중 변경 표시', true, dv.getTitle());
      await vshot(dv, 'diff-window');
      fs.rmSync(path.join(repo, 'docs', 'README.md'));
      execFileSync('git', ['checkout', '--', 'docs/README.md'], { cwd: repo });
      await service.switchBranch('main');
      await js(`[...document.querySelectorAll('button')].find(b => b.textContent === '새로고침').click()`);
      dv.focus();
      await vjs(dv, `document.querySelector('[data-testid="viewer-refresh"]').click()`);
      await waitV('다른 브랜치 안내', dv, `document.querySelector('[data-testid="viewer-blocked"]')`);
      const blockedText = await vjs<string>(dv, `document.querySelector('[data-testid="viewer-blocked"]').textContent`);
      record('6 브랜치가 바뀌면 다른 대상 Diff를 섞지 않고 안내', /현재 브랜치\(main\)/.test(blockedText) && !(await vjs<boolean>(dv, `!!document.querySelector('[data-testid="diff"]')`)), blockedText);
      await service.switchBranch(BR);
      dv.close();
      await sleep(500);
      record('6 별도 창을 모두 닫은 뒤 본창 정상', viewerWins().length === 0 && !win.isDestroyed());
    }
  } catch (e) {
    record('예외', false, (e as Error).message);
    await shot('error');
  }

  const resultFile = path.join(out, 'result.json');
  const prev = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : [];
  fs.writeFileSync(resultFile, JSON.stringify([...prev, ...steps], null, 2), 'utf8');
  const visualFile = path.join(out, 'visual.json');
  const prevV = fs.existsSync(visualFile) ? JSON.parse(fs.readFileSync(visualFile, 'utf8')) : [];
  fs.writeFileSync(visualFile, JSON.stringify([...prevV, ...visual], null, 2), 'utf8');
  app.exit(steps.some((s) => !s.ok) ? 1 : 0);
}
