import fs from 'node:fs';
import readline from 'node:readline';
import type { ConversationTurn, RunOutcome, RunRequest } from '../shared/types.js';

/**
 * 작업 대화 이력은 따로 저장하지 않고 세션별 실행 로그(logs/*.ndjson)에서 복원한다.
 * Claude의 출력에는 사용자가 보낸 요청이 없으므로, 실행을 시작할 때 요청 원문만 '# info' 한 줄로 함께 남긴다.
 * 시스템 프롬프트와 앱이 만든 전체 프롬프트는 남기지 않는다.
 */
export interface RunLogInfo {
  /** 로그 폴더는 모든 저장소가 함께 쓰므로 어느 저장소의 실행인지 구분한다 (repoKey) */
  repo: string;
  /** 같은 세션의 추가 작업일 때 사용자가 보낸 내용 */
  request?: RunRequest;
}

export interface SessionLog {
  /** 이 버전부터 기록된 로그에만 있다. */
  repo?: string;
  turns: ConversationTurn[];
}

export const logHeader = (sessionId: string, resume: boolean, info: RunLogInfo) =>
  `# ${new Date().toISOString()} ${resume ? 'resume' : 'start'} ${sessionId}\n# info ${JSON.stringify(info)}\n`;

export const logFooter = (outcome: RunOutcome, code: number | null, message?: string) =>
  `# end ${JSON.stringify({ at: new Date().toISOString(), message })}\n# done ${outcome} code=${code}\n`;

const OUTCOMES = new Set(['success', 'error', 'cancelled', 'timeout']);

function parseJson(s: string): Record<string, any> | undefined {
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? v : undefined;
  } catch {
    return undefined;
  }
}

const cache = new Map<string, { stamp: string; log: SessionLog }>();

/** 로그 파일 하나를 실행(턴) 목록으로 읽는다. 큰 로그도 한 줄씩 읽고, 바뀌지 않은 파일은 다시 읽지 않는다. */
export async function readSessionLog(file: string): Promise<SessionLog | undefined> {
  let stamp: string;
  try {
    const st = await fs.promises.stat(file);
    stamp = `${st.size}:${st.mtimeMs}`;
  } catch {
    return undefined;
  }
  const hit = cache.get(file);
  if (hit?.stamp === stamp) return hit.log;

  const log: SessionLog = { turns: [] };
  let cur: ConversationTurn | undefined;
  let lastText: string | undefined;
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.startsWith('# ')) {
      const head = /^# (\d{4}-\S+) (start|resume) (\S+)$/.exec(line);
      if (head) {
        cur = { id: `${head[3]}:${log.turns.length}`, kind: head[2] === 'start' ? 'start' : 'followup', startedAt: head[1] };
        lastText = undefined;
        log.turns.push(cur);
      } else if (cur && line.startsWith('# info ')) {
        const info = parseJson(line.slice(7));
        if (typeof info?.repo === 'string') log.repo = info.repo;
        const r = info?.request;
        if (r && typeof r === 'object') {
          cur.request = {
            text: typeof r.text === 'string' ? r.text : '',
            attachedCheck: typeof r.attachedCheck === 'string' ? r.attachedCheck : undefined,
            allowPaths: Array.isArray(r.allowPaths) ? r.allowPaths.filter((x: unknown) => typeof x === 'string') : [],
            auto: r.auto === true || undefined,
          };
        }
      } else if (cur && line.startsWith('# end ')) {
        const end = parseJson(line.slice(6));
        if (typeof end?.at === 'string') cur.endedAt = end.at;
        if (typeof end?.message === 'string') cur.message = end.message;
      } else if (cur && line.startsWith('# done ')) {
        const o = line.slice(7).split(' ')[0];
        if (OUTCOMES.has(o)) cur.outcome = o as RunOutcome;
        // 최종 응답이 없으면(중단 등) 실제로 받은 마지막 응답만 보여 준다. 없는 응답은 만들지 않는다.
        if (!cur.response && lastText) {
          cur.response = lastText;
          cur.partial = cur.outcome !== 'success' || undefined;
        }
        cur = undefined;
      }
      continue;
    }
    if (!cur || line[0] !== '{') continue;
    // 도구 결과(파일 내용 포함)는 크고 대화에 필요 없으므로 해석하지 않는다.
    if (!line.includes('"type":"result"') && !line.includes('"type":"assistant"')) continue;
    const m = parseJson(line);
    if (m?.type === 'assistant') {
      const text = (Array.isArray(m.message?.content) ? m.message.content : [])
        .filter((c: any) => c?.type === 'text' && typeof c.text === 'string' && c.text.trim())
        .map((c: any) => c.text)
        .join('\n');
      if (text) lastText = text;
    } else if (m?.type === 'result') {
      const text = typeof m.result === 'string' && m.result.trim() ? m.result : undefined;
      if (m.is_error) cur.message = text;
      else cur.response = text;
      if (typeof m.num_turns === 'number') cur.numTurns = m.num_turns;
      if (typeof m.total_cost_usd === 'number') cur.costUsd = m.total_cost_usd;
    }
  }
  // 끝난 기록이 없는 실행(실행 중이거나 앱이 도중에 종료됨)
  if (cur && !cur.response && lastText) {
    cur.response = lastText;
    cur.partial = true;
  }
  cache.set(file, { stamp, log });
  return log;
}
