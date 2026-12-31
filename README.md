# Workflow Manager

Windows에서 `.workflow/` 계획을 CT(Commit Task)와 WP(Work Package) 단위로 실행·검토하는 Electron + TypeScript 데스크톱 앱이다.

Claude Code 실행, 변경 Diff 확인, 자동·수동 검증, Commit, Push, GitHub PR 준비까지 한 흐름으로 관리한다. Merge는 GitHub에서 직접 수행하며, 앱은 연결된 PR의 실제 `MERGED` 상태를 확인해 WP 완료를 판정한다.

## 빠른 시작

1. `start.cmd`를 실행한다.
2. 환경 점검에서 Git, Claude Code, GitHub CLI 설치·로그인 상태를 확인한다.
3. `.workflow/`가 있는 대상 저장소를 선택한다.
4. 새 계획은 `새 WP`에서 Codex와 설계해 새 브랜치에 등록하고 `계획 변경 Commit`을 누른다. 밖에서 작성한 `.workflow/changes` 계획도 그대로 쓸 수 있다.
5. WP의 다음 CT를 실행하고 Diff와 검증 결과를 확인한다. 고칠 점이 있으면 `작업 대화`에서 같은 Claude 세션에 추가 작업을 지시한다.
6. 승인한 변경만 Commit·Push하고 모든 CT가 끝나면 PR을 준비한다.

PC별 설치와 로그인 절차는 [SETUP.md](SETUP.md)를 참고한다.

## 핵심 완료 기준

- **CT 완료:** Git 이력에 `Workflow-Package`와 `Workflow-Task` trailer가 있는 Commit이 존재한다.
- **WP 완료:** 앱에 연결된 GitHub PR이 실제 `MERGED` 상태다.
- CT 전체 Commit, Push 또는 PR 생성만으로는 WP가 완료되지 않는다.

## 기본 `.workflow` 구조

```text
.workflow/
├─ project.yaml
└─ changes/
   └─ WP-7K3M/
      ├─ package.yaml
      ├─ editor-guide.yaml       # Unreal 대상 WP에 필수
      └─ tasks/
         ├─ CT-001.yaml
         └─ CT-002.yaml
```

설정 예시와 CT/WP/Rebase/Stacked 규칙은 [docs/WORKFLOW.md](docs/WORKFLOW.md)에 있다. Unreal 대상 WP는 모두 `editor-guide.yaml`을 포함하며, [기본 템플릿](docs/templates/editor-guide.yaml)을 WP에 맞게 수정해 사용한다.

## 개발 명령

```powershell
npm run typecheck
npm run e2e:guide
npm run smoke:guide
```

전체 테스트 목록과 실제 Claude 호출 여부는 [docs/TESTING.md](docs/TESTING.md)를 먼저 확인한다. `npm run e2e`와 `npm run smoke:ui`는 설정에 따라 실제 Claude를 호출해 비용이 발생할 수 있다.

## 문서

- [SETUP.md](SETUP.md): PC별 설치와 실행 준비
- [docs/USER_GUIDE.md](docs/USER_GUIDE.md): 화면 상태, 브랜치 변경, Viewer 사용법
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): 코드 구조와 상태 소유권
- [docs/WORKFLOW.md](docs/WORKFLOW.md): Workflow 도메인 규칙과 YAML 형식
- [docs/TESTING.md](docs/TESTING.md): 테스트 선택, fake 도구, 비용 주의사항
- [docs/CURRENT_STATUS.md](docs/CURRENT_STATUS.md): 현재 미커밋 작업과 인계 상태
- [AGENTS.md](AGENTS.md): AI 작업 규칙과 문서 라우팅
