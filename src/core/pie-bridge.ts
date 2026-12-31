// 모델 CLI가 stdio MCP 서버로 띄우는 중계. 앱이 연 파이프와 줄 단위로 주고받기만 하고, 도구와 권한은 모두 앱(pie.ts)이 정한다.
import net from 'node:net';

const pipe = net.connect(process.argv[2]);
process.stdin.pipe(pipe);
pipe.pipe(process.stdout);
pipe.on('error', () => process.exit(1));
pipe.on('close', () => process.exit(0));
