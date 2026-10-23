// 테스트용 gh 대체. WF_GH_EXE에 이 파일을 지정하면 앱이 Node로 실행한다.
// 상태는 FAKE_GH_STATE(JSON 파일)에 남겨 테스트가 확인할 수 있게 한다.
// 테스트는 state.prs의 state/isDraft/mergedAt을 직접 바꿔 Merge·닫힘을 흉내 낸다.
// state.fail이 문자열이면 모든 명령을 그 메시지로 실패시킨다 (네트워크·인증 오류 흉내).
const fs = require('node:fs');

const stateFile = process.env.FAKE_GH_STATE;
const state = stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { prs: [], calls: [] };
const args = process.argv.slice(2);
state.calls.push(args);
const save = () => stateFile && fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
// --json에 요청한 필드만 돌려준다 (gh와 같은 방식). head/base는 headRefName/baseRefName으로 노출한다.
const pick = (p) => {
  const full = { ...p, headRefName: p.head, baseRefName: p.base, mergedAt: p.mergedAt ?? null, closedAt: p.closedAt ?? null };
  const fields = (opt('--json') ?? '').split(',').filter(Boolean);
  return fields.length ? Object.fromEntries(fields.map((f) => [f, full[f] ?? null])) : full;
};

if (typeof state.fail === 'string') {
  save();
  process.stderr.write(`${state.fail}\n`);
  process.exit(1);
}

if (args[0] === 'pr' && args[1] === 'list') {
  const head = opt('--head');
  process.stdout.write(JSON.stringify(state.prs.filter((p) => p.head === head).map(pick)));
} else if (args[0] === 'pr' && args[1] === 'view') {
  const pr = state.prs.find((p) => p.number === Number(args[2]));
  if (!pr) {
    save();
    process.stderr.write(`GraphQL: Could not resolve to a PullRequest with the number of ${args[2]}.\n`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(pick(pr)));
} else if (args[0] === 'pr' && args[1] === 'create') {
  const number = state.prs.length + 1;
  const url = `https://github.example/test/repo/pull/${number}`;
  state.prs.push({
    number,
    url,
    state: 'OPEN',
    isDraft: args.includes('--draft'),
    title: opt('--title'),
    head: opt('--head'),
    base: opt('--base'),
    body: fs.readFileSync(opt('--body-file'), 'utf8'),
  });
  process.stdout.write(`Creating pull request\n${url}\n`);
} else {
  save();
  process.stderr.write(`fake-gh: 지원하지 않는 명령 ${args.join(' ')}\n`);
  process.exit(1);
}
save();
