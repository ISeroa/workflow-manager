import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { DesignDraft, DesignEdit, DesignMessage, DesignSummary } from '../shared/types.js';
import { CodexCancelled, CodexClient } from './codex.js';
import { DESIGN_SCHEMA, DraftStore, filesDigest, isDraftFile, packageFields, parseAnswer, partialMessage, pieCount, planToFiles, setPackageField, workflowAt, type DesignBase, type DraftRecord } from './drafts.js';
import { repoKey } from './personal.js';
import type { Workflow } from './workflow.js';

/** 헷갈리는 글자(0·O·1·I)를 뺀 WP ID 네 자리 */
function newWpId(used: Set<string>): string {
  const pick = (chars: string) => chars[crypto.randomInt(chars.length)];
  for (;;) {
    const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const D = '23456789';
    const id = `WP-${pick(L)}${pick(D)}${pick(L)}${pick(D)}`;
    if (!used.has(id)) return id;
  }
}

/**
 * 설계 세션 지침. 저장소 내용을 붙여 넣지 않고 어디를 읽을지만 알려 준다.
 * 위키는 저장소 옆의 "<저장소>-wiki" 폴더(LB → LB-wiki)에 있으면 계획 작성 기준 경로를 직접 알려 준다.
 */
function instructions(root: string, wf: Workflow, d: DraftRecord, unreal: boolean): string {
  const wiki = path.join(path.dirname(root), `${path.basename(root)}-wiki`);
  const authoring = path.join(wiki, 'workflow', 'workflow-task-authoring.md');
  const lines = [
    '너는 Workflow Manager 앱 안에서 사용자와 함께 Work Package(WP) 계획을 설계한다. 코드를 구현하지 않고 파일을 수정하지 않는다 (읽기 전용 세션).',
    '',
    '## 진행 방법',
    '- 사용자와 목표, 범위(제외할 것 포함), 완료 기준을 먼저 정한다. 결과를 바꾸는 결정이 비어 있으면 짧게 묻고 plan은 null로 둔다.',
    '- 충분히 정해졌으면 plan에 전체 초안을 넣는다. 수정 요청에도 바뀐 부분만이 아니라 전체 plan을 다시 넣는다. 대화만 했으면 plan은 null이다.',
    '- message는 사용자에게 보이는 한국어 답변이다. plan 내용을 그대로 반복하지 말고 결정한 점, 확인 필요한 점만 쓴다.',
    '- 확인하지 못한 심볼·경로·에셋은 추측하지 말고 message에 확인 필요로 적는다.',
    '',
    '## 읽을 것 (필요한 것만)',
    '- 저장소 지침(AGENTS.md, CLAUDE.md 등)과 그 지침이 가리키는 문서 색인에서 시작해 관련 문서만 읽는다.',
    ...(fs.existsSync(authoring) ? [`- 계획 작성 기준: ${authoring} 을 먼저 읽고 따른다. 관련 설계 문서는 ${path.join(wiki, 'README.md')} 색인에서 찾는다.`] : []),
    "- 저장소 안의 코드·지침·.workflow는 요청에 적힌 '설계 기준' Commit의 내용으로 확인한다. 작업 트리나 로컬 브랜치는 다른 버전일 수 있다. Git에 올리지 않은 지침 파일(AGENTS.md, CLAUDE.md 등)은 기준 Commit에 없으면 작업 트리의 파일을 읽는다.",
    '- .workflow/project.yaml과 이번 목표와 관련된 기존 WP만 읽는다. 전체 저장소, 과거 실행 로그, 관련 없는 WP는 읽지 않는다.',
    '- 코드는 심볼 검색으로 필요한 범위만 확인한다.',
    '',
    '## plan 규칙',
    `- WP ID는 ${d.wp}, 기준 브랜치는 ${d.base}로 앱이 정한다. CT 번호는 tasks 순서대로 CT-001, CT-002…가 된다.`,
    '- branch는 저장소의 브랜치 규칙을 따르는 새 이름 <type>/<scope-or-feature> (소문자·숫자·하이픈).',
    `- verify의 use에는 project.yaml commands에 등록된 이름만 쓴다: ${Object.keys(wf.project.commands).join(', ') || '(등록된 명령 없음)'}. 명령을 새로 쓰지 않는다. 사람이 볼 항목은 manual. use의 name은 표시 이름이다.`,
    '- description은 무엇을 만드는지, 유지할 구조, 후속 범위를 한 줄씩 쓴다. goal은 심볼·시그니처·동작 규칙·금지만, done_when은 Diff로 판정할 조건 3~5개.',
    `- CT는 독립적으로 빌드되는 최소 변경으로 나눈다. allow는 수정할 파일을 저장소 상대 경로로 정확히 쓴다. 보호 경로는 넣지 않는다: ${wf.project.protected.join(', ') || '(없음)'}, .workflow/**`,
    '- context는 해당 CT에 직접 필요한 파일만. 저장소 지침, 위키, 이 계획의 가이드는 넣지 않는다.',
    '- editor_guide의 gate: before_commit(기본, ct 필수), after(ct 필수, Commit 뒤에만 가능한 확인), before_pr(PR 직전에만 가능한 확인, ct는 null). target·action·expected를 구체적으로 쓴다.',
    '- items의 pie는 앱이 PIE를 대신 실행할 때 쓰는 설정이다. 사용자가 요청했을 때만 새로 넣고, 지금 초안에 있는 pie는 빼 달라는 요청이 없으면 그대로 옮긴다. 그 밖에는 null. 확인하지 못한 맵·Input Action 경로로 만들지 않는다. 서버와 클라이언트를 함께 띄우면 inputs를 쓸 수 없다.',
    unreal ? '- Unreal 프로젝트이므로 editor_guide가 하나 이상 필요하다. 저장소 지침이 PR 전 최종 확인을 요구하면 before_pr 단계도 넣는다.' : '- 에디터에서 할 일이 없으면 editor_guide는 빈 목록이다.',
    '- execution_guide는 사람이 읽는 Markdown: 목표와 범위, 설계 근거(문서명), 실행 순서, 확인할 것, 제외 범위. 위키 원문을 복사하지 않는다.',
    ...(wf.project.prTitle?.style === 'conventional' ? [`- pr_type은 ${wf.project.prTitle.types.join('|')} 중 하나${wf.project.prTitle.requireScope ? ', pr_scope는 필수' : ''}.`] : ['- pr_type·pr_scope는 저장소 규칙이 없으면 null.']),
    '',
    '## 기존 WP (제목만, 필요한 것만 읽기)',
    ...wf.packages.map((p) => `- ${p.id} ${p.title}`),
  ];
  return lines.join('\n');
}

/** 새 브랜치를 만들 Commit을 알려 준다. 처음이거나 기준이 바뀌었을 때만 요청 앞에 붙인다. */
function baseNote(b: DesignBase, changed: boolean): string {
  return [
    `[설계 기준] ${b.ref} (Commit ${b.hash}). 새 작업 브랜치를 이 Commit에서 만든다.`,
    b.here
      ? '지금 작업 트리가 이 Commit과 같으므로 파일을 그대로 읽어도 된다.'
      : `지금 작업 트리와 로컬 브랜치는 이 Commit과 다르다. 저장소 안의 파일은 작업 트리에서 읽지 말고 git show ${b.hash}:<경로>, git grep -n <패턴> ${b.hash} -- <경로>, git ls-tree -r --name-only ${b.hash} -- <경로>로 확인한다. 기준 Commit에 없는 지침 파일과 저장소 밖의 위키는 파일로 읽는다.`,
    ...(changed ? ['이전 요청 때와 기준이 달라졌다. 이미 확인한 심볼과 경로를 이 기준에서 다시 확인한다.'] : []),
  ].join('\n');
}

const fence = (files: Record<string, string>) => Object.entries(files).map(([n, t]) => `### ${n}\n~~~\n${t.trimEnd()}\n~~~`).join('\n');

/** 앱 안의 WP 설계 대화와 초안. 'change'(초안 id)로 화면에 바뀐 것을 알린다. 저장소에는 아무것도 쓰지 않는다. */
export class DesignManager extends EventEmitter {
  readonly store: DraftStore;
  readonly codex = new CodexClient();
  private running = new Map<string, { abort: AbortController; title: string; partial: string; activity: string }>();
  private emitTimer = new Map<string, NodeJS.Timeout>();

  constructor(storeDir: string) {
    super();
    this.store = new DraftStore(path.join(storeDir, 'drafts'));
  }

  /** 응답을 기다리는 설계의 제목 (앱을 닫기 전에 알리는 데 쓴다) */
  get runningTitles(): string[] {
    return [...this.running.values()].map((r) => r.title);
  }

  isRunning(id: string) {
    return this.running.has(id);
  }

  private changed(id: string) {
    clearTimeout(this.emitTimer.get(id));
    this.emitTimer.delete(id);
    this.emit('change', id);
  }

  /** 스트리밍 중에는 화면 갱신을 0.15초에 한 번으로 줄인다. */
  private changedSoon(id: string) {
    if (!this.emitTimer.has(id)) this.emitTimer.set(id, setTimeout(() => this.changed(id), 150));
  }

  list(root: string): DesignSummary[] {
    return this.store.list(root).map((d) => {
      const f = packageFields(d.files);
      return { id: d.id, wp: f.wp || d.wp, title: this.title(d), updatedAt: d.updatedAt, running: this.running.has(d.id), hasPlan: !!d.files['package.yaml'] };
    });
  }

  private title(d: DraftRecord): string {
    return packageFields(d.files).title || d.messages.find((m) => m.role === 'user')?.text.split('\n')[0].slice(0, 60) || '새 설계';
  }

  view(root: string, id: string): DesignDraft {
    const d = this.store.get(root, id);
    const run = this.running.get(id);
    const f = packageFields(d.files);
    return {
      id,
      title: this.title(d),
      rev: d.rev,
      wp: f.wp || d.wp,
      branch: f.branch,
      base: f.base || d.base,
      messages: this.store.isUnsaved(id)
        ? [...d.messages, { role: 'note', error: true, at: d.updatedAt, text: '이 응답을 파일에 저장하지 못해 앱을 끄면 사라져요. 디스크 공간과 백신을 확인한 뒤 초안을 다시 열면 저장을 다시 시도해요.' }]
        : d.messages,
      files: d.files,
      running: !!run,
      partial: run?.partial || undefined,
      activity: run?.activity || undefined,
      interrupted: (d.pending && !run) || undefined,
      attempt: d.attempt,
    };
  }

  create(root: string, wf: Workflow, used: Set<string>): DesignDraft {
    const now = new Date().toISOString();
    const d: DraftRecord = { id: crypto.randomUUID(), repo: repoKey(root), createdAt: now, updatedAt: now, rev: 0, wp: newWpId(used), base: wf.project.base, messages: [], files: {} };
    this.store.save(d);
    return this.view(root, d.id);
  }

  remove(root: string, id: string) {
    this.running.get(id)?.abort.abort();
    this.store.remove(root, id);
  }

  private requireStopped(id: string) {
    if (this.running.has(id)) throw new Error('Codex가 응답하는 중이에요. 끝나거나 취소한 뒤 다시 시도하세요.');
  }

  edit(root: string, id: string, e: DesignEdit): DesignDraft {
    this.requireStopped(id);
    const d = this.store.get(root, id);
    if (d.rev !== e.rev) throw new Error('그 사이 초안이 바뀌었어요. 최신 내용을 확인한 뒤 다시 고치세요.');
    let files = d.files;
    if (e.file) {
      if (!isDraftFile(e.file.name) || !(e.file.name in files)) throw new Error(`고칠 수 없는 파일이에요: ${e.file.name}`);
      files = { ...files, [e.file.name]: e.file.text.replace(/\r\n/g, '\n') };
    }
    if (files['package.yaml']) {
      if (e.wp !== undefined) files = setPackageField(files, 'id', e.wp.trim());
      if (e.branch !== undefined) files = setPackageField(files, 'branch', e.branch.trim());
      if (e.base !== undefined) files = setPackageField(files, 'base', e.base.trim());
    }
    this.store.save({ ...d, files, wp: e.wp?.trim() || d.wp, base: e.base?.trim() || d.base, rev: d.rev + 1 });
    this.changed(id);
    return this.view(root, id);
  }

  cancel(id: string) {
    const run = this.running.get(id);
    if (!run) throw new Error('진행 중인 Codex 요청이 없어요.');
    run.abort.abort();
    run.activity = '취소하는 중';
    this.changed(id);
  }

  /** 설계 요청을 보낸다. 접수되면 바로 돌아오고, 응답은 'change'로 알린다. findBase는 등록할 때와 같은 기준을 찾는다. */
  send(root: string, id: string, text: string, unreal: boolean, findBase: () => Promise<DesignBase>): DesignDraft {
    this.requireStopped(id);
    const msg = text.trim();
    if (!msg) throw new Error('설계할 내용을 입력하세요.');
    const at = () => new Date().toISOString();
    let d = this.store.get(root, id);
    const before = d.messages;
    d = this.store.save({ ...d, messages: [...before, { role: 'user', text: msg, at: at() }], pending: true });
    const run = { abort: new AbortController(), title: this.title(d), partial: '', activity: 'Codex에 연결하는 중' };
    this.running.set(id, run);

    /** 응답을 기다리는 동안 저장된 초안을 다시 읽어 마무리한다. 지운 초안은 되살리지 않는다. */
    const finish = (patch: (cur: DraftRecord) => Partial<DraftRecord>, add: () => Omit<DesignMessage, 'at'>[]) => {
      this.running.delete(id);
      if (this.store.exists(id)) {
        let cur = d; // 응답 중에는 고칠 수 없으므로, 파일을 잠시 읽지 못해도 보낼 때의 내용이 최신이다.
        try {
          cur = this.store.get(root, id);
        } catch {
          /* 보낼 때의 내용을 쓴다 */
        }
        const next = patch(cur);
        this.store.saveOrKeep({ ...cur, ...next, pending: undefined, messages: [...cur.messages, ...add().map((m) => ({ ...m, at: at() }))] });
      }
      this.changed(id);
    };

    const notes: Omit<DesignMessage, 'at'>[] = [];
    let base: DesignBase;
    const request = async () => {
      base = await findBase();
      const wf = await workflowAt(root, base.hash);
      return this.codex.turn({
        threadId: d.threadId,
        cwd: root,
        instructions: instructions(root, wf, { ...d, wp: packageFields(d.files).wp || d.wp, base: packageFields(d.files).base || d.base }, unreal),
        schema: DESIGN_SCHEMA,
        signal: run.abort.signal,
        text: (fresh) => {
          const known = fresh ? undefined : d.knownBase;
          const same = known && known.ref === base.ref && known.hash === base.hash && known.here === base.here;
          const parts: string[] = same ? [] : [baseNote(base, !!known && known.hash !== base.hash)];
          // 새 스레드인데 앞선 대화가 있으면(스레드 기록을 잃음) 최근 대화만 간추려 알려 준다.
          if (fresh && before.length) {
            parts.push(`이전 설계 대화의 최근 내용이다:\n${before.slice(-6).map((m) => `[${m.role === 'user' ? '사용자' : m.role === 'codex' ? 'Codex' : '앱'}] ${m.text.slice(0, 1500)}`).join('\n')}`);
          }
          // Codex가 만든 그대로면 다시 보내지 않는다.
          if (Object.keys(d.files).length && (fresh || filesDigest(d.files) !== d.knownFiles)) parts.push(`지금 앱에 있는 초안이다 (사용자가 직접 고친 내용 포함). 이 내용을 기준으로 이어가라.\n${fence(d.files)}`);
          return [...parts, msg].join('\n\n');
        },
        onThread: (threadId, lost) => {
          d = { ...d, threadId };
          if (lost) notes.push({ role: 'note', text: '이전 Codex 대화 기록을 찾지 못해, 저장해 둔 초안으로 새 대화를 시작했어요.' });
          try {
            const cur = this.store.get(root, id);
            if (cur.threadId !== threadId) this.store.save({ ...cur, threadId });
          } catch {
            /* 지운 초안 */
          }
          run.activity = '저장소를 확인하는 중';
          this.changedSoon(id);
        },
        onText: (raw) => {
          run.partial = partialMessage(raw);
          this.changedSoon(id);
        },
        onActivity: (label) => {
          run.activity = label;
          this.changedSoon(id);
        },
      });
    };
    request()
      .then(
        (raw) => {
          const a = parseAnswer(raw);
          if (a.bad) notes.push({ role: 'note', text: '응답을 WP 초안 형식으로 읽지 못해 초안은 그대로 뒀어요. 다시 요청하세요.' });
          finish(
            (cur) => {
              if (!a.plan) return { knownFiles: filesDigest(cur.files), knownBase: base };
              const f = packageFields(cur.files);
              const files = planToFiles(a.plan, f.wp || cur.wp, f.base || cur.base);
              const lost = pieCount(cur.files) - pieCount(files);
              if (lost > 0) notes.push({ role: 'note', error: true, text: `새 초안에서 PIE 실행 설정(pie) ${lost}개가 빠졌어요. 필요하면 다시 넣어 달라고 요청하거나 editor-guide.yaml에 직접 적으세요.` });
              return { files, knownFiles: filesDigest(files), knownBase: base, rev: cur.rev + 1 };
            },
            () => [{ role: 'codex', text: a.message, planned: !!a.plan || undefined }, ...notes],
          );
        },
      )
      .catch((e: Error) => {
        const partial: Omit<DesignMessage, 'at'>[] = run.partial ? [{ role: 'codex', text: `${run.partial}\n…(여기까지 받음)` }] : [];
        finish(() => ({}), () => [...partial, ...notes, { role: 'note', error: !(e instanceof CodexCancelled) || undefined, text: `${e.message} 초안과 대화는 그대로 있어요.` }]);
      });
    this.changed(id);
    return this.view(root, id);
  }

  dispose() {
    this.codex.dispose();
  }
}
