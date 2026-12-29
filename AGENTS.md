# Workflow Manager Agent Instructions

## 기본 원칙

- 기본 응답과 설명은 한국어로 작성한다. 코드 식별자와 명령은 원문을 유지한다.
- 요청받지 않은 기능 구현, 리팩터링, Commit, Push, PR 생성은 하지 않는다.
- 기존 미커밋 변경은 사용자의 작업으로 간주하고 되돌리거나 덮어쓰지 않는다.
- 작업 전 `git status --short`를 확인하고, 요청 범위에 해당하는 파일만 수정한다.
- 기능 상태를 추측하지 않는다. 코드, Git 상태, 테스트 결과로 확인되지 않은 내용은 `확인 필요`로 표시한다.

## 프로젝트 개요

Workflow Manager는 Windows용 Electron + TypeScript 데스크톱 앱이다. 저장소의 `.workflow/` 계획을 CT(Commit Task)와 WP(Work Package) 단위로 실행하고, Claude Code 실행, Diff 검토, 검증, Commit, Push, GitHub PR 준비를 관리한다.

핵심 정의:

- CT 완료: `Workflow-Package`와 `Workflow-Task` Commit trailer가 Git 이력에서 확인된 상태
- WP 완료: 연결된 GitHub PR이 실제 `MERGED`로 확인된 상태
- 로컬 상태: `%APPDATA%\workflow-manager\state.json`에 저장되며 다른 PC와 공유되지 않음

## 문서 읽기 순서

모든 문서를 매번 읽지 않는다. 요청에 필요한 문서만 선택한다.

- 실행·사용법: `README.md`, `SETUP.md`
- 코드 구조와 책임: `docs/ARCHITECTURE.md`
- CT/WP/Rebase/Stacked/Editor Guide 규칙: `docs/WORKFLOW.md`
- 테스트 선택과 비용 주의사항: `docs/TESTING.md`
- 현재 미커밋 작업과 남은 결정: `docs/CURRENT_STATUS.md`

## 아키텍처 원칙

- `src/core`: Git, GitHub, Claude, workflow 해석, 검증, 로컬 상태 등 UI와 분리된 도메인 로직
- `src/main`: Electron main process, IPC 등록, 창과 smoke orchestration
- `src/preload`: 제한된 IPC API 노출
- `src/renderer`: React UI
- `src/shared`: main/preload/renderer가 공유하는 타입과 순수 규칙
- 핵심 차단 조건은 UI에만 두지 않고 서비스 계층에서도 검사한다.
- Git 상태와 Commit trailer가 완료 여부의 기준이다. 화면 캐시를 진실 소스로 사용하지 않는다.
- 자동 stash, 강제 checkout, `git reset --hard`, `git push --force`를 추가하지 않는다.

## WP 작성 규칙

- Unreal 대상 저장소에서 새 WP를 만들 때 `.workflow/changes/WP-XXXX/editor-guide.yaml`을 반드시 함께 작성한다.
- 모든 WP에 `before: PR` 최종 Unreal Editor/PIE 확인 step을 하나 이상 둔다.
- 에셋·Blueprint·Data Asset·Project Settings를 연결하거나 저장해 Git 변경이 생기면 해당 CT의 `before_commit: CT-ID` step으로 작성한다.
- `after: CT-ID`는 해당 CT Commit 뒤 Git 변경 없이 확인하는 절차에만 사용한다.
- 각 item은 `target`, `action`, `expected`, 필요한 `restart_editor`를 구체적으로 적는다.
- 실제 경로나 절차를 확정할 수 없으면 추측하지 말고 `확인 필요`로 보고한다.
- `verify.manual`과 중복하지 않고 에디터에서만 수행할 수 있는 절차를 작성한다.
- `docs/templates/editor-guide.yaml`을 기본으로 복사하되 placeholder를 그대로 남기지 않는다.

## 외부 도구와 비용 안전

- 테스트는 기본적으로 `fake-claude`와 `fake-gh`를 사용한다.
- `npm run e2e`는 실제 Claude를 호출하는 실환경 테스트이므로 사용자가 명시적으로 승인하지 않으면 실행하지 않는다.
- `smoke:ui`를 포함한 자동 테스트는 `WF_TEST=1`과 fake Claude를 사용하며, fake 설정이 없으면 실제 Claude로 넘어가지 않고 실패해야 한다.
- 실제 GitHub 쓰기 작업, PR 생성·Merge, 원격 Push는 명시적 승인 없이 수행하지 않는다.
- 실제 GitHub 확인이 필요하면 우선 읽기 전용 명령만 사용한다.

## 검증 원칙

- 작은 순수 로직 변경: 관련 `e2e:*` + `npm run typecheck`
- UI/IPC 변경: 관련 `smoke:*` + `npm run typecheck`
- Rebase/Stacked/완료 판정 변경: 해당 e2e와 smoke를 모두 실행한다.
- 캡처 실패는 기능 실패와 분리해 기록한다. 캡처가 실패해도 가능한 기능 검사는 계속한다.
- 실행하지 않은 테스트를 통과했다고 기록하지 않는다.
- 전체 명령과 비용 여부는 `docs/TESTING.md`를 따른다.

## 변경 완료 보고

1. 변경 결과
2. 수정 파일
3. 실행한 테스트와 결과
4. 실행하지 못한 검증 및 남은 위험

자동 Commit·Push·PR 생성은 하지 않는다.
