// 읽기 전용 별도 창: 실행 로그 또는 Diff 하나만 보여 준다.
// 서비스·실행 프로세스는 메인 프로세스에 하나뿐이고, 이 창은 같은 상태를 구독만 한다. 변경 조작 버튼은 두지 않는다.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Activity, ChangesView, RunEventMessage, Snapshot, ViewerKind } from '../shared/types';
import { ActivityBar, applyFonts, CATEGORY_LABEL, DiffView, FILE_STATUS, LogLine, StateBadge } from './App';

const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const samePath = (a: string, b: string) => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

/** 메인 프로세스의 로그 버퍼와 실시간 이벤트를 순번(seq)으로 중복 없이 합친다. */
function useRunLog(wp: string, ct: string): RunEventMessage[] {
  const [events, setEvents] = useState<RunEventMessage[]>([]);
  useEffect(() => {
    let loaded = false;
    const pending: RunEventMessage[] = [];
    const add = (list: RunEventMessage[], m: RunEventMessage) => (m.event.type === 'started' && !m.event.resume ? [m] : [...list, m]);
    const off = window.wf.onRunEvent((m) => {
      if (m.wp !== wp || m.ct !== ct) return;
      if (!loaded) pending.push(m);
      else setEvents((prev) => add(prev, m));
    });
    window.wf.runLog(wp, ct).then((r) => {
      let list = r.ok ? r.data : [];
      const maxSeq = list.length ? list[list.length - 1].seq : 0;
      for (const m of pending) if (m.seq > maxSeq) list = add(list, m);
      loaded = true;
      setEvents(list);
    });
    return off;
  }, [wp, ct]);
  return events;
}

export function Viewer({ kind, root, wp, ct }: { kind: ViewerKind; root: string; wp: string; ct: string }) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [now, setNow] = useState(Date.now());
  const [changes, setChanges] = useState<ChangesView | null>(null);
  const [fileSel, setFileSel] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const events = useRunLog(wp, ct);
  const logRef = useRef<HTMLDivElement>(null);

  // 테마는 nativeTheme로 모든 창에 적용되고, 글자 크기는 설정 변경 알림으로 맞춘다.
  useEffect(() => {
    window.wf.settings().then((r) => r.ok && applyFonts(r.data));
    return window.wf.onSettings(applyFonts);
  }, []);

  const refresh = useCallback(async () => {
    const r = await window.wf.snapshot();
    if (!r.ok) return setError(r.error);
    setError(null);
    setSnap(r.data);
    setActivities(r.data?.activities ?? []);
  }, []);

  // Diff 창으로 돌아오면 변경 목록만 다시 읽고, 본창의 저장소나 브랜치·HEAD가 달라졌을 때만 전체 상태를 읽는다.
  const loadSeq = useRef(0);
  const loadChanges = useCallback(async (onFocus = false) => {
    const seq = ++loadSeq.current;
    const r = await window.wf.changes(wp, ct);
    if (seq !== loadSeq.current) return;
    const s = snapRef.current;
    // 전체 상태를 읽으면 이 조회가 다시 불리므로, 오류가 계속될 때 반복하지 않게 포커스 복귀 때만 확인한다.
    if (onFocus && (!s || !r.ok || r.data.root !== s.root || r.data.branch !== s.branch || r.data.head !== s.head)) refresh();
    if (!r.ok) return setError(r.error);
    if (s && r.data.root !== s.root) return;
    setError(null);
    setChanges(r.data);
    setLoadedAt(Date.now());
    setFileSel((f) => (r.data.files.find((x) => x.path === f) ?? r.data.files.find((x) => f && x.origPath === f) ?? r.data.files[0])?.path ?? null);
  }, [wp, ct, refresh]);
  const snapRef = useRef(snap);
  snapRef.current = snap;
  const diffReady = useRef(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onFocus = () => {
      clearTimeout(timer);
      timer = setTimeout(() => (diffReady.current ? loadChanges(true) : refresh()), 250);
    };
    refresh();
    const offAct = window.wf.onActivity(setActivities);
    const offRun = window.wf.onRunEvent((m) => m.event.type === 'done' && refresh());
    const offVer = window.wf.onVerifyEvent((m) => m.event.type === 'done' && refresh());
    window.addEventListener('focus', onFocus);
    return () => {
      clearTimeout(timer);
      offAct();
      offRun();
      offVer();
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh, loadChanges]);

  // 작업이 시작·끝날 때만 상태를 다시 읽는다 (출력마다 Git을 부르지 않게).
  const actKey = activities.map((a) => a.id).join(',');
  useEffect(() => {
    refresh();
  }, [actKey, refresh]);

  useEffect(() => {
    if (!activities.length) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [activities.length]);

  const sameRepo = !!snap && samePath(snap.root, root);
  const pkg = sameRepo ? snap!.packages.find((p) => p.id === wp) : undefined;
  const task = pkg?.tasks.find((t) => t.id === ct);
  // 다른 대상의 내용을 조용히 섞지 않도록, 이 CT의 브랜치에서 검토 중일 때만 Diff를 보여 준다.
  const diffBlock = useMemo(() => {
    if (!snap) return '불러오는 중…';
    if (!sameRepo) return `본창에서 다른 저장소(${base(snap.root)})를 열어 이 창의 표시를 멈췄어요. 창을 닫고 본창에서 다시 여세요.`;
    if (!pkg || !task) return `현재 브랜치(${snap.branch})의 계획에 ${wp}/${ct}가 없어요.`;
    if (!pkg.isCurrentBranch) return `현재 브랜치(${snap.branch})가 이 CT의 브랜치(${pkg.branch})가 아니라 Diff를 표시하지 않아요.`;
    if (task.state !== 'review' && task.state !== 'running') return `${ct}에 검토할 변경이 없어요.`;
    return null;
  }, [snap, sameRepo, pkg, task, wp, ct]);

  useEffect(() => {
    diffReady.current = kind === 'diff' && !diffBlock;
    if (diffReady.current) loadChanges();
    else {
      loadSeq.current++;
      setChanges(null);
    }
  }, [kind, diffBlock, snap, loadChanges]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [events.length]);

  useEffect(() => {
    document.body.dataset.viewer = kind;
  }, [kind]);

  const title = kind === 'log' ? '실행 로그' : 'Diff';
  const runningHere = activities.some((a) => a.kind === 'claude' && a.wp === wp && a.target === ct);

  return (
    <div className="app viewer" style={{ gridTemplateRows: 'auto auto 1fr' }}>
      <div className="topbar" data-testid="viewer-head">
        <strong>{title}</strong>
        <span className="badge plain">읽기 전용</span>
        <span title={root}>프로젝트 <strong>{base(root)}</strong></span>
        <span data-testid="viewer-target">
          {wp} / {ct}
          {task && <span className="muted"> {task.title}</span>}
        </span>
        {task && <StateBadge t={task} />}
        {snap && <span className="mono muted">⎇ {snap.branch}</span>}
        <span className="spacer" />
        <button onClick={refresh} data-testid="viewer-refresh">새로고침</button>
      </div>
      <div>
        <ActivityBar list={activities} now={now} />
        {error && <div className="banner error"><span className="grow">{error}</span></div>}
      </div>
      <div className="detail">
        {kind === 'log' ? (
          !sameRepo && snap ? (
            <div className="banner warn" data-testid="viewer-blocked"><span className="grow">본창에서 다른 저장소({base(snap.root)})를 열어 이 창의 표시를 멈췄어요.</span></div>
          ) : (
            <div className="section">
              <div className="head">
                <span className="sec-title">Claude 실행 로그</span>
                {runningHere ? <span className="badge running">◐ 실행 중</span> : <span className="faint">이번 앱 실행에서 받은 로그</span>}
                <span className="spacer" />
                <span className="faint">본창을 닫으면 이 창도 닫혀요. 이 창을 닫아도 실행은 계속돼요.</span>
              </div>
              <div className="body">
                <div className="log viewer-log" ref={logRef} data-testid="viewer-log">
                  {events.length === 0 && <div className="line faint">아직 받은 로그가 없어요. 전체 기록은 로그 파일에 있어요.</div>}
                  {events.map((m) => (
                    <LogLine key={m.seq} e={m.event} />
                  ))}
                </div>
              </div>
            </div>
          )
        ) : diffBlock ? (
          <div className="banner warn" data-testid="viewer-blocked"><span className="grow">{diffBlock}</span></div>
        ) : (
          <div className="section" data-testid="viewer-diff">
            <div className="head">
              <span className="sec-title">변경 검토 (Diff)</span>
              {changes && <span className="faint">변경 파일 {changes.files.length}</span>}
              {task?.state === 'running' && <span className="badge running">◐ 실행 중 · 바뀔 수 있어요</span>}
              <span className="spacer" />
              {loadedAt && <span className="faint">{new Date(loadedAt).toLocaleTimeString()} 기준</span>}
            </div>
            {!changes ? (
              <div className="diff-empty">불러오는 중…</div>
            ) : (
              <div className="changes">
                <div className="files">
                  {changes.files.length === 0 && <div className="faint" style={{ padding: 6 }}>변경 없음</div>}
                  {changes.files.map((f) => (
                    <div key={f.path} className={`file ${fileSel === f.path ? 'sel' : ''}`} onClick={() => setFileSel(f.path)}>
                      <span className="st">{FILE_STATUS[f.status]}</span>
                      <span className="name" title={f.path}>{f.path}</span>
                      <span className={`cat cat-${f.category}`}>
                        {f.binary ? '바이너리 ' : ''}
                        {f.extraAllowed ? '추가 허용' : CATEGORY_LABEL[f.category]}
                      </span>
                    </div>
                  ))}
                </div>
                <DiffView file={changes.files.find((f) => f.path === fileSel)} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
