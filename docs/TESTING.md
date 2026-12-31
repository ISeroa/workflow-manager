# Testing

## 기본 원칙

- 기본 테스트는 `fake-claude`, `fake-codex`, `fake-gh`를 사용한다.
- 실제 Claude와 GitHub 쓰기 작업은 별도 통합 검증으로 취급한다.
- 캡처 실패와 기능 실패를 분리한다.
- 실행하지 않은 테스트를 통과로 기록하지 않는다.

## 테스트 선택

먼저 `npm run typecheck`를 실행하고 변경 영역에 맞는 테스트를 추가한다.

| 변경 영역 | E2E | Smoke |
| --- | --- | --- |
| Rebase | `e2e:rebase` | `smoke:rebase` |
| Stacked WP | `e2e:stack` | `smoke:stack` |
| WP 완료/PR Merge | `e2e:complete` | `smoke:complete` |
| PR 제목 | `e2e:prtitle` | `smoke:prtitle` |
| Editor Guide | `e2e:guide` | `smoke:guide` |
| PIE 위임·모델 사용량 | `e2e:pie` | `smoke:pie` |
| Claude 인증 실패·새 세션 재실행 | `e2e:retry` |  |
| 추가 작업·작업 대화·외부 변경 동기화·Commit 지문 | `e2e:followup` | `smoke:followup` |
| 한도 초기화 후 자동 재개·검증 결과 | `e2e:resume` | `smoke:resume` |
| CT별 Codex 자동 검토 | `e2e:review` | `smoke:review` |
| Codex 설계·초안 검사·새 브랜치 등록 | `e2e:codex` | `smoke:design` |
| 설정 저장·복원 |  | `smoke:settings` |
| 배지·Viewer·브랜치 변경 |  | `smoke:view` |
| 복구 안내 |  | `smoke:recovery` |
| 프로세스 격리 | `e2e:isolation` |  |
| 환경 점검 |  | `smoke:doctor` |

각 이름 앞에 `npm run`을 붙여 실행한다.

## 비용 주의

`smoke:ui`를 포함한 일반 자동 테스트는 `WF_TEST=1`과 `scripts/fake-claude.js`를 사용하며, fake 설정이 없으면 실제 Claude로 넘어가지 않고 실패한다.

설계와 코드 검토 테스트는 `WF_CODEX_EXE`에 지정한 `scripts/fake-codex.js`를 쓴다. `WF_TEST=1`에서는 `.js` 대체 실행 파일이 아니면 실제 Codex로 넘어가지 않고 실패한다. 실제 Codex 모델을 부르는 자동 테스트는 없다.

PIE 위임 테스트는 `WF_NARSHA_EXE`에 지정한 `scripts/fake-narsha.js`를 에디터 대신 쓴다. `WF_TEST=1`에서는 `.js`가 아니면 실제 에디터에 연결하지 않고 실패한다. 실제 모델이나 실제 에디터를 쓰는 PIE 자동 테스트는 없다.

`e2e:codex`, `e2e:pie`, `e2e:resume`, `e2e:review`, `e2e:stack`은 안에서 여러 묶음을 동시에 돌린다. 이들을 서로 겹쳐 실행하면 과부하로 시간 초과가 날 수 있다.

다음 명령만 실제 Claude를 사용하는 실환경 E2E다.

```powershell
npm run e2e
```

`WF_REAL_CLAUDE_E2E=1`을 명시하지 않으면 실행 전에 종료한다. 실제 Claude 검증은 목적, 호출 횟수, 예상 비용과 사용자의 명시적 승인을 먼저 정한다.

## 테스트 계층

- **Typecheck:** main과 renderer TypeScript 검사
- **E2E:** 테스트 Git 저장소와 로컬 bare 원격을 사용한 Core/Service 상태 전이 검사
- **Smoke:** 실제 Electron 창과 IPC를 통한 UI, 차단 문구, 재시작 복원, Viewer 검사
- **GitHub 읽기 전용:** PR 응답 필드와 상태 파싱 검사. 승인 없이 PR 생성·Merge는 하지 않음

## 결과 기록 예시

```text
typecheck: 통과
e2e:guide: 74/74
smoke:guide: 28/28
미실행: 실제 Claude E2E, 실제 GitHub PR 생성
한계: 캡처 환경 오류 원인 미확정
```
