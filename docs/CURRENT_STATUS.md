# Current Status

기준: 2027-01-01, Asia/Seoul

## 저장소 상태

- 저장소: `D:\GameDevelop\workflow_manager`
- 브랜치: `main`
- 기능 변경은 Core, Electron/UI, 테스트 계층으로 나누어 Commit했다.
- PR #1(`feat/codex-design-auto-resume` → `main`)을 2027-01-01에 Merge했다 (Merge Commit `db8d300`). 작업 브랜치는 로컬과 원격에서 지웠다.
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
- 한도 초기화 후 자동 재개와 자동 검증 결과·시작 오류 표시 (2026-12-29)
- 앱 안의 Codex WP 설계, 초안 미리 보기, 새 브랜치 등록 (2026-12-29)
- CT별 Codex 자동 코드 검토 (2026-12-30)
- Editor Guide의 PIE 위임과 모델별 사용량 표시 (2026-12-30)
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

한도 초기화 후 자동 재개와 앱 안의 Codex WP 설계 반영 후 실행 (2026-12-29): `typecheck` 통과, `e2e:resume` 48/48, `e2e:codex` 75/75, `e2e:retry` 31/31, `e2e:guide` 74/74, `e2e:isolation` 13/13, `e2e:followup` 44/44, `e2e:prtitle` 20/20, `e2e:complete` 28/28, `e2e:rebase` 74/74, `e2e:stack` 83/83, `smoke:resume` 12/12, `smoke:design` 13/13, `smoke:guide` 28/28, `smoke:followup` 29/29, `smoke:stack` 9/9, `smoke:recovery` 8/8, `smoke:rebase` 17/17, `smoke:view` 63/63, `smoke:complete` 13/13, `smoke:prtitle` 7/7, `smoke:settings` 14/14, `smoke:doctor` 11/11, `smoke:ui` 15/15.

Codex 설계 기준 전달, 모델 사전 확인, 진행 표시 수정 후 실행 (2026-12-30): `typecheck` 통과, `e2e:codex` 98/98, `e2e:resume` 48/48, `e2e:retry` 31/31, `e2e:guide` 74/74 (재실행), `e2e:isolation` 13/13, `e2e:followup` 44/44, `e2e:prtitle` 20/20, `e2e:complete` 28/28, `e2e:rebase` 74/74, `e2e:stack` 83/83, `smoke:design` 15/15, `smoke:ui` 15/15, `smoke:doctor` 11/11, `smoke:settings` 14/14. 나머지 smoke는 다시 실행하지 않았다.

코드 리뷰에서 찾은 9건(재개 예약의 취소·권한 회수·일시 오류 재시도·시계 차이, 초안 저장 실패와 편집 보존, base 누락, 다른 드라이브 worktree 등록, Codex 요청 구분) 수정 후 실행 (2026-12-30): `typecheck` 통과, `e2e:resume` 59/59, `e2e:codex` 109/109, `e2e:retry` 31/31, `e2e:guide` 74/74, `e2e:isolation` 13/13, `e2e:followup` 44/44, `e2e:prtitle` 20/20, `e2e:complete` 28/28, `e2e:rebase` 74/74, `e2e:stack` 83/83, `smoke:design` 16/16, `smoke:resume` 12/12, `smoke:ui` 15/15, `smoke:guide` 28/28, `smoke:followup` 29/29, `smoke:stack` 9/9, `smoke:recovery` 8/8, `smoke:rebase` 17/17, `smoke:view` 63/63, `smoke:complete` 13/13, `smoke:prtitle` 7/7, `smoke:settings` 14/14, `smoke:doctor` 11/11. 다른 드라이브 worktree는 `EXDEV` 오류를 흉내 내 확인했고 실제 두 드라이브로는 확인하지 않았다.

CT별 Codex 자동 검토 추가 후 실행 (2026-12-30): `typecheck` 통과, `e2e:review` 49/49, `smoke:review` 14/14, `e2e:resume` 59/59, `e2e:codex` 109/109, `e2e:retry` 31/31, `e2e:guide` 74/74, `e2e:isolation` 13/13, `e2e:followup` 44/44, `e2e:prtitle` 20/20, `e2e:complete` 28/28, `e2e:rebase` 74/74, `e2e:stack` 83/83, `smoke:resume` 12/12, `smoke:design` 16/16, `smoke:ui` 15/15, `smoke:guide` 28/28, `smoke:followup` 29/29, `smoke:stack` 9/9, `smoke:recovery` 8/8, `smoke:rebase` 17/17, `smoke:view` 63/63, `smoke:complete` 13/13, `smoke:prtitle` 7/7, `smoke:settings` 14/14, `smoke:doctor` 11/11.

Codex 검토 요청 직전 재확인과 앱 여러 개의 중복 요청 방지 추가 후 실행 (2026-12-30): `typecheck` 통과, `e2e:review` 72/72, `e2e:resume` 59/59 (재실행), `e2e:codex` 109/109, `e2e:retry` 31/31, `e2e:guide` 74/74, `e2e:isolation` 13/13, `e2e:followup` 44/44, `e2e:complete` 28/28, `smoke:review` 14/14, `smoke:resume` 12/12, `smoke:design` 16/16, `smoke:followup` 29/29. `e2e:resume`은 다른 테스트와 함께 돌 때 `race2`의 테스트 저장소를 다시 만드는 명령이 한 번 실패했다. 원인은 확인하지 못했고, 단독으로 `race2` 3회와 전체를 다시 돌려 통과했다. 나머지 e2e·smoke는 다시 실행하지 않았다.

PIE 위임 Commit `337ed23` 기준 실행 (`pie`·`guide`는 2026-12-30, 나머지는 2027-01-01): `typecheck` 통과, `e2e:pie` 108/108, `e2e:guide` 74/74, `e2e:review` 72/72, `e2e:codex` 109/109, `e2e:resume` 59/59, `e2e:retry` 31/31, `e2e:followup` 44/44, `e2e:isolation` 13/13, `e2e:rebase` 74/74, `e2e:stack` 83/83, `e2e:complete` 28/28, `e2e:prtitle` 20/20, `smoke:pie` 31/31, `smoke:guide` 28/28, `smoke:followup` 29/29, `smoke:ui` 15/15, `smoke:review` 14/14, `smoke:resume` 12/12, `smoke:design` 16/16, `smoke:view` 61/61, `smoke:rebase` 17/17, `smoke:complete` 13/13, `smoke:stack` 9/9, `smoke:recovery` 8/8, `smoke:prtitle` 7/7, `smoke:settings` 14/14, `smoke:doctor` 10/10. 실제 Claude를 부르는 `npm run e2e`는 실행하지 않았다. E2E를 4개씩 겹쳐 돌리면 과부하로 실패할 수 있다.

PR #1 코드 검토에서 찾은 14건을 고친 뒤 실행 (2027-01-01): `typecheck` 통과, `e2e:pie` 121/121, `e2e:codex` 117/117, `e2e:review` 85/85, `e2e:resume` 61/61, `e2e:guide` 74/74, `e2e:rebase` 74/74, `e2e:stack` 83/83, `e2e:complete` 28/28, `e2e:followup` 44/44, `e2e:retry` 31/31, `e2e:isolation` 13/13, `e2e:prtitle` 20/20, `smoke:pie` 33/33, `smoke:design` 17/17, `smoke:review` 15/15, 나머지 smoke 12종 통과.

실제 CLI와는 모델을 부르지 않는 범위만 확인했다 (Claude Code 2.1.341, codex-cli 0.180.0): 사용량 조회, 제한된 PIE 도구 서버 연결, 가짜 에디터를 쓴 Codex의 도구 호출.

전체 회귀 뒤 fake Claude `EFTYPE` 제거를 적용했고 `typecheck`, `e2e:isolation`, `smoke:doctor`를 다시 통과했다.

## 남은 결정과 한계

- `smoke:doctor`가 실제 `winget`을 실행하는 경로의 격리
- 실제 Unreal Editor 검증 (대형 저장소·대형 에셋에서 포커스 동기화에 걸리는 시간 포함)
- 실제 Claude E2E
- 실제 Claude의 한도 거절(`rate_limit_event` `rejected`) 응답과 그 뒤 재개. 공식 스키마에 맞춘 fake 이벤트로만 확인했다
- 실제 Codex: 2026-12-30 LB에서 codex-cli 0.180.0·`gpt-6.2-sol`로 설계 요청을 두 번(기준 전달 수정 전후 1회씩) 보내 각각 약 1분 만에 초안을 받았고, 등록 전 검사 오류가 없었다 (`before: PR` 단계 없음 경고 1건, LB·LB-wiki 변경 없음). 수정 뒤에는 저장소 파일을 모두 기준 Commit(`origin/master`)에서 읽었다. Git에 올리지 않은 `CLAUDE.md`를 작업 트리에서 읽으라는 안내는 그 뒤에 추가해 실제 모델로 확인하지 않았다. 스레드 이어가기, 대화로 초안 수정, 실제 등록도 확인하지 않았다
- `e2e:guide`가 다른 테스트와 동시에 돌 때 테스트의 `git checkout`이 `index.lock`과 겹쳐 한 번 중단됐다. 단독 재실행은 74/74 통과했다
- 실제 Codex로 CT 코드를 검토하는 것 (응답 품질, 출력 형식 수용, 걸리는 시간). fake Codex로만 확인했다
- 실제 LB PIE 위임 (2026-12-30, NarshaMCP 0.14.7, 처음 두 항목은 `Lvl_GameplayTest`). LB에는 시험 설정을 남기지 않았다
  - Standalone: Claude가 이동 입력 전후 위치(X 0 → 511.767, Y 0 유지)를 읽고 `통과`로 보고했다. 캡처와 앱의 PIE 종료도 동작했다
  - Listen Server + Client 1: 모델 없이 구성 되읽기, 쪽별 플레이어 상태, client1 Attribute, 종료를 확인했다. **입력은 되지 않는다.** NarshaMCP가 PIE 월드가 둘 이상이면 `SINGLE_PIE_REQUIRED`로 거부한다. 앱은 `inputs`가 있는 멀티플레이 항목을 모델을 부르기 전에 이유를 보이고 막는다. 관찰만 하는 항목은 맡길 수 있다
  - Listen Server + Client 1 관찰 (`Lvl_Stage01_Elite_Blockout`, 앱 화면에서 실행): Codex가 server와 client1의 로컬 플레이어 Pawn을 각각 읽고 `통과`로 보고했다. 시험용 안내 step은 LB에서 다시 뺐다
  - 에디터를 켠 뒤 첫 PIE는 네 번 중 세 번 `PIE_MAP_QUERY_FAILED`로 실패했다. 그래서 앱이 모델을 부르기 전에 PIE를 열어 확인하고, 이 오류면 한 번 더 열게 했다. 세 번째 실패 때 `stop_play`가 10초 시간 초과로 돌아와 다시 열지 못해, 이제 종료 응답이 시간을 넘기면 PIE가 끝났는지 최대 30초 확인한 뒤 다시 연다. 고친 뒤 새로 켠 에디터에서는 첫 PIE가 한 번에 열려 **다시 여는 경로는 가짜 에디터로만 확인했다**
  - 시험에서 찾아 고친 것: PIE 시작과 로그 조회의 인자 이름, 결과 뒤에 붙는 안내 문장, 구성 확인 실패 뒤 정리, 투명하게 저장되던 캡처, 어느 창인지 모르는 캡처를 한쪽의 근거로 기록하던 것
  - 남은 확인: 멀티플레이 입력 방법, 실제 에디터에서 첫 PIE 실패 뒤 다시 열기, 실제 에디터에서 취소, NavMesh 상태. LB 작업 브랜치의 editor-guide에는 아직 `pie` 설정이 없다
- 실제 Codex 설계 응답의 `pie` (2027-01-01, codex-cli 0.180.0·`gpt-6.2-sol`, 요청 1회): 서버가 응답 형식을 받았고 약 1분 만에 `pie` 항목 두 개(Standalone 입력, Listen Server + Client 1 관찰)가 든 초안을 돌려줬다. 등록 전 검사 오류와 경고는 없었고 등록하지 않았다
- 검토 뒤 고친 것 중 실제 환경에서 남은 확인: 재설계 때 실제 Codex가 `pie`를 그대로 옮기는지, 읽기 전용 세션에서 `features.hooks`를 끄면 사용자의 hook이 실행되지 않는지, PIE가 닫히는 중에 기다렸다가 다시 여는지
- 실제 LB에서 WP 등록부터 첫 CT 빌드까지
- 별도 승인 후 실제 GitHub PR·Merge 통합 검증
- 앱 밖에서 시작한 Rebase
- 로컬에만 저장되는 기록의 다른 PC 공유

## 다음 순서

1. `smoke:doctor` winget 실행 격리 설계
2. 승인 후 실제 GitHub 통합 검증
