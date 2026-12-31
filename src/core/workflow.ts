import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { CONVENTIONAL_TYPES, type PrTitleRule } from '../shared/prtitle.js';
import { pieSides, type PieInput, type PieNetMode, type PieSpec } from '../shared/types.js';

export interface ProjectConfig {
  base: string;
  remote: string;
  /** team이면 Commit마다 Push를 요구한다 */
  mode: 'team' | 'solo';
  protected: string[];
  commands: Record<string, string>;
  verifyTimeoutMinutes: number;
  claude: { maxTurns: number; model?: string; timeoutMinutes: number };
  /** 대상 저장소의 PR 제목 규칙 (project.yaml pr_title). 없으면 미설정이며 형식을 정하지 않는다. */
  prTitle?: PrTitleRule;
}

export interface VerifyItem {
  name: string;
  /** run: 앱이 실행해 종료 코드로 판정, manual: 사람이 확인 후 체크 */
  kind: 'run' | 'manual';
  command?: string;
  text?: string;
}

export interface TaskDef {
  id: string;
  title: string;
  goal: string;
  doneWhen: string[];
  allow: string[];
  context: string[];
  verify: VerifyItem[];
  file: string;
}

export interface PackageDef {
  id: string;
  title: string;
  description: string;
  branch: string;
  base: string;
  protected: string[];
  verify: VerifyItem[];
  /** PR 제목 초안의 type·scope (package.yaml pr_type·pr_scope, 선택) */
  prType?: string;
  prScope?: string;
  tasks: TaskDef[];
  /** 앱 전용 "Unreal Editor에서 할 일" (editor-guide.yaml, 선택). Claude 프롬프트에는 넣지 않는다. */
  editorGuide?: GuideStep[];
  dir: string;
  dirName: string;
}

export interface Workflow {
  project: ProjectConfig;
  packages: PackageDef[];
  errors: string[];
}

const WP_ID = /^WP-[A-Z0-9]{4}$/;
const CT_ID = /^CT-\d{3}$/;

type Obj = Record<string, unknown>;

class Reader {
  constructor(
    private readonly file: string,
    private readonly errors: string[],
  ) {}

  str(o: Obj, key: string, required: boolean, fallback = ''): string {
    const v = o[key];
    if (v === undefined || v === null) {
      if (required) this.errors.push(`${this.file}: '${key}' 필드가 필요해요.`);
      return fallback;
    }
    if (typeof v !== 'string' && typeof v !== 'number') {
      this.errors.push(`${this.file}: '${key}'는 문자열이어야 해요.`);
      return fallback;
    }
    return String(v).trim();
  }

  list(o: Obj, key: string, required: boolean): string[] {
    const v = o[key];
    if (v === undefined || v === null) {
      if (required) this.errors.push(`${this.file}: '${key}' 목록이 필요해요.`);
      return [];
    }
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
      this.errors.push(`${this.file}: '${key}'는 문자열 목록이어야 해요.`);
      return [];
    }
    if (required && v.length === 0) this.errors.push(`${this.file}: '${key}'에 항목이 하나 이상 있어야 해요.`);
    return v.map((x: string) => x.trim());
  }

  verify(o: Obj, key: string, commands: Record<string, string>): VerifyItem[] {
    const v = o[key];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) {
      this.errors.push(`${this.file}: '${key}'는 목록이어야 해요.`);
      return [];
    }
    const items: VerifyItem[] = [];
    v.forEach((raw, i) => {
      const where = `${this.file}: ${key}[${i}]`;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        this.errors.push(`${where}는 run, use, manual 중 하나를 가진 항목이어야 해요.`);
        return;
      }
      const it = raw as Obj;
      const kinds = ['run', 'use', 'manual'].filter((k) => typeof it[k] === 'string' && String(it[k]).trim());
      if (kinds.length !== 1) {
        this.errors.push(`${where}에는 run, use, manual 중 정확히 하나만 있어야 해요.`);
        return;
      }
      const name = typeof it.name === 'string' && it.name.trim() ? it.name.trim() : '';
      const value = String(it[kinds[0]]).trim();
      if (kinds[0] === 'manual') {
        items.push({ name: name || value, kind: 'manual', text: value });
      } else if (kinds[0] === 'use') {
        const cmd = commands[value];
        if (!cmd) this.errors.push(`${where}: project.yaml의 commands에 '${value}'가 없어요.`);
        else items.push({ name: name || value, kind: 'run', command: cmd });
      } else {
        items.push({ name: name || value, kind: 'run', command: value });
      }
    });
    return items;
  }

  num(o: Obj, key: string, fallback: number): number {
    const v = o[key];
    if (v === undefined || v === null) return fallback;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      this.errors.push(`${this.file}: '${key}'는 양수여야 해요.`);
      return fallback;
    }
    return v;
  }
}

function readYaml(file: string, rel: string, errors: string[]): Obj | null {
  try {
    const doc = YAML.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      errors.push(`${rel}: 최상위가 key: value 형식이어야 해요.`);
      return null;
    }
    return doc as Obj;
  } catch (e) {
    errors.push(`${rel}: YAML을 읽지 못했어요. ${(e as Error).message}`);
    return null;
  }
}

export interface GuideItem {
  /** 대상 에셋·경로 (선택) */
  target?: string;
  /** 해야 할 설정 또는 실행 절차 */
  action: string;
  /** 기대 결과 */
  expected: string;
  /** 에디터 종료 → 일반 빌드 → 재실행이 필요함 */
  restartEditor: boolean;
  /** 앱이 모델에게 맡길 수 있는 PIE 실행 설정. 이 설정이 있는 항목만 [대신 맡기기]를 보여 준다. */
  pie?: PieSpec;
}

export interface GuideStep {
  id: string;
  /** 이 CT의 커밋 완료 후 (after) */
  after?: string;
  /** 이 CT의 Commit 준비 단계 (before_commit). 에디터에서 바꾼 에셋을 같은 CT Commit에 포함할 때 쓴다. */
  beforeCommit?: string;
  /** PR 생성 전 (before: PR) */
  beforePr: boolean;
  title: string;
  items: GuideItem[];
  /** 이 step 정의의 해시. 내용이 바뀌면 확인 기록을 무효로 본다. */
  hash: string;
}

export const EDITOR_GUIDE_FILE = 'editor-guide.yaml';

const NET_MODES: PieNetMode[] = ['standalone', 'listen_server', 'dedicated_server'];
/** Unreal이 패키지 경로에 쓰지 못하게 하는 글자(INVALID_LONGPACKAGE_CHARACTERS)만 거른다. 한글과 하이픈은 쓸 수 있다. */
const GAME_PATH = /^\/Game(\/[^\s\\/:*?"<>|',.&!~@#]+)+$/;

/** item의 선택 항목 pie. 적힌 값만 읽고 빠진 값을 자연어 설명에서 추측하지 않는다. */
function readPie(v: unknown, where: string, errors: string[]): PieSpec | undefined {
  const err = (m: string) => void errors.push(`${where}: ${m}`);
  const isObj = (x: unknown): x is Obj => !!x && typeof x === 'object' && !Array.isArray(x);
  const known = (o: Obj, keys: string[], at: string) => {
    const bad = Object.keys(o).filter((k) => !keys.includes(k));
    if (bad.length) err(`${at}알 수 없는 항목 ${bad.join(', ')}`);
  };
  if (!isObj(v)) return err('map·net_mode·steps·expect를 가진 항목이어야 해요.') as undefined;
  const before = errors.length;
  known(v, ['map', 'net_mode', 'clients', 'inputs', 'steps', 'expect'], '');
  const r = new Reader(where, errors);
  const map = r.str(v, 'map', true);
  if (map && !GAME_PATH.test(map)) err(`map은 /Game/으로 시작하는 맵 경로여야 해요 ('${map}').`);
  const netMode = r.str(v, 'net_mode', true) as PieNetMode;
  if (netMode && !NET_MODES.includes(netMode)) err(`net_mode는 ${NET_MODES.join(', ')} 중 하나여야 해요 ('${netMode}').`);
  const clients = v.clients ?? 0;
  if (netMode === 'standalone') {
    if (clients !== 0) err('standalone에는 clients를 쓸 수 없어요.');
  } else if (!Number.isInteger(clients) || (clients as number) < 1 || (clients as number) > 3) err('clients(서버 외 클라이언트 수)는 1~3이어야 해요.');
  const texts = (key: string): string[] => {
    const a = v[key];
    if (Array.isArray(a) && a.length && a.every((x) => typeof x === 'string' && x.trim())) return a.map((x: string) => x.trim());
    err(`'${key}'는 하나 이상의 문장 목록이어야 해요.`);
    return [];
  };
  const steps = texts('steps');
  const inputs: PieInput[] = [];
  if (v.inputs !== undefined && !Array.isArray(v.inputs)) err("'inputs'는 목록이어야 해요.");
  for (const [i, x] of (Array.isArray(v.inputs) ? v.inputs : []).entries()) {
    const at = `inputs[${i}]: `;
    if (!isObj(x)) {
      err(`${at}id·action을 가진 항목이어야 해요.`);
      continue;
    }
    known(x, ['id', 'action', 'value', 'hold_ms'], at);
    const id = typeof x.id === 'string' ? x.id.trim() : '';
    const action = typeof x.action === 'string' ? x.action.trim() : '';
    if (!/^[\w-]+$/.test(id) || inputs.some((n) => n.id === id)) err(`${at}id는 겹치지 않는 영문·숫자여야 해요.`);
    if (!GAME_PATH.test(action)) err(`${at}action은 /Game/으로 시작하는 Input Action 경로여야 해요.`);
    const value = x.value ?? { x: 1 };
    if (!isObj(value) || !Object.keys(value).length || Object.entries(value).some(([k, n]) => !['x', 'y', 'z'].includes(k) || typeof n !== 'number' || !Number.isFinite(n))) err(`${at}value는 x·y·z 숫자여야 해요.`);
    const holdMs = x.hold_ms ?? 0;
    if (typeof holdMs !== 'number' || !(holdMs >= 0 && holdMs <= 10_000)) err(`${at}hold_ms는 0~10000이어야 해요.`);
    inputs.push({ id, action, value: value as PieInput['value'], holdMs: holdMs as number });
  }
  const spec: PieSpec = { map, netMode, clients: Number(clients), inputs, steps, expect: [] };
  if (!Array.isArray(v.expect) || !v.expect.length) err("'expect'는 하나 이상 있는 목록이어야 해요.");
  else {
    const sides = errors.length > before ? undefined : pieSides(spec);
    v.expect.forEach((x: unknown, i: number) => {
      const at = `expect[${i}]: `;
      if (!isObj(x)) return err(`${at}on·text를 가진 항목이어야 해요.`);
      known(x, ['on', 'text'], at);
      const on = x.on ?? (netMode === 'standalone' ? 'standalone' : undefined);
      const text = typeof x.text === 'string' ? x.text.trim() : '';
      if (!text) err(`${at}text(기대 결과)가 필요해요.`);
      if (sides && !sides.includes(String(on))) err(`${at}on은 ${sides.join(', ')} 중 하나여야 해요.`);
      spec.expect.push({ id: `c${i + 1}`, on: String(on), text });
    });
  }
  return errors.length > before ? undefined : spec;
}

/**
 * WP 폴더의 editor-guide.yaml (앱 전용, 선택). 사람이 쓴 안내만 읽고, 코드에서 절차를 추측하지 않는다.
 * 잘못된 형식은 조용히 무시하지 않고 .workflow 오류로 알린다 (오류가 있으면 작업 실행·PR 생성이 막힌다).
 */
function readEditorGuide(dir: string, dirName: string, tasks: TaskDef[], errors: string[]): GuideStep[] | undefined {
  const file = path.join(dir, EDITOR_GUIDE_FILE);
  if (!fs.existsSync(file)) return undefined;
  const rel = `.workflow/changes/${dirName}/${EDITOR_GUIDE_FILE}`;
  const before = errors.length;
  const doc = readYaml(file, rel, errors);
  if (!doc) return [];
  const rawSteps = doc.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    errors.push(`${rel}: 'steps'는 하나 이상 있는 목록이어야 해요.`);
    return [];
  }
  const unknown = Object.keys(doc).filter((k) => k !== 'steps');
  if (unknown.length) errors.push(`${rel}: 알 수 없는 항목 ${unknown.join(', ')}`);
  const ctIds = new Set(tasks.map((t) => t.id));
  const seen = new Set<string>();
  const steps: GuideStep[] = [];
  rawSteps.forEach((raw, i) => {
    const where = `${rel}: steps[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`${where}는 id·title·items를 가진 항목이어야 해요.`);
      return;
    }
    const s = raw as Obj;
    const bad = Object.keys(s).filter((k) => !['id', 'after', 'before', 'before_commit', 'title', 'items'].includes(k));
    if (bad.length) errors.push(`${where}: 알 수 없는 항목 ${bad.join(', ')} (after/before/before_commit 철자를 확인하세요)`);
    const r = new Reader(where, errors);
    const id = r.str(s, 'id', true);
    if (id && seen.has(id)) errors.push(`${where}: id '${id}'가 중복됐어요.`);
    if (id) seen.add(id);
    const after = s.after === undefined || s.after === null ? '' : r.str(s, 'after', false);
    const beforeRaw = s.before === undefined || s.before === null ? '' : r.str(s, 'before', false);
    const beforeCommit = s.before_commit === undefined || s.before_commit === null ? '' : r.str(s, 'before_commit', false);
    if ([after, beforeRaw, beforeCommit].filter(Boolean).length !== 1) {
      errors.push(`${where}: after: CT-ID, before_commit: CT-ID, before: PR 중 하나만 지정해야 해요.`);
    }
    if (after && !ctIds.has(after)) errors.push(`${where}: after의 '${after}'는 이 WP에 없는 CT예요.`);
    if (beforeCommit && !ctIds.has(beforeCommit)) errors.push(`${where}: before_commit의 '${beforeCommit}'는 이 WP에 없는 CT예요.`);
    if (beforeRaw && beforeRaw !== 'PR') errors.push(`${where}: before는 PR만 쓸 수 있어요 ('${beforeRaw}').`);
    const title = r.str(s, 'title', true);
    const items: GuideItem[] = [];
    if (!Array.isArray(s.items) || s.items.length === 0) errors.push(`${where}: 'items'는 하나 이상 있는 목록이어야 해요.`);
    else
      s.items.forEach((it: unknown, j: number) => {
        const iw = `${where}.items[${j}]`;
        if (!it || typeof it !== 'object' || Array.isArray(it)) {
          errors.push(`${iw}는 action·expected를 가진 항목이어야 해요.`);
          return;
        }
        const o = it as Obj;
        const badI = Object.keys(o).filter((k) => !['target', 'action', 'expected', 'restart_editor', 'pie'].includes(k));
        if (badI.length) errors.push(`${iw}: 알 수 없는 항목 ${badI.join(', ')}`);
        const ir = new Reader(iw, errors);
        if (o.restart_editor !== undefined && typeof o.restart_editor !== 'boolean') errors.push(`${iw}: restart_editor는 true 또는 false여야 해요.`);
        items.push({
          target: ir.str(o, 'target', false) || undefined,
          action: ir.str(o, 'action', true),
          expected: ir.str(o, 'expected', true),
          restartEditor: o.restart_editor === true,
          pie: o.pie === undefined || o.pie === null ? undefined : readPie(o.pie, `${iw}.pie`, errors),
        });
      });
    // beforeCommit·pie가 없으면 JSON에서 빠지므로 기존 after/before step의 해시(확인 기록)는 바뀌지 않는다.
    const def = { id, after: after || undefined, beforeCommit: beforeCommit || undefined, beforePr: beforeRaw === 'PR', title, items };
    steps.push({ ...def, hash: crypto.createHash('sha1').update(JSON.stringify(def)).digest('hex') });
  });
  // 오류가 있으면 일부만 맞는 안내로 진행하지 않도록 단계는 그대로 두되, 오류 목록이 작업을 막는다.
  return errors.length > before ? steps.filter((x) => x.id) : steps;
}

/**
 * project.yaml의 pr_title: 문자열(conventional | plain) 또는 { style, types?, scopes?, require_scope? }.
 * 지원하지 않는 값은 오류로 알리고 규칙을 정하지 않는다.
 */
function readPrTitle(v: unknown, errors: string[]): PrTitleRule | undefined {
  if (v === undefined || v === null) return undefined;
  const where = '.workflow/project.yaml: pr_title';
  const o = (typeof v === 'string' ? { style: v } : v) as Obj;
  if (!o || typeof o !== 'object' || Array.isArray(o)) {
    errors.push(`${where}는 conventional, plain 또는 { style: ... } 형식이어야 해요.`);
    return undefined;
  }
  const style = typeof o.style === 'string' ? o.style.trim() : '';
  if (style !== 'conventional' && style !== 'plain') {
    errors.push(`${where}.style '${style}'는 지원하지 않아요. 지원: conventional, plain`);
    return undefined;
  }
  const r = new Reader(where, errors);
  const types = r.list(o, 'types', false);
  const scopes = r.list(o, 'scopes', false);
  return { style, types: types.length ? types : CONVENTIONAL_TYPES, scopes: scopes.length ? scopes : undefined, requireScope: o.require_scope === true };
}

export function loadWorkflow(root: string): Workflow {
  const errors: string[] = [];
  const wfDir = path.join(root, '.workflow');
  const projectFile = path.join(wfDir, 'project.yaml');
  const project: ProjectConfig = {
    base: 'main',
    remote: 'origin',
    mode: 'team',
    protected: [],
    commands: {},
    verifyTimeoutMinutes: 60,
    claude: { maxTurns: 40, timeoutMinutes: 30 },
  };

  if (!fs.existsSync(projectFile)) {
    errors.push('.workflow/project.yaml이 없어요.');
    return { project, packages: [], errors };
  }
  const pDoc = readYaml(projectFile, '.workflow/project.yaml', errors);
  if (pDoc) {
    const r = new Reader('.workflow/project.yaml', errors);
    project.base = r.str(pDoc, 'base', true, 'main');
    project.remote = r.str(pDoc, 'remote', false, 'origin');
    const mode = r.str(pDoc, 'mode', false, 'team');
    if (mode !== 'team' && mode !== 'solo') errors.push(`.workflow/project.yaml: mode는 team 또는 solo여야 해요.`);
    else project.mode = mode;
    project.protected = r.list(pDoc, 'protected', false);
    project.verifyTimeoutMinutes = r.num(pDoc, 'verify_timeout_minutes', 60);
    const cmds = pDoc.commands;
    if (cmds !== undefined && cmds !== null) {
      if (typeof cmds !== 'object' || Array.isArray(cmds)) errors.push(`.workflow/project.yaml: commands는 이름: 명령 형식이어야 해요.`);
      else
        for (const [k, v] of Object.entries(cmds as Obj)) {
          if (typeof v === 'string' && v.trim()) project.commands[k] = v.trim();
          else errors.push(`.workflow/project.yaml: commands.${k}는 명령 문자열이어야 해요.`);
        }
    }
    const c = (pDoc.claude ?? {}) as Obj;
    project.claude.maxTurns = r.num(c, 'max_turns', 40);
    project.claude.timeoutMinutes = r.num(c, 'timeout_minutes', 30);
    const model = r.str(c, 'model', false);
    if (model) project.claude.model = model;
    project.prTitle = readPrTitle(pDoc.pr_title, errors);
  }

  const changesDir = path.join(wfDir, 'changes');
  const packages: PackageDef[] = [];
  const dirs = fs.existsSync(changesDir)
    ? fs.readdirSync(changesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
    : [];

  for (const dirName of dirs) {
    const dir = path.join(changesDir, dirName);
    const relPkg = `.workflow/changes/${dirName}/package.yaml`;
    if (!fs.existsSync(path.join(dir, 'package.yaml'))) {
      errors.push(`${relPkg}이 없어요.`);
      continue;
    }
    const doc = readYaml(path.join(dir, 'package.yaml'), relPkg, errors);
    if (!doc) continue;
    const r = new Reader(relPkg, errors);
    const id = r.str(doc, 'id', true);
    if (id && !WP_ID.test(id)) errors.push(`${relPkg}: id '${id}'는 WP-XXXX 형식이어야 해요.`);
    if (id && dirName !== id && !dirName.startsWith(`${id}-`)) errors.push(`${relPkg}: 폴더 이름이 id '${id}'로 시작해야 해요.`);

    const pkg: PackageDef = {
      id,
      title: r.str(doc, 'title', true),
      description: r.str(doc, 'description', false),
      branch: r.str(doc, 'branch', true),
      base: r.str(doc, 'base', false, project.base),
      protected: r.list(doc, 'protected', false),
      verify: r.verify(doc, 'verify', project.commands),
      prType: r.str(doc, 'pr_type', false) || undefined,
      prScope: r.str(doc, 'pr_scope', false) || undefined,
      tasks: [],
      dir,
      dirName,
    };

    const tasksDir = path.join(dir, 'tasks');
    const taskFiles = fs.existsSync(tasksDir)
      ? fs.readdirSync(tasksDir).filter((f) => /\.ya?ml$/i.test(f)).sort()
      : [];
    const seen = new Set<string>();
    for (const f of taskFiles) {
      const relTask = `.workflow/changes/${dirName}/tasks/${f}`;
      const tDoc = readYaml(path.join(tasksDir, f), relTask, errors);
      if (!tDoc) continue;
      const tr = new Reader(relTask, errors);
      const tid = tr.str(tDoc, 'id', true);
      if (tid && !CT_ID.test(tid)) errors.push(`${relTask}: id '${tid}'는 CT-000 형식이어야 해요.`);
      if (tid && !f.startsWith(tid)) errors.push(`${relTask}: 파일 이름이 id '${tid}'로 시작해야 해요.`);
      if (seen.has(tid)) errors.push(`${relTask}: id '${tid}'가 중복됐어요.`);
      seen.add(tid);
      pkg.tasks.push({
        id: tid,
        title: tr.str(tDoc, 'title', true),
        goal: tr.str(tDoc, 'goal', true),
        doneWhen: tr.list(tDoc, 'done_when', true),
        allow: tr.list(tDoc, 'allow', true),
        context: tr.list(tDoc, 'context', false),
        verify: tr.verify(tDoc, 'verify', project.commands),
        file: relTask,
      });
    }
    pkg.editorGuide = readEditorGuide(dir, dirName, pkg.tasks, errors);
    packages.push(pkg);
  }

  // WP ID는 trailer·기록의 키라서 프로젝트 전체에서 유일해야 한다. CT ID는 WP 안에서만 유일하면 된다.
  // 작업 브랜치도 WP마다 달라야 브랜치→WP 판단이 하나로 정해진다.
  const dup = (key: (p: PackageDef) => string, what: string) => {
    const by = new Map<string, string[]>();
    for (const p of packages) if (key(p)) by.set(key(p), [...(by.get(key(p)) ?? []), p.dirName]);
    for (const [k, dirs] of by) if (dirs.length > 1) errors.push(`${what} '${k}'가 여러 WP에서 쓰여요: ${dirs.map((d) => `.workflow/changes/${d}`).join(', ')}`);
  };
  dup((p) => p.id, 'WP id');
  dup((p) => p.branch, '작업 브랜치');

  return { project, packages, errors };
}
