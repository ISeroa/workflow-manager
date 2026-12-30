// 새 WP 설계: Codex와 대화 → 초안 미리 보기·수정 → 새 브랜치에 등록. 등록 전에는 저장소에 아무것도 쓰지 않는다.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CodexStatus, DesignCheck, DesignDraft, DesignEdit, DesignMessage, DesignSummary, IpcResult } from '../shared/types';

const time = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
/** 보내지 않은 요청. 화면을 옮겨도 남도록 초안별로 둔다. */
const unsent: Record<string, string> = {};
/** 저장하지 않은 직접 수정과 WP ID·브랜치 변경. 마찬가지로 초안별로 두고, 저장하거나 취소하면 지운다. */
const unsaved: Record<string, { file: string; edit: string | null; fields: { wp?: string; branch?: string; base?: string } }> = {};
/** 마지막으로 보던 초안 */
let lastOpen: string | undefined;
const FILE_ORDER = (n: string) => (n === 'package.yaml' ? 0 : n.startsWith('tasks/') ? 1 : n === 'execution-guide.md' ? 2 : 3);

function Message({ m }: { m: DesignMessage }) {
  if (m.role === 'note') return <div className={m.error ? 'err-text' : 'chat-sys'} data-testid={m.error ? 'design-error' : 'design-note'}>{m.error ? '✕ ' : '— '}{m.text}</div>;
  return (
    <div className={`chat-msg ${m.role === 'user' ? 'user' : 'claude'}`} data-testid={`design-${m.role}`}>
      <div className="chat-head">
        <strong>{m.role === 'user' ? '사용자' : 'Codex'}</strong>
        <span className="faint">{time(m.at)}</span>
        {m.planned && <span className="badge done">✓ 초안 갱신</span>}
      </div>
      <div className="chat-text">{m.text}</div>
    </div>
  );
}

export function DesignPanel(p: {
  /** 저장소 상태가 바뀌면 달라지는 값. 등록 전 검사를 다시 한다. */
  repoState: unknown;
  /** 다른 작업이 없어 등록할 수 있음 */
  idle: boolean;
  onRegister: (id: string, expected: { rev: number; baseHash: string }) => Promise<void>;
  onClose: () => void;
}) {
  const [codex, setCodex] = useState<CodexStatus | null>(null);
  const [list, setList] = useState<DesignSummary[]>([]);
  const [draft, setDraft] = useState<DesignDraft | null>(null);
  const [check, setCheck] = useState<DesignCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [file, setFile] = useState('package.yaml');
  const [edit, setEdit] = useState<string | null>(null);
  const [fields, setFields] = useState<{ wp?: string; branch?: string; base?: string }>({});
  const [working, setWorking] = useState(false);
  const chatRef = useRef<HTMLDivElement>(null);
  const id = draft?.id;
  const idRef = useRef(id);
  idRef.current = id;

  const call = useCallback(async <T,>(r: Promise<IpcResult<T>>): Promise<T | undefined> => {
    const x = await r;
    if (x.ok) return x.data;
    setError(x.error);
    return undefined;
  }, []);
  const reloadList = useCallback(async () => {
    const l = await call(window.wf.designList());
    if (l) setList(l);
    return l;
  }, [call]);
  const checkCodex = useCallback(async () => {
    setCodex(null);
    setCodex((await call(window.wf.codexStatus())) ?? null);
  }, [call]);

  const show = useCallback((d: DesignDraft | undefined) => {
    if (!d) return;
    setDraft(d);
    setText(unsent[d.id] ?? '');
    const u = unsaved[d.id];
    setEdit(u?.edit ?? null);
    setFields(u?.fields ?? {});
    setCheck(null);
    setFile(u?.file ?? 'package.yaml');
    lastOpen = d.id;
    setError(null);
  }, []);
  const open = useCallback(async (x: string) => show(await call(window.wf.designOpen(x))), [call, show]);

  useEffect(() => {
    void checkCodex();
    // 보던 초안을, 없으면 마지막으로 고친 초안을 바로 연다.
    void reloadList().then((l) => l?.[0] && open((l.find((d) => d.id === lastOpen) ?? l[0]).id));
  }, [checkCodex, reloadList, open]);

  useEffect(
    () =>
      window.wf.onDesignChange((x) => {
        void reloadList();
        if (x !== idRef.current) return;
        void window.wf.designOpen(x).then((r) => {
          if (r.ok && idRef.current === x) setDraft(r.data);
        });
      }),
    [reloadList],
  );

  // 초안이나 저장소 상태가 바뀌면 등록할 수 있는지 다시 확인한다. 늦게 온 이전 결과는 버린다.
  const { rev, running } = draft ?? {};
  const hasPlan = !!draft?.files['package.yaml'];
  useEffect(() => {
    if (!id || !hasPlan || running) return;
    let live = true;
    void window.wf.designCheck(id).then((r) => {
      if (!live) return;
      if (r.ok) setCheck(r.data);
      else {
        setCheck(null);
        setError(r.error);
      }
    });
    return () => {
      live = false;
    };
  }, [id, rev, running, hasPlan, p.repoState]);

  useEffect(() => {
    chatRef.current?.scrollTo({ top: chatRef.current.scrollHeight });
  }, [draft?.messages.length, draft?.partial, id]);

  useEffect(() => {
    if (!id) return;
    if (edit !== null || Object.keys(fields).length) unsaved[id] = { file, edit, fields };
    else delete unsaved[id];
  }, [id, file, edit, fields]);

  const act = async (fn: () => Promise<unknown>) => {
    setWorking(true);
    setError(null);
    try {
      await fn();
    } finally {
      setWorking(false);
    }
  };
  const create = () =>
    act(async () => {
      show(await call(window.wf.designCreate()));
      await reloadList();
    });
  const send = () =>
    act(async () => {
      const d = await call(window.wf.designSend(id!, text));
      if (!d) return;
      setDraft(d);
      setText('');
      delete unsent[d.id];
    });
  const save = (e: Omit<DesignEdit, 'rev'>) =>
    act(async () => {
      const d = await call(window.wf.designEdit(id!, { ...e, rev: draft!.rev }));
      if (!d) return;
      setDraft(d);
      setEdit(null);
      setFields({});
    });
  const remove = () =>
    act(async () => {
      if (!window.confirm(`${draft!.wp} 초안과 대화를 앱에서 지울까요? 되돌릴 수 없어요.`)) return;
      if ((await call(window.wf.designDelete(id!))) === undefined) return;
      delete unsaved[id!];
      delete unsent[id!];
      setDraft(null);
      setEdit(null);
      setFields({});
      await reloadList();
    });

  const names = Object.keys(draft?.files ?? {}).sort((a, b) => FILE_ORDER(a) - FILE_ORDER(b) || a.localeCompare(b));
  const shown = names.includes(file) ? file : names[0];
  const fieldValue = (k: 'wp' | 'branch' | 'base') => fields[k] ?? draft![k];
  const fieldsDirty = !!draft && (['wp', 'branch', 'base'] as const).some((k) => fields[k] !== undefined && fields[k] !== draft[k]);
  const fresh = check && check.rev === rev ? check : null;
  const locked = working || !!running;
  const why = running
    ? 'Codex가 응답하는 중이에요.'
    : fieldsDirty || edit !== null
      ? '고친 내용을 먼저 저장하거나 취소하세요.'
      : !fresh
        ? '확인하는 중…'
        : fresh.errors.length
          ? '초안의 문제를 먼저 고치세요.'
          : fresh.blockers.length
            ? '저장소 상태를 먼저 정리하세요.'
            : !p.idle
              ? '진행 중인 작업이 끝난 뒤 등록할 수 있어요.'
              : undefined;

  return (
    <div className="design" data-testid="design" data-running={running ? '1' : undefined}>
      <div className="row">
        <h2 style={{ margin: 0 }}>새 WP 설계</h2>
        <span className={codex?.loggedIn === false ? 'err-text' : 'faint'} data-testid="codex-status" title={codex?.exe}>
          {!codex ? 'Codex 확인 중…' : codex.loggedIn ? ['Codex 연결됨', codex.account, codex.model].filter(Boolean).join(' · ') : (codex.error ?? 'Codex에 로그인되어 있지 않아요.')}
        </span>
        {codex && (!codex.loggedIn || codex.modelError) && (
          <>
            {!codex.loggedIn && codex.exe && !codex.error && (
              <button className="small" onClick={() => act(async () => {
                const r = await call(window.wf.fix({ kind: 'login', tool: 'codex' }));
                if (r && !r.ok) setError(r.message);
              })}>
                Codex 로그인
              </button>
            )}
            <button className="small" onClick={checkCodex} data-testid="codex-recheck">다시 확인</button>
          </>
        )}
        <span className="spacer" />
        {list.length > 0 && (
          <select value={id ?? ''} onChange={(e) => void open(e.target.value)} disabled={working} aria-label="초안 선택" data-testid="design-list">
            {!id && <option value="">초안 선택</option>}
            {list.map((d) => (
              <option key={d.id} value={d.id}>{`${d.wp} ${d.title}${d.running ? ' (응답 중)' : ''}`}</option>
            ))}
          </select>
        )}
        <button onClick={create} disabled={working} data-testid="design-new">새 초안</button>
        {draft && <button onClick={remove} disabled={locked}>초안 삭제</button>}
        <button onClick={p.onClose} data-testid="design-close">닫기</button>
      </div>
      {codex?.modelError && <div className="err-text" data-testid="codex-model-error">✕ {codex.modelError}</div>}
      {error && <div className="err-text pre" data-testid="design-panel-error">✕ {error}</div>}

      {!draft ? (
        <div className="faint">Codex와 목표·범위·완료 기준을 정해 WP 계획을 만들어요. 초안은 등록할 때까지 앱에만 보관해요. [새 초안]으로 시작하세요.</div>
      ) : (
        <>
          <div className="section">
            <div className="body">
              <div className="chat" ref={chatRef} data-testid="design-chat">
                {!draft.messages.length && <div className="faint">무엇을 만들지, 어디까지 할지 적어 보내세요. Codex는 저장소를 읽기만 하고 수정하지 않아요.</div>}
                {draft.messages.map((m, i) => <Message key={i} m={m} />)}
                {running && (
                  <div className="chat-msg claude" data-testid="design-live">
                    <div className="chat-head"><strong>Codex</strong><span className="badge running">◐ 응답 중</span></div>
                    {draft.partial && <div className="chat-text">{draft.partial}</div>}
                    <div className="faint">{draft.activity}</div>
                  </div>
                )}
                {draft.interrupted && <div className="err-text" data-testid="design-interrupted">! 응답을 받기 전에 앱이 꺼졌어요. 다시 보내면 이어서 진행해요.</div>}
              </div>
              <div className="revise">
                <textarea
                  placeholder="목표·범위·완료 기준이나 고칠 점을 적으세요"
                  value={text}
                  onChange={(e) => {
                    setText(e.target.value);
                    unsent[draft.id] = e.target.value;
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' || !e.ctrlKey || e.nativeEvent.isComposing || e.repeat) return;
                    e.preventDefault();
                    if (!locked && edit === null && !fieldsDirty && text.trim()) void send();
                  }}
                  data-testid="design-text"
                />
                <div className="revise-actions">
                  {running ? (
                    <button onClick={() => act(() => call(window.wf.designCancel(draft.id)))} disabled={working} data-testid="design-cancel">응답 취소</button>
                  ) : (
                    <button className="primary" onClick={send} disabled={locked || !text.trim() || edit !== null || fieldsDirty} title="Ctrl+Enter" data-testid="design-send">전송</button>
                  )}
                </div>
                <div className="faint revise-hint">{edit !== null || fieldsDirty ? '고친 내용을 저장하거나 취소한 뒤 보낼 수 있어요.' : 'Ctrl+Enter로 전송, Enter로 줄바꿈'}</div>
              </div>
            </div>
          </div>

          {hasPlan && (
            <div className="section" data-testid="design-preview">
              <div className="body">
                <h3 style={{ marginTop: 0 }}>계획 미리 보기</h3>
                <div className="design-fields">
                  <label>WP ID<input type="text" className="mono" value={fieldValue('wp')} onChange={(e) => setFields({ ...fields, wp: e.target.value })} disabled={locked || edit !== null} data-testid="design-wp" /></label>
                  <label>새 작업 브랜치<input type="text" className="mono" value={fieldValue('branch')} onChange={(e) => setFields({ ...fields, branch: e.target.value })} disabled={locked || edit !== null} data-testid="design-branch" /></label>
                  <label>
                    기준 브랜치
                    <select className="mono" value={fieldValue('base')} onChange={(e) => setFields({ ...fields, base: e.target.value })} disabled={locked || edit !== null} data-testid="design-base">
                      {[...new Set([fieldValue('base'), ...(check?.bases ?? [])])].map((b) => <option key={b}>{b}</option>)}
                    </select>
                  </label>
                  {fieldsDirty && (
                    <span className="row">
                      <button className="primary" onClick={() => save(fields)} disabled={locked} data-testid="design-fields-save">저장</button>
                      <button onClick={() => setFields({})}>취소</button>
                    </span>
                  )}
                </div>
                <div className="row" role="tablist" style={{ margin: '0.6rem 0' }}>
                  {names.map((n) => (
                    <button key={n} role="tab" aria-selected={n === shown} className={`small mono ${n === shown ? 'primary' : ''}`} style={{ marginLeft: 0 }} onClick={() => setFile(n)} disabled={edit !== null} data-testid={`design-file-${n}`}>
                      {n}
                    </button>
                  ))}
                  <span className="spacer" />
                  {edit === null ? (
                    <button onClick={() => (setFile(shown), setEdit(draft.files[shown]))} disabled={locked || fieldsDirty} data-testid="design-edit">직접 수정</button>
                  ) : (
                    <>
                      <button className="primary" onClick={() => save({ file: { name: shown, text: edit } })} disabled={locked} data-testid="design-edit-save">저장</button>
                      <button onClick={() => setEdit(null)}>취소</button>
                    </>
                  )}
                </div>
                {edit === null ? (
                  <pre className="design-file" data-testid="design-content">{draft.files[shown]}</pre>
                ) : (
                  <textarea className="design-file" value={edit} onChange={(e) => setEdit(e.target.value)} spellCheck={false} data-testid="design-edit-text" />
                )}

                <h3>새 브랜치에 WP 등록</h3>
                {draft.attempt && (
                  <div className="err-text pre" data-testid="design-attempt">
                    {`! 지난 등록 실패 (${time(draft.attempt.at)}): ${draft.attempt.error}\n`}
                    {draft.attempt.created
                      ? `${draft.attempt.branch} 브랜치는 ${draft.attempt.base}(${draft.attempt.baseHash.slice(0, 7)})에서 만들어졌고 WP 파일은 기록하지 않았어요.`
                      : `${draft.attempt.branch} 브랜치는 만들어지지 않았어요.`}
                  </div>
                )}
                {fresh && (
                  <div data-testid="design-check">
                    {fresh.errors.map((x) => <div key={x} className="err-text">✕ {x}</div>)}
                    {fresh.blockers.map((x) => <div key={x} className="err-text">✕ {x}</div>)}
                    {fresh.warnings.map((x) => <div key={x} className="faint">! {x}</div>)}
                    {fresh.baseHash && (
                      <div data-testid="design-target">
                        {fresh.retry ? '지난번에 만든 브랜치에 이어서 등록: ' : ''}
                        <span className="mono">{fresh.baseRef} ({fresh.baseHash.slice(0, 7)})</span> → <span className="mono">⎇ {draft.branch}</span> → <span className="mono">.workflow/changes/{draft.wp}/</span>
                      </div>
                    )}
                  </div>
                )}
                <div className="row" style={{ marginTop: '0.5rem' }}>
                  <span className="faint">{why ?? '새 로컬 브랜치를 만들어 전환하고 WP 파일을 기록해요. Commit과 Push는 하지 않아요.'}</span>
                  <span className="spacer" />
                  <button
                    className="primary"
                    onClick={() => act(() => p.onRegister(draft.id, { rev: fresh!.rev, baseHash: fresh!.baseHash! }))}
                    disabled={!!why || working || !fresh?.baseHash}
                    data-testid="design-register"
                  >
                    새 브랜치에 WP 등록
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
