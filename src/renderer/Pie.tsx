import { useCallback, useEffect, useRef, useState } from 'react';
import { pieSides, type GuideItemView, type IpcResult, type ModelUsage, type PieModel, type PieReady, type PieRunView, type UsageWindow } from '../shared/types';

const MODELS: PieModel[] = ['claude', 'codex'];
const NAME: Record<PieModel, string> = { claude: 'Claude', codex: 'Codex' };
const NET = { standalone: '단독 실행 (Standalone)', listen_server: 'Listen Server', dedicated_server: 'Dedicated Server' };

function clock(v: number | string): string {
  const d = new Date(v);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}월 ${d.getDate()}일 ${hm}`;
}

const windowText = (w: UsageWindow) =>
  w.expired
    ? `${w.label} 확인 불가 · 초기화 시각이 지났어요`
    : `${w.label} ${w.remaining === undefined ? '남은 비율 확인 불가' : `${w.remaining}% 남음`} · ${w.resetsAt === undefined ? '초기화 시각 확인 불가' : `${clock(w.resetsAt)} 초기화`}${w.at === undefined ? '' : ` · ${clock(w.at)}에 확인한 값`}`;

const LOGIN = { in: '로그인됨', out: '로그인 필요', unknown: '로그인 확인 불가' };
const STATE = { now: { cls: 'done', text: '최신 값' }, last: { cls: 'warn', text: '마지막 확인 값' }, none: { cls: 'pending', text: '확인 불가' } };

function Usage({ u }: { u: ModelUsage | undefined }) {
  if (!u) return <div className="faint">사용량 조회 중…</div>;
  return (
    <div>
      <div className="row">
        <span className="muted">{LOGIN[u.login]}{u.account ? ` · ${u.account}` : ''}</span>
        {u.limited && <span className="badge fail">한도 도달</span>}
        <span className={`badge ${STATE[u.state].cls}`}>{STATE[u.state].text}</span>
      </div>
      {u.windows.map((w) => <div key={w.label}>{windowText(w)}</div>)}
      {!u.windows.length && u.login !== 'out' && <div>남은 사용량 확인 불가</div>}
      {u.at !== undefined && u.windows.length > 0 && (
        <div className="faint">{clock(u.at)} {u.source === 'event' ? '이 앱의 Claude 실행 중 관찰' : '조회'}</div>
      )}
      {u.note && <div className="faint">{u.note}</div>}
    </div>
  );
}

const unwrap = async <T,>(p: Promise<IpcResult<T>>, fallback: (error: string) => T): Promise<T> => {
  const r = await p;
  return r.ok ? r.data : fallback(r.error);
};

/** 실행 전 확인 창. 열거나 새로고침해도 모델 요청은 보내지 않고, [PIE 실행]을 눌러야 시작한다. */
export function PieDialog(p: { wp: string; step: string; index: number; item: GuideItemView; onClose: () => void }) {
  const spec = p.item.pie!;
  const [usage, setUsage] = useState<Partial<Record<PieModel, ModelUsage>>>({});
  const [ready, setReady] = useState<PieReady | null>(null);
  const [model, setModel] = useState<PieModel | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  const load = useCallback(() => {
    const n = ++seq.current;
    setUsage({});
    setReady(null);
    setError('');
    for (const m of MODELS) {
      void unwrap(window.wf.modelUsage(m), (note): ModelUsage => ({ model: m, login: 'unknown', state: 'none', limited: false, windows: [], note })).then((u) => n === seq.current && setUsage((prev) => ({ ...prev, [m]: u })));
    }
    void unwrap(window.wf.pieCheck(p.wp, p.step, p.index), (reason): PieReady => ({ ready: false, reason })).then((r) => n === seq.current && setReady(r));
  }, [p.wp, p.step, p.index]);

  useEffect(() => {
    load();
    box.current?.focus();
  }, [load]);

  const chosen = model ? usage[model] : undefined;
  const start = async () => {
    if (!model) return;
    setStarting(true);
    setError('');
    const r = await window.wf.pieStart(p.wp, p.step, p.index, model);
    setStarting(false);
    if (r.ok) p.onClose();
    else setError(r.error);
  };

  return (
    <div className="modal-back">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="pie-title" tabIndex={-1} ref={box} onKeyDown={(e) => e.key === 'Escape' && !starting && p.onClose()} data-testid="pie-dialog">
        <h2 id="pie-title">PIE 대신 맡기기</h2>
        <div data-testid="pie-config">
          <div><span className="muted">맵</span> <span className="mono">{spec.map}</span></div>
          <div><span className="muted">PIE 모드</span> {NET[spec.netMode]}{spec.clients ? ` + Client ${spec.clients}` : ''} ({pieSides(spec).join(', ')})</div>
          <div className="muted">재현 절차</div>
          <ol>{spec.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
          <div className="muted">확인할 조건</div>
          <ul>{spec.expect.map((e) => <li key={e.id}><span className="badge plain">{e.on}</span> {e.text}</li>)}</ul>
        </div>
        {p.item.restartEditor && <div className="warn-text">이 항목은 에디터를 닫고 빌드한 뒤 다시 열어야 해요. 앱이 대신하지 않으니 먼저 마치세요.</div>}
        <div data-testid="pie-ready" className={ready && !ready.ready ? 'warn-text' : 'muted'}>
          {!ready ? '에디터 확인 중…' : ready.ready ? '✓ 이 저장소의 에디터가 준비됐어요. 실행하면 대상 맵이 열려요.' : `! ${ready.reason}`}
        </div>
        <fieldset className="pie-models">
          <legend>실행할 모델</legend>
          {MODELS.map((m) => (
            <label key={m} className={model === m ? 'sel' : ''} data-testid={`pie-usage-${m}`}>
              <input type="radio" name="pie-model" checked={model === m} disabled={starting || usage[m]?.login === 'out'} onChange={() => setModel(m)} data-testid={`pie-model-${m}`} />
              <div><strong>{NAME[m]}</strong><Usage u={usage[m]} /></div>
            </label>
          ))}
        </fieldset>
        {chosen?.limited && <div className="warn-text">한도에 도달한 모델이라 실행이 바로 실패할 수 있어요.</div>}
        {chosen && !chosen.limited && chosen.state !== 'now' && <div className="warn-text">지금 남은 사용량을 확인하지 못했어요. 실행 여부는 직접 정하세요.</div>}
        {error && <div className="err-text" data-testid="pie-error">{error}</div>}
        <div className="row">
          <button onClick={load} disabled={starting} data-testid="pie-refresh">새로고침</button>
          <span className="spacer" />
          <button onClick={p.onClose} disabled={starting} data-testid="pie-close">닫기</button>
          <button className="primary" onClick={start} disabled={starting || !chosen || chosen.login === 'out' || !ready?.ready} data-testid="pie-start">
            {starting ? '시작하는 중…' : 'PIE 실행'}
          </button>
        </div>
      </div>
    </div>
  );
}

const RESULT = {
  running: { cls: 'running', text: '◐ 실행 중' },
  pass: { cls: 'done', text: '✓ 통과' },
  fail: { cls: 'fail', text: '✕ 실패' },
  unknown: { cls: 'warn', text: '? 확인 불가' },
  cancelled: { cls: 'plain', text: '취소' },
};

/** 항목 아래에 보여 줄 마지막 위임 결과. 확인 체크는 바꾸지 않는다. */
export function PieResult(p: { wp: string; step: string; index: number; run: PieRunView; onCancel: () => void }) {
  const { run } = p;
  const [shots, setShots] = useState<Record<string, string>>({});
  const id = `${p.step}-${p.index}`;
  const show = async (e: string) => {
    const r = await window.wf.pieCapture(p.wp, p.step, p.index, e);
    setShots((prev) => ({ ...prev, [e]: r.ok ? r.data : '' }));
  };
  return (
    <div className="pie-result" data-testid={`pie-result-${id}`} data-status={run.status}>
      <div className="row">
        <span className={`badge ${RESULT[run.status].cls}`} data-testid={`pie-status-${id}`}>{RESULT[run.status].text}</span>
        <span>{NAME[run.model]}</span>
        <span className="faint">{clock(run.finishedAt ?? run.startedAt)}</span>
        {run.status === 'running' && <button className="small danger" onClick={p.onCancel} data-testid={`pie-cancel-${id}`}>취소</button>}
      </div>
      {run.stale && <div className="warn-text">! 실행한 뒤 안내나 관련 작업이 바뀌었어요. 지금 내용의 결과가 아니에요.</div>}
      {run.summary && <div>{run.summary}</div>}
      {run.reason && <div className="warn-text" data-testid={`pie-reason-${id}`}>{run.reason}</div>}
      {run.cleanup && <div className="err-text" data-testid={`pie-cleanup-${id}`}>{run.cleanup}</div>}
      {run.conditions.length > 0 && (
        <ul>
          {run.conditions.map((c) => (
            <li key={c.id}>
              <span className={`badge ${RESULT[c.result].cls}`}>{RESULT[c.result].text}</span> <span className="badge plain">{c.on}</span> {c.text}
              {c.observed && <div>관찰: {c.observed}{c.evidence.length > 0 && <span className="faint"> (근거 {c.evidence.join(', ')})</span>}</div>}
              {c.reason && <div className="faint">{c.reason}</div>}
            </li>
          ))}
        </ul>
      )}
      {run.evidence.length > 0 && (
        <details data-testid={`pie-evidence-${id}`}>
          <summary>수행한 절차와 근거 {run.evidence.length}개</summary>
          <ol>
            {run.evidence.map((e) => (
              <li key={e.id}>
                <span className="faint">{e.id} · {clock(e.at)}</span> {e.label}{!e.ok && <span className="err-text"> · 실패</span>}{e.met === false && <span className="warn-text"> · 조건 불일치</span>}
                {e.detail && <div className="mono pie-detail">{e.detail}</div>}
                {e.capture && !shots[e.id] && <button className="small" onClick={() => show(e.id)} data-testid={`pie-shot-${e.id}`}>캡처 보기</button>}
                {shots[e.id] === '' && <span className="faint"> 캡처 파일을 읽지 못했어요.</span>}
                {shots[e.id] && <img src={shots[e.id]} alt={`${e.label} 캡처`} />}
              </li>
            ))}
          </ol>
        </details>
      )}
      {run.status !== 'running' && <div className="faint">참고용 결과예요. 확인 체크는 직접 하세요.</div>}
    </div>
  );
}
