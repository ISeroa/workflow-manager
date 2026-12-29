# Current Status

기준: 2026-12-29, Asia/Seoul

## 저장소 상태

- 저장소: `D:\GameDevelop\workflow_manager`
- 브랜치: `main`
- 기능 변경은 Core, Electron/UI, 테스트 계층으로 나누어 Commit했다.
- Push와 PR 생성은 하지 않았다.
- 보존된 단계별 patch는 메인 체크아웃에 다시 적용하지 않는다.

## 적용 완료

- Rebase 완료 기록 보호와 복구 안내
- Stacked WP
- PR Merge 기반 WP 완료 처리
- PR 제목 규칙
- Unreal Editor Guide
- Editor Guide 체크 부분 갱신 (중간 체크는 카드만 갱신, 완료·완료 취소 때만 전체 갱신)
- 작업 대화(같은 세션 추가 작업), 포커스 복귀 기반 외부 변경 동기화, 검토 내용 지문 기반 Commit 차단 (2026-12-26)
- Claude 로그인 확인과 실패 세션의 새 세션 재실행
- Smoke 창 가림 방지 (`--smoke*` 실행에서만 Chromium 창 가림 감지를 끔)
- 설정 저장, Viewer, 실행 상태 UI
- fake Claude 격리와 `spawn EFTYPE` 제거
- 기능별 E2E와 Electron Smoke

## 확인된 테스트

- `typecheck`: 통과
- `e2e:isolation`: 13/13
- `e2e:guide`: 74/74 (2026-11-27, 체크 부분 갱신 반영 후)
- `e2e:prtitle`: 20/20
- `e2e:complete`: 28/28
- `e2e:rebase`: 74/74
- `e2e:stack`: 83/83
- `smoke:guide`: 28/28, 캡처 5/5 (2026-11-27, 중간 체크 전체 갱신 0회·완료/완료 취소 1회 확인)
- `smoke:prtitle`: 7/7
- `smoke:complete`: 13/13
- `smoke:stack`: 9/9
- `smoke:rebase`: 17/17
- `smoke:settings`: 14/14
- `smoke:view`: 61/61, 캡처 12/12 (`EFTYPE` 예외 제거 후 최종 재실행 통과)
- `smoke:recovery`: 8/8, 캡처 2/2
- `smoke:ui`: 15/15
- `smoke:doctor`: 10/10

추가 작업·외부 변경 동기화 반영 후 재실행 (2026-12-26): `typecheck` 통과, `e2e:followup` 44/44, `smoke:followup` 29/29, `e2e:guide` 74/74, `e2e:retry` 31/31, `e2e:isolation` 13/13, `e2e:prtitle` 20/20, `e2e:complete` 28/28, `e2e:rebase` 74/74, `e2e:stack` 83/83, `smoke:ui` 15/15, `smoke:view` 61/61, `smoke:guide` 28/28, `smoke:settings` 14/14, `smoke:complete` 13/13, `smoke:recovery` 8/8, `smoke:stack` 9/9, `smoke:rebase` 17/17, `smoke:prtitle` 통과. `smoke:doctor`는 실행하지 않았다.

- `smoke:guide` step 5는 다른 스모크와 동시에 실행했을 때 한 번 실패했고(27/28) 단독 재실행에서 통과했다. PR 화면이 다시 조회되는 순간과 클릭이 겹친 것으로 보이며 원인은 `확인 필요`다.

창 가림 방지 적용 후 실행 (2026-12-29): `typecheck` 통과, `smoke:guide` 28/28, `smoke:view` 61/61, `smoke:ui` 15/15, `smoke:followup` 29/29, `smoke:settings` 14/14, `smoke:complete` 13/13, `smoke:recovery` 8/8, `smoke:stack` 9/9, `smoke:rebase` 17/17. `smoke:doctor`는 실행하지 않았다.

- `smoke:prtitle`이 간헐적으로 실패하던 원인은 앱 시작 때의 PR 확인이 끝나면서 PR 정보를 비워 `PR 생성` 버튼이 잠시 꺼진 것이다. PR 준비 조건이 그대로인 갱신에서는 기존 정보를 유지하게 고치고 회귀 검사를 추가했다 (2026-12-29). 수정 후 `typecheck`, `smoke:prtitle` 7/7과 위 Smoke 9종을 다시 통과했다.

전체 회귀 뒤 fake Claude `EFTYPE` 제거를 적용했고 `typecheck`, `e2e:isolation`, `smoke:doctor`를 다시 통과했다.

## 남은 결정과 한계

- `smoke:doctor`가 실제 `winget`을 실행하는 경로의 격리
- 실제 Unreal Editor 검증 (대형 저장소·대형 에셋에서 포커스 동기화에 걸리는 시간 포함)
- 실제 Claude E2E
- 별도 승인 후 실제 GitHub PR·Merge 통합 검증
- 앱 밖에서 시작한 Rebase
- 로컬에만 저장되는 기록의 다른 PC 공유

## 다음 순서

1. `smoke:doctor` winget 실행 격리 설계
2. 승인 후 실제 GitHub 통합 검증
