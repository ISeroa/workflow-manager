// 묶음(part)으로 나눈 E2E의 공용 도우미. 묶음마다 저장소와 저장 폴더를 따로 써서 동시에 돌린다.
import { spawn } from 'node:child_process';
import os from 'node:os';

/** 이 프로세스가 맡은 묶음. 비어 있으면 모든 묶음을 나눠 돌리는 부모 프로세스다. */
export const part = process.argv[2] ?? '';
let failed = false;

export function check(name: string, ok: boolean, detail?: string) {
  failed ||= !ok;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

export async function expectError(name: string, fn: () => unknown, pattern: RegExp) {
  try {
    await fn();
    check(name, false, '오류가 나지 않았어요');
  } catch (e) {
    const m = (e as Error).message;
    check(name, pattern.test(m), m.replace(/\n/g, ' ').slice(0, 220));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(fn: () => boolean, ms = 15_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(30);
  }
  return false;
}

export async function runParts(file: string, parts: Record<string, () => Promise<void>>) {
  if (part) {
    try {
      await parts[part]();
    } catch (e) {
      check(`${part} 실행`, false, (e as Error).stack);
    }
    process.exit(failed ? 1 : 0);
  }
  const names = Object.keys(parts);
  let passed = 0;
  let total = 0;
  const worker = async () => {
    for (let name = names.shift(); name; name = names.shift()) {
      const child = spawn(process.execPath, [file, name], { stdio: ['ignore', 'pipe', 'inherit'] });
      let text = '';
      child.stdout.on('data', (d) => (text += d));
      const code = await new Promise<number | null>((r) => child.on('close', r));
      console.log(`── ${name}\n${text.trimEnd()}`);
      passed += (text.match(/^PASS/gm) ?? []).length;
      total += (text.match(/^(PASS|FAIL)/gm) ?? []).length;
      failed ||= code !== 0;
    }
  };
  await Promise.all(Array.from({ length: Math.max(2, Math.min(6, Math.floor(os.cpus().length / 2))) }, worker));
  console.log(`\n${passed}/${total} 통과`);
  process.exit(failed ? 1 : 0);
}
