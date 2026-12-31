# Architecture

## 기술 구성

Workflow Manager는 Electron, TypeScript, React, Vite, YAML로 구성하며 Git CLI, GitHub CLI, Claude Code CLI를 연동한다.

## 디렉터리 책임

| 경로 | 책임 |
| --- | --- |
| `src/core` | Workflow 해석, Git/GitHub/Claude 실행, 검증, 상태 판정, 로컬 저장소 |
| `src/main` | Electron main process, IPC 등록, 창 관리, smoke orchestration |
| `src/preload` | Renderer에 허용된 IPC API만 노출 |
| `src/renderer` | React 화면과 사용자 입력 |
| `src/shared` | 프로세스 사이 공유 타입과 순수 규칙 |
| `scripts` | E2E, smoke, fake 도구, 테스트 저장소 생성 |

## 주요 모듈

- `src/core/workflow.ts`: `.workflow` YAML 로드와 스키마 검증
- `src/core/status.ts`: Commit trailer 기반 CT 완료 판정
- `src/core/prlink.ts`, `src/core/gh.ts`: GitHub PR 연결과 Merge 상태 확인
- `src/core/verify.ts`: 검증 실행과 작업 내용 fingerprint (`treeState`: HEAD + 변경 파일별 내용 해시. 크기·시각이 같은 파일은 다시 읽지 않는다)
- `src/core/conversation.ts`: 세션 로그 파일의 머리글·요청·종료 기록 형식과 작업 대화 복원
- `src/core/git.ts`: 공통 Git 실행과 status 파싱
- `src/core/rebase.ts`: Rebase 상태, patch equivalence, force-with-lease
- `src/core/stack.ts`: Stacked WP parent, anchor, backup 계산
- `src/core/service.ts`: CT 실행부터 PR 준비까지 조정하고 차단 조건을 최종 검사
- `src/core/claude.ts`, `prompt.ts`: 제한된 Claude 실행과 프롬프트 생성
- `src/core/codex.ts`: 로컬 `codex app-server` 연결 (stdio JSONL). 스레드와 turn을 모두 읽기 전용·승인 없음으로 열고 사용자의 MCP 서버·앱·플러그인을 끈다. ChatGPT 로그인이면 설정된 모델이 `model/list`에 있는지 요청 전에 확인한다
- `src/core/drafts.ts`: Codex 응답 형식, 초안 → WP 파일 변환, 기준 Commit의 `.workflow`와 합친 로더 검사, 초안 저장
- `src/core/design.ts`: 설계 대화와 초안 상태. 저장소에 쓰지 않는다 (등록은 `WorkflowService.designRegister`)
- `src/core/review.ts`: CT 코드 검토의 지침·요청 본문(크기 제한 포함)·응답 형식과 해석. 시작 조건과 기록은 `WorkflowService.autoReview`, 연결은 설계와 같은 `CodexClient`를 쓰되 스레드는 따로 연다
- `src/core/pie.ts`: PIE 위임 실행 한 번. 저장소 `.mcp.json`의 NarshaMCP에 앱이 직접 연결하고, 모델에는 정해진 `pie_*` 도구만 MCP로 내놓는다. 사전 확인, 모델을 부르기 전의 PIE 시작과 구성 확인, 앱이 시작한 PIE의 소유권과 정리, 근거 기록과 판정, 에디터 잠금을 맡는다
- `src/core/pie-bridge.ts`: 모델 CLI가 stdio MCP 서버로 띄우는 중계. 앱의 파이프와 줄을 주고받기만 한다
- `src/core/usage.ts`: Claude·Codex 사용량 응답을 같은 형식으로 바꾸고 만료를 판단한다. 조회는 `claude.ts`의 `claudeUsage`와 `CodexClient.usage`
- `src/main/index.ts`: IPC, 창, 읽기 전용 Viewer, 종료 정책
- `src/preload/index.ts`: `WfApi` 노출
- `src/shared/types.ts`: 프로세스 사이 공유 타입
- `src/renderer/App.tsx`, `Viewer.tsx`, `Conversation.tsx`, `Design.tsx`, `Pie.tsx`: 메인 UI, 로그·Diff Viewer, 작업 대화, 새 WP 설계, PIE 위임 창과 결과

핵심 차단 조건은 Renderer 표시만 믿지 않고 `WorkflowService`에서도 다시 검사한다.

## 상태의 진실 소스

| 상태 | 기준 |
| --- | --- |
| CT 완료 | `Workflow-Package`, `Workflow-Task` Commit trailer |
| WP 완료 | 연결된 GitHub PR의 실제 `MERGED` 상태 |
| 브랜치·충돌·작업 트리 | 현재 Git 상태 |
| Stacked 관계·Rebase 보호·PR 연결 | `%APPDATA%\workflow-manager\state.json` |
| Claude 세션·검증 결과·화면 설정 | `%APPDATA%\workflow-manager\` |
| 한도 초기화 재개 예약 | `state.json` 세션 기록의 `wait` (재개 시각, 브랜치·HEAD, 작업 트리 지문, 실행 설정) |
| Codex 코드 검토 | `state.json` 세션 기록의 `review` (실행 횟수, 작업 트리 지문, CT 계약, 결과). CT를 Commit하면 세션 기록과 함께 지운다. 요청을 보낼 권한은 `claims\review-<해시>` 파일을 먼저 만든 앱 하나만 가진다. 사용자가 다시 요청하면 횟수(`attempt`)를 해시에 더해 새 권한을 쓴다 |
| WP 설계 초안 | `%APPDATA%\workflow-manager\drafts\<id>.json` (대화, 스레드 ID, WP 파일 내용). 등록 전까지 유일한 원본 |
| 작업 대화 | `%APPDATA%\workflow-manager\logs\<WP>_<CT>_<세션>.ndjson` (`state.json`에는 저장하지 않음) |
| 검토한 내용 | `ChangesView.fingerprint`. 확인 체크와 Commit 요청이 이 값에 묶임 |
| 현재 실행 중 작업 | main process 메모리 |

로컬 상태는 같은 PC의 단일 담당자를 전제로 한다. 다른 PC와 자동 동기화되지 않으며 앱 밖에서 시작한 Rebase는 보호 범위 밖이다.

## 핵심 불변 조건

1. Git 상태가 깨끗하지 않거나 다른 Git 작업이 진행 중이면 전환·Rebase를 시작하지 않는다.
2. Rebase 전 완료 CT가 이후 이력에서 사라지면 자동 완료로 추정하지 않고 `확인 필요`로 차단한다.
3. Stacked WP의 최종 대상 이동은 선행 PR의 실제 Merge 확인 뒤에만 허용한다.
4. Editor Guide와 `.workflow` 오류는 UI와 서비스 양쪽에서 차단한다.
5. 완료 WP는 다시 실행하지 않고 되돌리기나 보완은 새 WP로 처리한다.
6. `CommitRequest.reviewed`가 현재 작업 트리 지문과 다르면 Commit하지 않는다. 스테이징 뒤 다시 확인한 index만 Commit한다.
7. 재개 예약은 `claims/` 파일로 권한을 가져온 앱만 실행하거나 취소한다. 브랜치·HEAD·작업 트리·CT 실행 설정이 대기 시작 때와 다르면 실행하지 않는다.
8. WP 초안은 새 브랜치로 전환된 것을 확인한 뒤에만 기록하고, 완성된 폴더를 한 번에 옮긴다. 기존 브랜치는 다시 쓰지 않는다.
9. 자동 stash, 강제 checkout, 변경 폐기, `git push --force`를 사용하지 않는다.
