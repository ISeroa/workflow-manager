// CT별 Codex 자동 코드 검토 E2E. Claude는 scripts/fake-claude.js, Codex는 scripts/fake-codex.js (실제 모델 호출 없음).
// 사용: npm run e2e:review
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildReviewInput, parseReview } from '../src/core/review.js';
import { WorkflowService } from '../src/core/service.js';
import { LocalStore } from '../src/core/store.js';
import type { ChangedFile } from '../src/shared/types.js';
import type { PackageDef, TaskDef } from '../src/core/workflow.js';
import { check, expectError, part, runParts, sleep, until } from './e2e-parts.js';

const projectRoot = path.resolve(__dirname, '../../..');
process.env.WF_TEST = '1';
process.env.WF_CLAUDE_EXE = path.join(projectRoot, 'scripts', 'fake-claude.js');
process.env.WF_CODEX_EXE = path.join(projectRoot, 'scripts', 'fake-codex.js');
process.env.WF_RESUME_MARGIN_MS = '0';
const WP = 'WP-T3ST';
const CT = 'CT-001';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-review-'));
const codexDir = (process.env.FAKE_CODEX_DIR = path.join(tmp, 'codex'));
fs.mkdirSync(codexDir);
const limitFile = (process.env.FAKE_CLAUDE_LIMIT_FILE = path.join(tmp, 'limit.json'));
const brokenFile = (process.env.FAKE_CLAUDE_BROKEN_FILE = path.join(tmp, 'broken'));
const promptLog = (process.env.FAKE_CLAUDE_PROMPT_LOG = path.join(tmp, 'prompts.ndjson'));
const repo = path.join(projectRoot, '.sandbox', `review-repo-${part}`);
const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const codexFile = (n: string) => path.join(codexDir, n);
const put = (n: string, o: unknown) => fs.writeFileSync(codexFile(n), typeof o === 'string' ? o : JSON.stringify(o));
const drop = (n: string) => fs.rmSync(codexFile(n), { force: true });
const log = () => (fs.existsSync(codexFile('log.ndjson')) ? fs.readFileSync(codexFile('log.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const opened = () => log().filter((m) => m.method === 'thread/start').length;
const turns = () => log().filter((m) => m.method === 'turn/start');
const claudeRuns = () => (fs.existsSync(promptLog) ? fs.readFileSync(promptLog, 'utf8').trim().split('\n').length : 0);
const FINDING = { severity: 'high', file: 'src/math.ts', line: 6, title: 'sub가 음수를 확인하지 않아요', evidence: 'sub(1, 2)는 -1을 반환해요.' };

let svc: WorkflowService;
let storeDir: string;
let verifies = 0;
let seq = 0;
function open() {
  svc = new WorkflowService(new LocalStore(storeDir));
  svc.on('verify-event', (m) => m.event.type === 'done' && verifies++);
}
async function fresh(edit?: (ctFile: string) => void) {
  execFileSync('node', [path.join(projectRoot, 'scripts', 'make-test-repo.mjs'), repo, '--force'], { stdio: 'ignore' });
  edit?.(path.join(repo, '.workflow', 'changes', WP, 'tasks', `${CT}.yaml`));
  for (const n of ['next.json', 'review.json', 'review-hold', 'thread-hold', 'log.ndjson', 'auth']) drop(n);
  for (const x of [limitFile, brokenFile, promptLog]) fs.rmSync(x, { force: true });
  storeDir = path.join(tmp, `store-${++seq}`);
  verifies = 0;
  open();
  await svc.openRepo(repo);
  await svc.startPackage(WP);
  await svc.push(WP);
}
const rec = () => svc.store.getSession(repo, WP, CT);
const cr = async () => (await svc.changes(WP, CT)).codexReview;
const reviewing = () => svc.activities.some((a) => a.kind === 'review');
const ended = () => until(() => !!rec()?.review && rec()!.review!.status !== 'running');
const claudeDone = (runs = 1) => until(() => rec()?.runs === runs);
const verified = (n = 1) => until(() => verifies >= n);
const edit = (text: string) => fs.appendFileSync(path.join(repo, 'src', 'math.ts'), text);
/** 검증·검토가 이어서 시작될 시간을 준 뒤에도 Codex를 부르지 않았는지 */
const noTurn = async (n = 0) => (await sleep(600), turns().length === n && !reviewing());

const parts: Record<string, () => Promise<void>> = {
  async flow() {
    await fresh();
    put('review.json', { summary: '확인할 점이 있어요.', findings: [{ ...FINDING, severity: 'low', file: 'src/없음.ts', title: '낮음' }, FINDING, { ...FINDING, severity: 'medium', file: null, line: null }, { ...FINDING, severity: 'medium', line: 999 }] });
    put('review-hold', '');
    const head = g('rev-parse', 'HEAD');
    await svc.start(WP, CT, { codexReview: true });
    check('검증 통과 뒤 검토 시작', (await until(() => turns().length === 1)) && verifies === 1 && reviewing());
    let v = await svc.changes(WP, CT);
    check('검토 중 표시', v.codexReview?.status === 'running' && v.codexReview.fresh);
    check('검토 중에도 기존 Commit 조건은 그대로', v.blockers.length === 0 && v.verify.passed, v.blockers.join());
    drop('review-hold');
    await ended();
    v = await svc.changes(WP, CT);
    const f = v.codexReview?.findings ?? [];
    check('결과: 중요도 순, 근거 포함', v.codexReview?.status === 'done' && v.codexReview.fresh && f.map((x) => x.severity).join() === 'high,medium,medium,low' && f.every((x) => x.evidence), JSON.stringify(f));
    check('파일·줄은 확인되는 것만', f[0].file === 'src/math.ts' && f[0].line === 6 && !f[1].file && f[2].file === 'src/math.ts' && !f[2].line && !f[3].line);
    const p = turns()[0].params;
    const text: string = p.input[0].text;
    check('요청 내용: 목표·완료 조건·허용 경로·diff·검증 요약', ['sub(a, b) 함수를 추가', 'sub(5, 3)은 2를 반환한다', '- src/**', '+export function sub', 'src/strings.ts', '동작 확인: 통과'].every((x) => text.includes(x)), text.slice(0, 200));
    check('빌드 로그는 넣지 않음', !text.includes('ct001 ok'));
    const th = log().filter((m) => m.method === 'thread/start');
    check('별도 읽기 전용 스레드', th.length === 1 && th[0].params.sandbox === 'read-only' && th[0].params.approvalPolicy === 'never' && p.sandboxPolicy.type === 'readOnly' && th[0].params.developerInstructions.includes('검토'));
    check('Claude 추가 실행·Commit 없음', claudeRuns() === 1 && g('rev-parse', 'HEAD') === head && rec()!.runs === 1);
    await svc.verify(WP, CT);
    await verified(2);
    check('같은 실행·같은 내용은 다시 검증해도 검토하지 않음', await noTurn(1));
    await expectError('사람 확인 전에는 Commit 거부 유지', () => svc.commit(WP, CT, { reviewed: v.fingerprint, subject: '', approveOutOfScope: false, approveProtected: false, ackBinary: false, manualChecked: [] }), /사람이 확인할 항목/);

    svc.dispose();
    open();
    await svc.openRepo(repo);
    check('앱을 다시 켜도 결과가 남음', (await cr())?.findings?.length === 4 && (await cr())!.fresh);
    edit('// 이후 변경\n');
    check('이후 변경 → 최신으로 표시하지 않음', (await cr())?.fresh === false && (await cr())!.status === 'done');
    g('checkout', '-q', '--', 'src/math.ts');
    svc.dispose();
  },

  async contract() {
    await fresh();
    await svc.start(WP, CT, { codexReview: true });
    await ended();
    const v = await cr();
    check('발견 사항 없음은 실패와 구분', v?.status === 'done' && v.findings?.length === 0 && !v.reason && !!v.summary);
    const y = path.join(repo, '.workflow', 'changes', WP, 'tasks', `${CT}.yaml`);
    const before = rec()!.review!.contract;
    fs.writeFileSync(y, fs.readFileSync(y, 'utf8').replace('"HI!"를', '"HI!!"를'));
    check('CT 계약이 바뀌면 최신이 아님', (await cr())?.fresh === false && rec()!.review!.contract === before);
    g('checkout', '-q', '--', '.workflow');
    check('되돌리면 다시 최신', (await cr())?.fresh === true);
    await svc.revise(WP, CT, { text: 'fake-append src/math.ts // 추가', attachFailureLog: false, allowPaths: [] });
    await claudeDone(2);
    await verified(2);
    check('추가 작업에는 옵션을 적용하지 않고 이전 결과는 낡음으로 남음', (await noTurn(1)) && !rec()!.codexReview && (await cr())?.fresh === false);
    const c = await svc.changes(WP, CT);
    await svc.commit(WP, CT, { reviewed: c.fingerprint, subject: '', approveOutOfScope: false, approveProtected: false, ackBinary: false, manualChecked: c.verify.items.filter((i) => i.kind === 'manual').map((i) => i.name) });
    check('낡은 검토가 있어도 기존 조건대로 Commit', !rec());
    svc.dispose();
  },

  async resume() {
    await fresh();
    fs.writeFileSync(limitFile, JSON.stringify({ resetIn: 3, info: { status: 'rejected', rateLimitType: 'five_hour' }, error: 'rate_limit', status: 429 }));
    await svc.start(WP, CT, { autoResume: true, codexReview: true });
    await until(() => !!rec()?.wait);
    check('한도 대기 중에는 이유만 표시', (await cr())?.status === 'waiting' && /한도 초기화/.test((await cr())!.reason!) && turns().length === 0);
    svc.dispose();
    open();
    await svc.openRepo(repo);
    check('앱을 다시 켜 재개해도 옵션 유지 → 검토 한 번', (await ended()) && claudeRuns() === 2 && turns().length === 1 && (await cr())?.status === 'done');
    check('재개 후 검토도 한 번만', await noTurn(1));
    svc.dispose();
  },

  async skip() {
    await fresh();
    await svc.start(WP, CT, {});
    await verified();
    check('옵션 꺼짐: 검토도 표시도 없음', (await noTurn()) && (await cr()) === undefined);
    svc.dispose();

    await fresh();
    fs.writeFileSync(brokenFile, '');
    await svc.start(WP, CT, { codexReview: true });
    await verified();
    check('검증 실패: 시작하지 않고 이유 표시', (await noTurn()) && (await cr())?.status === 'skipped' && /통과하지 못해/.test((await cr())!.reason!), (await cr())?.reason);
    edit('\n');
    check('검증 뒤 변경: 이유 표시', /지금 내용의 것이 아니/.test((await cr())?.reason ?? ''));
    svc.dispose();

    await fresh((y) => fs.writeFileSync(y, fs.readFileSync(y, 'utf8').replace(/  - name: 동작 확인\n    run: .*\n/, '')));
    await svc.start(WP, CT, { codexReview: true });
    await claudeDone();
    check('검증 명령 없음: 시작하지 않고 이유 표시', (await noTurn()) && (await cr())?.status === 'skipped' && /검증 명령이 없어/.test((await cr())!.reason!), (await cr())?.reason);
    svc.dispose();

    await fresh((y) => fs.writeFileSync(y, fs.readFileSync(y, 'utf8').replace('run: node scripts/check.mjs ct001', 'run: node -e "setTimeout(()=>{},20000)"')));
    await svc.start(WP, CT, { codexReview: true });
    await until(() => svc.activities.some((a) => a.kind === 'verify'));
    check('검증 중: 대기 표시', (await cr())?.status === 'waiting');
    svc.cancelVerify();
    await verified();
    check('검증 취소: 시작하지 않고 이유 표시', (await noTurn()) && (await cr())?.status === 'skipped' && /끝나지 않아/.test((await cr())!.reason!), (await cr())?.reason);
    svc.dispose();

    await fresh();
    fs.writeFileSync(limitFile, JSON.stringify({ error: 'server_error', status: 500 }));
    await svc.start(WP, CT, { codexReview: true });
    await claudeDone();
    check('Claude 오류: 시작하지 않고 이유 표시', (await noTurn()) && /정상 종료하지 않아/.test((await cr())?.reason ?? ''));
    svc.dispose();
  },

  async change() {
    await fresh();
    put('review-hold', '');
    await svc.start(WP, CT, { codexReview: true });
    await until(() => turns().length === 1);
    edit('// 검토 중 변경\n');
    check('검토 중 변경: 바로 낡음', (await cr())?.status === 'running' && (await cr())!.fresh === false);
    drop('review-hold');
    await ended();
    check('검토 도중 바뀐 결과는 최신으로 표시하지 않음', (await cr())?.status === 'done' && (await cr())!.fresh === false);
    await svc.verify(WP, CT);
    await verified(2);
    await until(() => turns().length === 2);
    await ended();
    check('바뀐 내용을 다시 검증해 통과하면 새로 검토', turns().length === 2 && (await cr())?.fresh === true);

    put('review-hold', '');
    edit('// 또 변경\n');
    await svc.verify(WP, CT);
    await until(() => turns().length === 3);
    svc.cancelCodexReview();
    check('검토 취소', (await cr())?.status === 'cancelled' && !reviewing() && /취소/.test((await cr())!.reason!));
    check('취소한 요청은 Codex에도 중단을 보냄', await until(() => log().some((m) => m.method === 'turn/interrupt')));
    await expectError('진행 중이 아니면 취소 거부', async () => svc.cancelCodexReview(), /진행 중인 Codex 검토가 없어요/);
    edit('// 세 번째 변경\n');
    await svc.verify(WP, CT);
    await until(() => turns().length === 4);
    await svc.revise(WP, CT, { text: '이어서', attachFailureLog: false, allowPaths: [] });
    check('검토 중 추가 작업을 시작하면 검토를 중단', rec()!.review!.status === 'cancelled' && !reviewing());
    await claudeDone(2);
    await verified(5);
    svc.dispose();

    // 검토 중 앱 종료 (정리할 틈 없이 꺼진 경우)
    await fresh();
    put('review-hold', '');
    await svc.start(WP, CT, { codexReview: true });
    await until(() => turns().length === 1);
    const saved = fs.readFileSync(path.join(storeDir, 'state.json'), 'utf8');
    svc.dispose();
    fs.writeFileSync(path.join(storeDir, 'state.json'), saved);
    open();
    await svc.openRepo(repo);
    check('검토 중 앱이 꺼지면 실패로 표시하고 자동으로 다시 시작하지 않음', (await noTurn(1)) && (await cr())?.status === 'error' && /앱이 꺼졌어요/.test((await cr())!.reason!));

    // 검토 중 Commit
    svc.dispose();
    await fresh();
    put('review-hold', '');
    await svc.start(WP, CT, { codexReview: true });
    await until(() => turns().length === 1);
    const c = await svc.changes(WP, CT);
    await svc.commit(WP, CT, { reviewed: c.fingerprint, subject: '', approveOutOfScope: false, approveProtected: false, ackBinary: false, manualChecked: c.verify.items.filter((i) => i.kind === 'manual').map((i) => i.name) });
    check('검토 중에도 Commit할 수 있고 검토는 끝남', !rec() && !reviewing());
    svc.dispose();
  },

  // thread/start 응답을 기다리는 사이 검토 대상이 달라지면 turn/start를 보내지 않는다.
  async before() {
    const y = path.join(repo, '.workflow', 'changes', WP, 'tasks', `${CT}.yaml`);
    const cases: [string, () => void][] = [
      ['파일', () => edit('// 요청 전 변경\n')],
      ['CT 계약', () => fs.writeFileSync(y, fs.readFileSync(y, 'utf8').replace('"HI!"를', '"HI!!"를'))],
    ];
    for (const [name, change] of cases) {
      await fresh();
      put('thread-hold', '');
      await svc.start(WP, CT, { codexReview: true });
      check(`${name}: 검증 통과 뒤 스레드 준비 중`, (await until(() => opened() === 1)) && svc.store.getVerify(repo, WP, CT)!.results.every((r) => r.outcome === 'passed') && turns().length === 0);
      const before = JSON.stringify(svc.store.getVerify(repo, WP, CT));
      change();
      check(`${name}: 바꾸면 검증 결과가 무효`, !(await svc.changes(WP, CT)).verify.passed);
      drop('thread-hold');
      await until(() => !reviewing());
      await sleep(400);
      const v = await svc.changes(WP, CT);
      check(`${name}: turn/start 0회, 다시 검증하라는 이유 표시`, turns().length === 0 && v.codexReview?.status === 'skipped' && /다시 실행/.test(v.codexReview.reason ?? '') && !v.codexReview.findings, `${turns().length}회 · ${v.codexReview?.status} · ${v.codexReview?.reason}`);
      check(`${name}: 변경·검증 기록·로그 보존`, JSON.stringify(svc.store.getVerify(repo, WP, CT)) === before && fs.existsSync(v.verify.logFile!) && v.files.some((f) => f.path === 'src/strings.ts') && (await svc.conversation(WP, CT)).length === 1);
      await svc.verify(WP, CT);
      await verified(2);
      await until(() => turns().length > 0, 5000);
      await until(() => !reviewing());
      const after = (await cr())!;
      check(`${name}: 다시 검증해 통과하면 바뀐 내용을 1회 검토`, turns().length === 1 && after.status === 'done' && after.fresh && turns()[0].params.input[0].text.includes(name === '파일' ? '요청 전 변경' : 'HI!!'), `${turns().length}회 · ${after.status}`);
      svc.dispose();
    }

    // 요청 전에 취소하거나 요청 전 오류로 끝나면 같은 내용의 재검증을 막지 않는다.
    await fresh();
    put('thread-hold', '');
    await svc.start(WP, CT, { codexReview: true });
    await until(() => opened() === 1);
    svc.cancelCodexReview();
    drop('thread-hold');
    check('요청 전 취소: 보내지 않음', (await noTurn()) && (await cr())?.status === 'skipped' && /취소/.test((await cr())!.reason!));
    put('auth', 'logged-out');
    await svc.verify(WP, CT);
    await verified(2);
    await until(() => rec()?.review?.status === 'error');
    check('요청 전 로그인 오류: 실패로 표시', (await cr())?.status === 'error' && turns().length === 0);
    drop('auth');
    await svc.verify(WP, CT);
    await verified(3);
    await until(() => turns().length > 0, 5000);
    await until(() => !reviewing());
    check('같은 내용을 다시 검증하면 1회 검토', turns().length === 1 && (await cr())?.status === 'done');
    svc.dispose();
  },

  // 같은 로컬 상태를 읽은 앱 두 개가 같은 세션·같은 변경을 각각 검증한다.
  async twins() {
    for (const [name, hold] of [['동시에 준비', 'thread-hold'], ['한쪽이 검토하는 중', 'review-hold']] as const) {
      // 검증이 한 번 실패한 상태에서 두 번째 앱을 켜, 두 앱 모두 아직 검토하지 않은 같은 실행을 읽게 한다.
      let ok = '';
      await fresh((y) => {
        ok = path.join(tmp, `ok-${hold}`);
        const s = fs.readFileSync(y, 'utf8').replace('run: node scripts/check.mjs ct001', `run: node -e "process.exit(require('fs').existsSync('${ok.replace(/\\/g, '/')}')?0:1)"`);
        fs.writeFileSync(y, s);
      });
      await svc.start(WP, CT, { codexReview: true });
      await verified();
      const a = svc;
      const b = new WorkflowService(new LocalStore(storeDir));
      await b.openRepo(repo);
      fs.writeFileSync(ok, '');
      put(hold, '');
      const pass = (s: WorkflowService) => s.store.getVerify(repo, WP, CT)?.results.every((r) => r.outcome === 'passed') === true;
      const same = a.store.getSession(repo, WP, CT)!.sessionId === b.store.getSession(repo, WP, CT)!.sessionId;
      if (hold === 'thread-hold') {
        await Promise.all([a.verify(WP, CT), b.verify(WP, CT)]);
        await until(() => pass(a) && pass(b) && opened() === 2);
      } else {
        await a.verify(WP, CT);
        await until(() => turns().length === 1);
        await b.verify(WP, CT);
        await until(() => pass(b));
        await sleep(800);
      }
      const [va, vb] = [await a.changes(WP, CT), await b.changes(WP, CT)];
      check(`${name}: 두 앱의 검증이 같은 세션·변경에서 모두 통과`, same && va.verify.passed && vb.verify.passed && va.fingerprint === vb.fingerprint);
      drop(hold);
      await until(() => [a, b].every((s) => !s.activities.some((x) => x.kind === 'review')));
      await sleep(400);
      check(`${name}: 두 앱을 합쳐 turn/start 1회`, turns().length === 1, `${turns().length}회`);
      const views = [(await a.changes(WP, CT)).codexReview, (await b.changes(WP, CT)).codexReview];
      check(`${name}: 한쪽은 결과, 다른 쪽은 이유 표시`, views.filter((v) => v?.status === 'done').length === 1 && views.some((v) => v?.status === 'skipped' && /다른 앱 창/.test(v.reason ?? '')), JSON.stringify(views));
      await b.verify(WP, CT);
      await until(() => !b.activities.length);
      await sleep(600);
      check(`${name}: 다시 검증해도 추가 요청 없음`, turns().length === 1);
      edit('// 새 변경\n');
      await b.verify(WP, CT);
      await until(() => turns().length === 2);
      await until(() => !b.activities.length);
      check(`${name}: 새 변경은 새로 검토`, turns().length === 2 && (await b.changes(WP, CT)).codexReview?.status === 'done');
      b.dispose();
      a.dispose();
    }
  },

  async error() {
    const cases: [string, () => void, RegExp][] = [
      ['로그인 안 됨', () => put('auth', 'logged-out'), /로그인되어 있지 않아요/],
      ['사용량 한도', () => put('next.json', { mode: 'fail' }), /사용량 한도/],
      ['연결 끊김', () => put('next.json', { mode: 'crash' }), /연결이 끊겼어요/],
      ['다른 형식의 응답', () => put('next.json', { mode: 'garbage' }), /형식으로 읽지 못했어요/],
      ['읽기 전용이 아님', () => put('next.json', { mode: 'writable' }), /읽기 전용으로 열지 못해/],
    ];
    for (const [name, set, re] of cases) {
      await fresh();
      set();
      await svc.start(WP, CT, { codexReview: true });
      await ended();
      const v = await svc.changes(WP, CT);
      check(`${name}: 실패로 표시하고 변경·검증 보존`, v.codexReview?.status === 'error' && re.test(v.codexReview.reason ?? '') && !v.codexReview.findings && v.verify.passed && v.files.length === 2 && !v.blockers.length, v.codexReview?.reason);
      svc.dispose();
    }
  },

  async retry() {
    await fresh();
    put('next.json', { mode: 'fail' });
    await svc.start(WP, CT, { codexReview: true });
    await ended();
    check('실패한 검토는 다시 요청할 수 있다고 표시', (await cr())?.canRetry === true);
    await svc.verify(WP, CT);
    await verified(2);
    check('검증만 다시 하면 자동으로 다시 보내지 않음', await noTurn(1));
    // 같은 로컬 상태를 읽은 두 앱에서 함께 눌러도 요청은 한 번이다.
    const b = new WorkflowService(new LocalStore(storeDir));
    await b.openRepo(repo);
    await Promise.all([svc.retryCodexReview(WP, CT), b.retryCodexReview(WP, CT)]);
    await until(() => [svc, b].every((s) => !s.activities.length));
    const both = [await svc.changes(WP, CT), await b.changes(WP, CT)].map((v) => v.codexReview!);
    check('두 앱에서 다시 요청해도 한 번만 보냄', turns().length === 2 && both.filter((v) => v.status === 'done').length === 1, JSON.stringify(both));
    b.dispose();
    svc.dispose();

    await fresh();
    put('next.json', { mode: 'fail' });
    await svc.start(WP, CT, { codexReview: true });
    await ended();
    put('review-hold', '');
    await svc.retryCodexReview(WP, CT);
    await until(() => turns().length === 2);
    await expectError('검토 중에는 다시 요청할 수 없음', () => svc.retryCodexReview(WP, CT), /다시 요청할 수 있는/);
    svc.cancelCodexReview();
    drop('review-hold');
    check('취소한 검토도 다시 요청할 수 있음', (await cr())?.canRetry === true);
    await svc.retryCodexReview(WP, CT);
    await until(() => rec()?.review?.status === 'done');
    check('다시 요청해 결과를 받음', turns().length === 3 && (await cr())?.fresh === true && !(await cr())?.canRetry);
    await expectError('결과가 있으면 다시 요청하지 않음', () => svc.retryCodexReview(WP, CT), /다시 요청할 수 있는/);
    const saved = rec()!;
    svc.store.setSession(repo, WP, CT, { ...saved, review: { ...saved.review!, status: 'running', pid: process.ppid, startedAt: new Date().toISOString() } });
    check('다른 앱 창이 검토 중이면 다시 요청할 수 없음', (await cr())?.status === 'waiting' && !(await cr())!.canRetry && /다른 앱 창/.test((await cr())!.reason!));
    svc.dispose();
  },

  // 설계와 검토는 Codex 연결 하나를 함께 쓴다.
  async shared() {
    await fresh();
    put('review-hold', '');
    await svc.start(WP, CT, { codexReview: true });
    await until(() => turns().length === 1);
    const { id } = await svc.designCreate();
    const design = () => svc.design.view(repo, id);
    process.env.WF_CODEX_START_MS = '500';
    put('next.json', { mode: 'no-start' });
    svc.designSend(id, '안녕');
    await until(() => !design().running);
    delete process.env.WF_CODEX_START_MS;
    check('설계 요청이 응답하지 않아도 검토는 계속됨', /응답하지 않아요/.test(design().messages.at(-1)!.text) && reviewing() && rec()?.review?.status === 'running');
    const inits = () => log().filter((m) => m.method === 'initialize').length;
    svc.designSend(id, '다시');
    await until(() => !design().running);
    check('다음 설계 요청은 새 연결로 보냄', design().messages.at(-1)!.role === 'codex' && inits() === 2 && reviewing());
    put('next.json', { mode: 'ignore-interrupt' });
    svc.designSend(id, '오래');
    await until(() => !!design().partial);
    svc.design.cancel(id);
    check('중단에 답하지 않는 설계도 취소로 끝남', (await until(() => !design().running)) && /취소했어요/.test(design().messages.at(-1)!.text));
    drop('review-hold');
    await ended();
    check('검토는 결과까지 받음', (await cr())?.status === 'done');
    const open = (svc.design.codex as unknown as { open: Set<unknown> }).open;
    check('쓰지 않는 연결은 남기지 않음', await until(() => open.size === 0), String(open.size));
    svc.dispose();
  },

  async pure() {
    const file = (p: string, diff: string, more = {}): ChangedFile => ({ path: p, status: 'modified', category: 'allowed', extraAllowed: false, version: '', binary: false, diff, ...more });
    const pkg = { id: WP } as PackageDef;
    const task = { id: CT, title: 't', goal: 'g', doneWhen: [], allow: [] } as unknown as TaskDef;
    const text = buildReviewInput(pkg, task, [], [file('big.ts', 'x'.repeat(50_000)), file('small.ts', '+small'), file('a.uasset', '', { binary: true }), ...Array.from({ length: 5 }, (_, i) => file(`m${i}.ts`, 'y'.repeat(30_000)))], { items: [], fresh: true, passed: true });
    check('큰 diff는 이름만, 전체 크기 제한, 바이너리 표시', text.length < 125_000 && text.includes('+small') && /big\.ts.*직접 읽을 것/.test(text) && /m4\.ts.*직접 읽을 것/.test(text) && /a\.uasset.*검토하지 않음/.test(text), String(text.length));
    for (const raw of ['null', '{}', '{"summary":"x"}', '{"summary":"x","findings":[null]}', '{"summary":"x","findings":[{"severity":"big","title":"a","evidence":"b"}]}']) {
      await expectError(`잘못된 응답 거부: ${raw}`, async () => parseReview(projectRoot, raw), /형식으로 읽지 못했어요/);
    }
    const out = parseReview(projectRoot, JSON.stringify({ summary: 's', findings: [{ ...FINDING, file: '../밖.ts' }, { ...FINDING, file: path.join(projectRoot, 'package.json'), line: 1 }] }));
    check('저장소 밖 경로는 빼고 절대 경로는 상대로', !out.findings[0].file && out.findings[1].file === 'package.json' && out.findings[1].line === 1);
  },
};
void runParts(__filename, parts);
