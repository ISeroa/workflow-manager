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

  // 화면이 체크마다 전체 상태(snapshot)와 변경 목록(changes)을 몇 번 다시 읽는지 센다 (IPC 처리기가 이 서비스 메서드를 부른다).
  const calls = { snapshot: 0, changes: 0 };
  for (const k of ['snapshot', 'changes'] as const) {
    const s = service as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const orig = s[k].bind(service);
    s[k] = (...a) => (calls[k]++, orig(...a));
  }
  /** 체크박스를 누르고 cond가 될 때까지 기다린 뒤, 그 사이 전체 갱신·변경 목록 조회 횟수를 돌려준다. */
  const clickCounted = async (id: string, desc: string, cond: string) => {
    // 앱 시작 시 PR 확인 등 체크와 무관한 갱신이 끝날 때까지 기다린 뒤 센다 (1초 동안 새 호출 없음, 최대 10초).
    const t0 = Date.now();
    for (let prev = -1; Date.now() - t0 < 10_000; ) {
      const now = calls.snapshot + calls.changes;
      if (now === prev && !(await js<boolean>(`!!document.querySelector('[data-testid="pr-checking"]')`).catch(() => false))) break;
      prev = now;
      await sleep(1000);
    }
    calls.snapshot = 0;
    calls.changes = 0;
    await js(`${q(id)}.click()`);
    await waitFor(desc, cond);
    await sleep(1200); // 늦게 오는 갱신까지 센다
    return { ...calls };
  };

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
      record('접혀도 미확인 항목 수와 진행 차단 이유 표시', (await text('guide-status-E01')).includes('미확인 2/2') && (await text('guide-block-E01')).includes('CT-002 실행, Push와 PR 생성'), await text('guide-block-E01'));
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
      let n = await clickCounted('guide-check-E01-0', '첫 항목 체크', `${q('guide-check-E01-0')}?.checked && ${q('guide-status-E01')}?.textContent.includes('미확인 1/2')`);
      record('중간 체크: 전체 갱신 없이 그 카드의 체크·남은 항목 수만 갱신', n.snapshot === 0 && n.changes === 0, JSON.stringify(n));
      record('일부만 확인하면 여전히 막힘', !(await js<boolean>(`!!${q('run')}`)) && (await text('guide-status-E01')).includes('미확인 1/2'));
      // 확인이 끝나면 E01 차단은 풀리고, team 모드 순서에 따라 CT-001 Push가 먼저 표시된다.
      n = await clickCounted('guide-check-E01-1', 'Push 버튼', `${q('push-next')} && !${q('push-next')}.disabled`);
      record('카드 완료: 전체 갱신 1번', n.snapshot === 1, JSON.stringify(n));
      record('모두 확인 → 미확인 표시 사라지고 Push 버튼 표시', !(await js<boolean>(`!!${q('guide-pending')}`)) && (await js<boolean>(`!!${q('push-next')} && !${q('push-next')}.disabled`)));
      // 완료 취소: CT-001 화면의 완료된 E01 카드에서 체크를 해제하면 전체 갱신 1번으로 차단이 다시 반영된다.
      await js(`${q('ct-CT-001')}?.click()`);
      await waitFor('CT-001 E01 카드', `${q('guide-check-E01-1')}?.checked && !${q('guide-check-E01-1')}.disabled`);
      n = await clickCounted('guide-check-E01-1', '완료 취소 반영', `${q('guide-pending')} && ${q('guide-status-E01')}?.textContent.includes('미확인 1/2')`);
      record('완료 취소: 전체 갱신 1번 + 미확인 안내·차단 다시 표시', n.snapshot === 1 && !(await js<boolean>(`!!${q('push-next')} && !${q('push-next')}.disabled`)), JSON.stringify(n));
      n = await clickCounted('guide-check-E01-1', '다시 완료', `!${q('guide-pending')} && ${q('guide-status-E01')}?.textContent.includes('확인 완료')`);
      record('다시 완료: 전체 갱신 1번', n.snapshot === 1, JSON.stringify(n));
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
      record(
        'PR 준비 화면에 E02 표시 + Push·PR 생성 막힘',
        (await js<boolean>(`!${q('push-next')} && (!${q('push-top')} || ${q('push-top')}.disabled) && (!${q('pr-create')} || ${q('pr-create')}.disabled)`)) && next.includes('E02'),
        next.slice(0, 100),
      );
      await js(`${q('guide-check-E02-0')}.click()`);
      await waitFor('E02 확인 완료', `${q('guide-status-E02')}?.textContent.includes('확인 완료')`);
      await waitFor('PR 화면 다시 그림', MANUAL);
      record('에디터 확인 체크가 verify.manual 체크를 지우지 않음', await js<boolean>(`${MANUAL}.checked`));
      await waitFor('Push 가능', `${q('push-next')} && !${q('push-next')}.disabled`, 30_000);
      record('E02 확인 → Push 버튼 활성 (자동 Push 없음)', await js<boolean>(`!!${q('push-next')} && !${q('push-next')}.disabled`));
      await shot('e02-pr');
    } else if (step === '5') {
      await js(`${q(`pr-${WP}`)}?.click()`);
      await waitFor('PR 준비 화면', `document.querySelector('.title-row h1')?.textContent.includes('PR 준비')`);
      const MANUAL = q('manual-README 미리보기에서 예시가 보기 좋게 표시된다');
      await waitFor('사람 확인 항목', MANUAL);
      await js(`${MANUAL}.click()`);
      await waitFor('PR 생성 가능', `${q('pr-create')} && !${q('pr-create')}.disabled`, 30_000);
      record('E02 확인·Push·통합 검증 후 PR 생성 버튼 활성 (자동 생성 없음)', JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE!, 'utf8')).prs.length === 0);
    } else if (step === '4') {
      // before_commit: CT-001 — Commit 준비 단계에서 안내 표시, 마지막 확인 시 변경 목록 새로고침, Commit 영역으로 이동 (자동 Commit 없음)
      await js(`${q('ct-CT-001')}?.click()`);
      await waitFor('E01 카드', `${q(card('E01'))}?.dataset.open === 'true'`);
      await waitFor('에셋 감지 영역', q('guide-assets-E01'));
      await waitFor('DA_Test 감지', q('guide-asset-Content/LB/Data/DA_Test.uasset'));
      const c = await text(card('E01'));
      record('CT-001 Commit 준비 단계에 before_commit 안내 표시 (시점·대상·감지 에셋·상태)', c.includes('CT-001 Commit 전') && c.includes('/Game/LB/Data/DA_Test') && c.includes('DA_Test.uasset') && c.includes('추가'), c.slice(0, 160));
      await waitFor('blockers', q('blockers'));
      record(
        '미확인이면 Commit 버튼 비활성 + Commit 차단 이유에 E01',
        (await js<boolean>(`!${q('commit')} || ${q('commit')}.disabled`)) && (await text('blockers')).includes('E01'),
        (await text('blockers')).slice(0, 120),
      );
      record('미확인이면 [변경 검토하고 Commit] 버튼 없음', !(await js<boolean>(`!!${q('guide-go-commit-E01')}`)));
      let n = await clickCounted('guide-check-E01-0', '첫 항목 체크', `${q('guide-check-E01-0')}?.checked && ${q('guide-status-E01')}?.textContent.includes('미확인 1/2')`);
      record('[before_commit] 중간 체크: 전체 갱신·변경 목록 조회 없음', n.snapshot === 0 && n.changes === 0, JSON.stringify(n));
      // 에디터에서 맵을 저장한 상황: 마지막 항목 확인 시 Git 변경 목록을 다시 읽어 카드에 보여야 한다
      fs.writeFileSync(path.join(repo, 'Content', 'LB', 'L_Test.umap'), Buffer.from([0, 9, 8, 7]));
      n = await clickCounted('guide-check-E01-1', 'E01 확인 완료', `${q('guide-status-E01')}?.textContent.includes('확인 완료')`);
      record('[before_commit] 카드 완료: 전체 갱신 1번 + 변경 목록 다시 읽음', n.snapshot === 1 && n.changes >= 1, JSON.stringify(n));
      await waitFor('맵 감지', q('guide-asset-Content/LB/L_Test.umap'), 15_000).catch(() => undefined);
      record('마지막 항목 확인 → 변경 목록 자동 새로고침 (새로 저장한 .umap 표시)', await js<boolean>(`!!${q('guide-asset-Content/LB/L_Test.umap')}`), await text('guide-assets-E01'));
      record('확인 완료 후 Commit 차단 이유에서 E01 사라짐', !(await js<boolean>(`(${q('blockers')}?.textContent ?? '').includes('E01')`)), await text('blockers'));
      await waitFor('이동 버튼', q('guide-go-commit-E01'));
      await js(`window.scrollTo(0, 0); document.querySelector('.main, main')?.scrollTo?.(0, 0)`);
      await js(`${q('guide-go-commit-E01')}.click()`);
      await sleep(1200);
      const inView = await js<boolean>(`(() => { const r = ${q('commit-area')}?.getBoundingClientRect(); return !!r && r.top < window.innerHeight && r.bottom > 0; })()`);
      record('[변경 검토하고 Commit] → 기존 Commit 영역으로 이동 (제목 입력에 포커스)', inView && (await js<boolean>(`document.activeElement === ${q('subject')}`)));
      const ackBinary = await js<boolean>(`[...document.querySelectorAll('[data-testid="commit-area"] label')].some((l) => l.textContent.includes('바이너리'))`);
      record('바이너리 확인 체크는 그대로 요구', ackBinary);
      record('자동 Commit 없음 (CT-001은 여전히 검토 단계)', (await js<string>('document.body.dataset.phase')) === 'review');
      await shot('before-commit');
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
