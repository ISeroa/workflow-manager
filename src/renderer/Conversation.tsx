// 작업 대화: 사용자의 추가 작업 요청과 Claude의 응답을 시간순으로 보여 준다. 도구 호출 등 내부 과정은 실행 로그에만 둔다.
import { useEffect, useRef } from 'react';
import type { ConversationSession, ConversationTurn, RunOutcome } from '../shared/types';

const OUTCOME: Record<RunOutcome, { cls: string; text: string }> = {
  success: { cls: 'done', text: '✓ 완료' },
  error: { cls: 'fail', text: '✕ 실패' },
  cancelled: { cls: 'warn', text: '! 중단됨' },
  timeout: { cls: 'fail', text: '✕ 시간 초과' },
};
const SESSION_LABEL: Record<ConversationSession['status'], string> = { current: '현재 세션', archived: '보관된 이전 세션', closed: '끝난 세션' };
const time = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function Turn({ t, no }: { t: ConversationTurn; no: number }) {
  const what = t.request?.auto ? '한도 초기화 후 자동 재개' : t.kind === 'start' ? '최초 실행' : `추가 작업 ${no}`;
  const status = t.running ? { cls: 'running', text: '◐ 작업 중' } : t.outcome ? OUTCOME[t.outcome] : { cls: 'pending', text: '○ 끝난 기록 없음' };
  return (
    <>
      {t.request?.auto ? (
        <div className="chat-sys" data-testid="chat-auto">— {what} · {time(t.startedAt)} · 같은 세션으로 이어서 실행 —</div>
      ) : t.kind === 'start' ? (
        <div className="chat-sys">— {what} · {time(t.startedAt)} · 작업 정의대로 실행 —</div>
      ) : (
        <div className="chat-msg user" data-testid="chat-user">
          <div className="chat-head"><strong>사용자</strong><span className="faint">{what} · {time(t.startedAt)}</span></div>
          {t.request?.text && <div className="chat-text">{t.request.text}</div>}
          {t.request?.attachedCheck && <div className="muted">＋ 실패 로그 첨부: {t.request.attachedCheck}</div>}
          {!!t.request?.allowPaths.length && <div className="muted">＋ 추가 허용 경로: <span className="mono">{t.request.allowPaths.join(', ')}</span></div>}
          {!t.request && <div className="faint">요청 내용이 기록되지 않은 이전 버전의 실행이에요.</div>}
        </div>
      )}
      <div className="chat-msg claude" data-testid="chat-claude" data-outcome={t.running ? 'running' : (t.outcome ?? 'none')}>
        <div className="chat-head">
          <strong>Claude</strong>
          <span className="faint">{what} 결과{t.endedAt ? ` · ${time(t.endedAt)}` : ''}</span>
          <span className={`badge ${status.cls}`}>{status.text}</span>
        </div>
        {t.running ? (
          <div className="faint">작업하고 있어요. 자세한 과정은 실행 로그에서 볼 수 있어요.</div>
        ) : (
          <>
            {t.message && <div className="err-text chat-text">{t.message}</div>}
            {t.response && t.partial && <div className="faint">끝나기 전에 받은 마지막 응답 (최종 보고 아님)</div>}
            {t.response && <div className="chat-text">{t.response}</div>}
            {!t.response && !t.message && <div className="faint">기록된 응답이 없어요.</div>}
          </>
        )}
      </div>
    </>
  );
}

export function Conversation({ sessions }: { sessions?: ConversationSession[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const last = sessions?.at(-1)?.turns.at(-1);
  const tail = `${last?.id}|${last?.running}|${last?.outcome}`;
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [tail]);
  if (!sessions) return <div className="faint">불러오는 중…</div>;
  if (!sessions.length) return <div className="faint">기록된 대화가 없어요.</div>;
  return (
    <div className="chat" ref={ref} data-testid="chat">
      {sessions.map((s) => {
        let no = 0;
        return (
          <div key={s.sessionId} className="chat-session" data-testid="chat-session" data-status={s.status}>
            {(sessions.length > 1 || s.status !== 'current') && (
              <div className="chat-divider">{SESSION_LABEL[s.status]} <span className="mono">{s.sessionId.slice(0, 8)}</span></div>
            )}
            {s.turns.map((t) => <Turn key={t.id} t={t} no={t.kind === 'followup' && !t.request?.auto ? ++no : 0} />)}
          </div>
        );
      })}
    </div>
  );
}

export function Composer(p: {
  text: string;
  onText: (v: string) => void;
  /** 첨부할 수 있는 실패 로그가 있을 때만 선택을 보여 준다. */
  canAttach: boolean;
  attach: boolean;
  onAttach: (v: boolean) => void;
  /** 지금 보낼 수 없는 이유. 보낼 수 없어도 다음 요청은 미리 쓸 수 있다. */
  blocked?: string;
  onSend: () => void;
}) {
  const ready = !p.blocked && (!!p.text.trim() || (p.canAttach && p.attach));
  return (
    <div className="revise">
      <textarea
        placeholder="추가 작업을 지시하세요 (같은 Claude 세션으로 이어서 실행해요)"
        value={p.text}
        onChange={(e) => p.onText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || !e.ctrlKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (ready && !e.repeat) p.onSend();
        }}
        data-testid="revise-text"
      />
      <div className="revise-actions">
        {p.canAttach && (
          <label className="check">
            <input type="checkbox" checked={p.attach} onChange={(e) => p.onAttach(e.target.checked)} data-testid="attach-log" />
            검증 실패 로그 첨부
          </label>
        )}
        <button className="primary" onClick={p.onSend} disabled={!ready} title="Ctrl+Enter" data-testid="revise">전송</button>
      </div>
      <div className="faint revise-hint" data-testid="revise-hint">{p.blocked ?? 'Ctrl+Enter로 전송, Enter로 줄바꿈'}</div>
    </div>
  );
}
