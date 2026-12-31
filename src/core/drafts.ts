import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import type { DesignMessage, DraftAttempt } from '../shared/types.js';
import { gitOk } from './git.js';
import { makeClassifier, normalizePath } from './guard.js';
import { repoKey } from './personal.js';
import { EDITOR_GUIDE_FILE, loadWorkflow, type PackageDef, type Workflow } from './workflow.js';

/** Codex가 돌려주는 WP 초안. WP ID·base·CT 번호·안내 번호는 앱이 정한다. */
export interface PlanVerify {
  kind: 'use' | 'manual';
  name: string | null;
  value: string;
}
/** editor-guide.yaml item의 pie. 쓰지 않는 값은 null */
export interface PlanPie {
  map: string;
  net_mode: string;
  clients: number | null;
  inputs: { id: string; action: string; value: { x: number | null; y: number | null; z: number | null } | null; hold_ms: number | null }[];
  steps: string[];
  expect: { on: string; text: string }[];
}
export interface Plan {
  title: string;
  description: string;
  branch: string;
  pr_type: string | null;
  pr_scope: string | null;
  verify: PlanVerify[];
  tasks: { title: string; goal: string; done_when: string[]; allow: string[]; context: string[]; verify: PlanVerify[] }[];
  editor_guide: {
    gate: 'before_commit' | 'after' | 'before_pr';
    ct: string | null;
    title: string;
    items: { target: string | null; action: string; expected: string; restart_editor: boolean; pie?: PlanPie | null }[];
  }[];
  execution_guide: string;
}

type Schema = Record<string, unknown>;
export const str: Schema = { type: 'string' };
export const nullable = (t: string): Schema => ({ type: [t, 'null'] });
export const list = (items: Schema): Schema => ({ type: 'array', items });
export const obj = (properties: Record<string, Schema>): Schema => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const orNull = (s: Schema): Schema => ({ anyOf: [{ type: 'null' }, s] });
const pie = obj({
  map: str,
  net_mode: { type: 'string', enum: ['standalone', 'listen_server', 'dedicated_server'] },
  clients: nullable('integer'),
  inputs: list(obj({ id: str, action: str, value: orNull(obj({ x: nullable('number'), y: nullable('number'), z: nullable('number') })), hold_ms: nullable('number') })),
  steps: list(str),
  expect: list(obj({ on: str, text: str })),
});
const verify = list(obj({ kind: { type: 'string', enum: ['use', 'manual'] }, name: nullable('string'), value: str }));

/** 설계 응답 형식. message를 먼저 두어 스트리밍 중에도 대화 내용을 보여 준다. */
export const DESIGN_SCHEMA: Schema = obj({
  message: str,
  plan: {
    anyOf: [
      { type: 'null' },
      obj({
        title: str,
        description: str,
        branch: str,
        pr_type: nullable('string'),
        pr_scope: nullable('string'),
        verify,
        tasks: list(obj({ title: str, goal: str, done_when: list(str), allow: list(str), context: list(str), verify })),
        editor_guide: list(
          obj({
            gate: { type: 'string', enum: ['before_commit', 'after', 'before_pr'] },
            ct: nullable('string'),
            title: str,
            items: list(obj({ target: nullable('string'), action: str, expected: str, restart_editor: { type: 'boolean' }, pie: orNull(pie) })),
          }),
        ),
        execution_guide: str,
      }),
    ],
  },
});

/** 아직 다 오지 않은 응답 JSON에서 지금까지의 message를 꺼낸다. JSON이 아니면(중간 설명 등) 그대로 쓴다. */
export function partialMessage(raw: string): string {
  if (!raw.trimStart().startsWith('{')) return raw;
  const m = raw.match(/^\s*\{\s*"message"\s*:\s*"((?:[^"\\]|\\(?:u[0-9a-fA-F]{4}|[^u]))*)/);
  if (!m) return '';
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return '';
  }
}

/** 최종 응답. 형식이 다르면 대화 내용만 살린다. */
export function parseAnswer(raw: string): { message: string; plan?: Plan; bad?: boolean } {
  let message = raw;
  try {
    const o = JSON.parse(raw) as { message?: unknown; plan?: Plan | null };
    if (typeof o.message !== 'string') return { message: raw, bad: true };
    message = o.message;
    const p = o.plan;
    if (!p) return { message: o.message };
    if (!Array.isArray(p.tasks) || !Array.isArray(p.verify) || !Array.isArray(p.editor_guide)) return { message: o.message, bad: true };
    planToFiles(p, 'WP-AAAA', 'main'); // 안쪽 항목이 빠졌으면 여기서 오류가 난다.
    return { message: o.message, plan: p };
  } catch {
    return { message, bad: true };
  }
}

const PACKAGE = 'package.yaml';
const FILE_NAME = /^(package\.yaml|execution-guide\.md|editor-guide\.yaml|tasks\/CT-\d{3}\.yaml)$/;
export const isDraftFile = (p: string) => FILE_NAME.test(p);
const ctId = (i: number) => `CT-${String(i + 1).padStart(3, '0')}`;
const yaml = (o: unknown) => YAML.stringify(o, { lineWidth: 0 });
const toVerify = (v: PlanVerify[]) => v.map((x) => (x.kind === 'manual' ? { manual: x.value } : { ...(x.name ? { name: x.name } : {}), use: x.value }));

const filled = (o: object) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
const toPie = (p: PlanPie) => ({
  map: p.map,
  net_mode: p.net_mode,
  ...(p.clients ? { clients: p.clients } : {}),
  ...(p.inputs?.length ? { inputs: p.inputs.map((i) => filled({ ...i, value: i.value && Object.keys(filled(i.value)).length ? filled(i.value) : null })) } : {}),
  steps: p.steps,
  expect: p.expect.map((e) => ({ on: e.on, text: e.text })),
});

/** 초안을 .workflow/changes/<WP-ID>/ 아래 파일 내용으로 바꾼다. */
export function planToFiles(p: Plan, wp: string, base: string): Record<string, string> {
  const files: Record<string, string> = {
    [PACKAGE]: yaml({
      id: wp,
      title: p.title,
      branch: p.branch,
      base,
      ...(p.pr_type ? { pr_type: p.pr_type } : {}),
      ...(p.pr_scope ? { pr_scope: p.pr_scope } : {}),
      description: p.description,
      verify: toVerify(p.verify),
    }),
  };
  p.tasks.forEach((t, i) => {
    files[`tasks/${ctId(i)}.yaml`] = yaml({ id: ctId(i), title: t.title, goal: t.goal, done_when: t.done_when, allow: t.allow, context: t.context, verify: toVerify(t.verify) });
  });
  if (p.execution_guide.trim()) files['execution-guide.md'] = `${p.execution_guide.trim()}\n`;
  if (p.editor_guide.length) {
    files[EDITOR_GUIDE_FILE] = yaml({
      steps: p.editor_guide.map((s, i) => ({
        id: `E${String(i + 1).padStart(2, '0')}`,
        ...(s.gate === 'before_pr' ? { before: 'PR' } : { [s.gate]: s.ct ?? '' }),
        title: s.title,
        items: s.items.map((it) => ({ ...(it.target ? { target: it.target } : {}), action: it.action, expected: it.expected, ...(it.restart_editor ? { restart_editor: true } : {}), ...(it.pie ? { pie: toPie(it.pie) } : {}) })),
      })),
    });
  }
  return files;
}

const parse = (text: string | undefined): Record<string, unknown> => {
  try {
    const o = YAML.parse(text ?? '');
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
};

/** 에디터 안내에 있는 PIE 실행 설정 수 */
export function pieCount(files: Record<string, string>): number {
  const { steps } = parse(files[EDITOR_GUIDE_FILE]);
  return (Array.isArray(steps) ? steps : []).flatMap((s) => (Array.isArray(s?.items) ? s.items : [])).filter((i) => i?.pie).length;
}

/** package.yaml에서 등록에 쓰는 값. 읽을 수 없으면 빈 문자열. */
export function packageFields(files: Record<string, string>): { wp: string; branch: string; base: string; title: string } {
  const o = parse(files[PACKAGE]);
  const s = (k: string) => (typeof o[k] === 'string' ? (o[k] as string).trim() : '');
  return { wp: s('id'), branch: s('branch'), base: s('base'), title: s('title') };
}

/** package.yaml의 값 하나만 바꾸고 나머지 내용과 주석은 그대로 둔다. */
export function setPackageField(files: Record<string, string>, key: 'id' | 'branch' | 'base', value: string): Record<string, string> {
  const doc = YAML.parseDocument(files[PACKAGE] ?? '');
  if (doc.errors.length) throw new Error('package.yaml을 읽을 수 없어요. 파일 내용을 먼저 고치세요.');
  doc.set(key, value);
  return { ...files, [PACKAGE]: doc.toString({ lineWidth: 0 }) };
}

/** 작업 브랜치 이름 규칙: <type>/<scope-or-feature> (소문자·숫자·하이픈) */
const BRANCH_TYPES = ['feature', 'feat', 'fix', 'docs', 'refactor', 'chore', 'test', 'perf', 'style', 'build', 'ci'];
const BRANCH = new RegExp(`^(${BRANCH_TYPES.join('|')})/[a-z0-9]+(-[a-z0-9]+)*$`);

export interface DraftCheckResult {
  errors: string[];
  warnings: string[];
  workflow?: Workflow;
  pkg?: PackageDef;
}

/** 기준 Commit의 .workflow를 dir에 푼다. 별도 index를 써서 사용자의 index와 작업 트리를 건드리지 않는다. */
async function extractWorkflow(root: string, hash: string, dir: string) {
  if (!(await gitOk(root, ['ls-tree', '--name-only', hash, '.workflow'])).trim()) return;
  const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
  await gitOk(root, ['read-tree', `${hash}:.workflow`], env);
  await gitOk(root, ['checkout-index', '-a', '-f', `--prefix=${dir.replace(/\\/g, '/')}/.workflow/`], env);
}

/** 기준 Commit에 있는 프로젝트 설정과 WP 목록. 지금 체크아웃한 브랜치의 내용과 다를 수 있다. */
export async function workflowAt(root: string, hash: string): Promise<Workflow> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-base-'));
  try {
    await extractWorkflow(root, hash, tmp);
    return loadWorkflow(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * 초안을 기준 Commit의 .workflow와 합쳐 기존 로더로 검사한다. 작업 트리에는 아무것도 쓰지 않고 임시 폴더만 쓴다.
 * 로더가 외부 작성 WP에 허용하는 것 중 앱 초안에서 받지 않는 것(직접 쓴 명령, 경로 이탈 등)은 여기서 더 막는다.
 */
export async function checkDraftFiles(root: string, baseHash: string, files: Record<string, string>, unreal: boolean): Promise<DraftCheckResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const names = Object.keys(files);
  const bad = names.filter((n) => !isDraftFile(n));
  if (bad.length) return { errors: [`WP 폴더에 둘 수 없는 파일이에요: ${bad.join(', ')}`], warnings };
  if (!files[PACKAGE]) return { errors: ['package.yaml이 없어요. Codex에게 초안을 요청하세요.'], warnings };
  const { wp, branch, base } = packageFields(files);
  // 폴더 이름으로 쓰기 전에 확인한다 (경로 이탈 방지).
  if (!/^WP-[A-Z0-9]{4}$/.test(wp)) return { errors: [`WP ID '${wp}'는 WP-XXXX 형식(대문자·숫자)이어야 해요.`], warnings };
  if (!BRANCH.test(branch)) errors.push(`브랜치 이름 '${branch}'는 <type>/<scope-or-feature> 형식(소문자·숫자·하이픈, type: ${BRANCH_TYPES.slice(0, 7).join('·')} 등)이어야 해요.`);

  // 로더는 base가 없으면 프로젝트 기본 브랜치로 읽는다. 새 브랜치를 만들 기준과 달라질 수 있어 앱 초안에는 꼭 적게 한다.
  if (!base) errors.push('package.yaml에 base가 없어요. 새 브랜치를 만들 기준 브랜치를 base에 적으세요.');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-draft-'));
  try {
    await extractWorkflow(root, baseHash, tmp);
    const dir = path.join(tmp, '.workflow', 'changes', wp);
    if (fs.existsSync(dir)) return { errors: [`${wp}는 기준 브랜치에 이미 있는 WP예요. 다른 WP ID를 쓰세요.`], warnings };
    writeDraftFiles(dir, files);
    const wf = loadWorkflow(tmp);
    errors.push(...wf.errors);
    const pkg = wf.packages.find((p) => p.dirName === wp);
    if (!pkg) return { errors, warnings, workflow: wf };
    if (!pkg.tasks.length) errors.push('CT가 하나 이상 있어야 해요.');
    for (const n of names.filter((x) => x === PACKAGE || x.startsWith('tasks/'))) {
      const v = parse(files[n]).verify;
      if (Array.isArray(v) && v.some((x) => x && typeof x === 'object' && 'run' in x)) {
        errors.push(`${n}: 앱에서 만든 초안의 검증 명령은 project.yaml commands에 등록된 이름을 use로 참조해야 해요 (run 직접 작성 불가).`);
      }
    }
    const classify = makeClassifier([], [...wf.project.protected, ...pkg.protected]);
    const tracked = new Set((await gitOk(root, ['ls-tree', '-r', '-z', '--name-only', baseHash])).split('\0').filter(Boolean));
    const produced = new Set<string>();
    for (const t of pkg.tasks) {
      for (const p of [...t.allow, ...t.context]) {
        const n = normalizePath(p);
        if (!n || path.posix.isAbsolute(n) || /^[a-zA-Z]:/.test(n) || n.split('/').includes('..')) errors.push(`${t.id}: '${p}'는 저장소 안의 상대 경로여야 해요.`);
      }
      for (const p of t.allow) if (classify(p) === 'protected') errors.push(`${t.id}: '${p}'는 보호 경로라 Claude가 수정할 수 없어요. 에디터 안내로 옮기거나 범위를 바꾸세요.`);
      for (const p of t.context) {
        const n = normalizePath(p);
        if (!/[*?[\]{}]/.test(n) && !tracked.has(n) && !produced.has(n)) warnings.push(`${t.id}: 참고 파일 ${p}가 기준 브랜치에 없어요.`);
      }
      for (const p of t.allow) produced.add(normalizePath(p));
      if (!t.verify.some((v) => v.kind === 'run')) warnings.push(`${t.id}: 자동으로 실행할 빌드·테스트가 없어요.`);
    }
    if (unreal && !pkg.editorGuide?.length) errors.push('Unreal 프로젝트의 WP에는 editor-guide.yaml이 필요해요.');
    if (unreal && pkg.editorGuide?.length && !pkg.editorGuide.some((s) => !s.after && !s.beforeCommit)) warnings.push('PR 생성 전(before: PR) 최종 에디터 확인 단계가 없어요. 저장소 규칙이 요구하면 추가하세요.');
    return { errors: [...new Set(errors)], warnings, workflow: wf, pkg };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 없는 폴더에 초안 파일을 모두 쓰고, 쓴 내용이 그대로인지 확인한다. */
export function writeDraftFiles(dir: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    if (!isDraftFile(name)) throw new Error(`WP 폴더에 둘 수 없는 파일이에요: ${name}`);
    const abs = path.join(dir, ...name.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text, { encoding: 'utf8', flag: 'wx' });
    if (fs.readFileSync(abs, 'utf8') !== text) throw new Error(`${name}을 제대로 저장하지 못했어요.`);
  }
}

/** 설계 기준: 새 브랜치를 만들 ref와 Commit */
export interface DesignBase {
  ref: string;
  hash: string;
  /** 작업 트리가 이 Commit과 같아 파일을 그대로 읽어도 되는지 */
  here: boolean;
}

export interface DraftRecord {
  id: string;
  repo: string;
  createdAt: string;
  updatedAt: string;
  /** 내용(파일)이 바뀔 때마다 늘어난다. 미리 본 내용과 등록할 내용이 같은지 확인하는 데 쓴다. */
  rev: number;
  /** 앱이 정한 WP ID와 기준 브랜치. package.yaml이 생긴 뒤에는 그 값이 우선한다. */
  wp: string;
  base: string;
  threadId?: string;
  messages: DesignMessage[];
  files: Record<string, string>;
  /** Codex가 마지막으로 알고 있는 파일 내용의 해시. 다르면 다음 요청에 지금 내용을 함께 보낸다. */
  knownFiles?: string;
  /** Codex가 마지막으로 답할 때의 기준. 달라지면 다음 요청에 새 기준을 알린다. */
  knownBase?: DesignBase;
  /** 응답을 기다리는 중에 앱이 끝났는지 알기 위한 표시 */
  pending?: boolean;
  attempt?: DraftAttempt;
  registered?: { wp: string; branch: string; at: string };
}

export const filesDigest = (files: Record<string, string>) =>
  crypto.createHash('sha1').update(JSON.stringify(Object.keys(files).sort().map((k) => [k, files[k]]))).digest('hex');

/** 초안 저장소. 초안마다 파일 하나(<저장 폴더>/drafts/<id>.json)로 두고, 바꿀 때마다 다시 읽어 한 번에 바꿔 쓴다. */
export class DraftStore {
  /** 파일에 쓰지 못한 초안. 다시 읽을 때마다 저장을 시도하고, 그동안은 이 내용을 쓴다. */
  private unsaved = new Map<string, DraftRecord>();

  constructor(private readonly dir: string) {}

  private file(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('초안을 찾지 못했어요.');
    return path.join(this.dir, `${id}.json`);
  }

  /** 저장하지 못해 앱을 끄면 사라질 수 있는 초안인지 */
  isUnsaved(id: string) {
    return this.unsaved.has(id);
  }

  exists(id: string) {
    return this.unsaved.has(id) || fs.existsSync(this.file(id));
  }

  /** 다시 만들 수 없는 내용(Codex 응답)을 저장한다. 파일에 쓰지 못하면 메모리에 두고 다음에 읽을 때 다시 쓴다. */
  saveOrKeep(d: DraftRecord) {
    try {
      this.save(d);
    } catch {
      this.unsaved.set(d.id, { ...d, updatedAt: new Date().toISOString() });
    }
  }

  list(root: string): DraftRecord[] {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .flatMap((f) => {
        try {
          const d = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')) as DraftRecord;
          return [this.unsaved.get(d.id) ?? d];
        } catch {
          return []; // 손상된 초안 하나 때문에 목록이 멈추지 않게 한다. 파일은 지우지 않는다.
        }
      })
      .filter((d) => d.repo === repoKey(root) && !d.registered)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(root: string, id: string): DraftRecord {
    const kept = this.unsaved.get(id);
    if (kept) this.saveOrKeep(kept);
    let d: DraftRecord | undefined = this.unsaved.get(id);
    try {
      d ??= JSON.parse(fs.readFileSync(this.file(id), 'utf8')) as DraftRecord;
    } catch {
      /* 아래에서 알린다 */
    }
    if (!d || d.repo !== repoKey(root)) throw new Error('초안을 찾지 못했어요.');
    return d;
  }

  save(d: DraftRecord): DraftRecord {
    const next = { ...d, updatedAt: new Date().toISOString() };
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file(d.id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, this.file(d.id));
    this.unsaved.delete(d.id);
    return next;
  }

  remove(root: string, id: string) {
    this.get(root, id);
    fs.rmSync(this.file(id));
    this.unsaved.delete(id);
  }
}
