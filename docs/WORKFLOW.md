# Workflow Rules

## 완료 기준

- **CT:** 하나의 검토 가능한 Commit 작업
- **WP:** 여러 CT를 하나의 PR로 전달하는 작업 단위
- **CT 완료:** WP·CT 값이 정확히 일치하는 Commit trailer가 Git 이력에 존재
- **WP 완료:** 연결된 GitHub PR이 실제 `MERGED`

Push, PR 생성 또는 작업 트리 유사성만으로 완료를 추정하지 않는다.

## 기본 흐름

1. 기본 브랜치에서 `.workflow/changes/WP-XXXX/` 계획을 작성한다.
2. 앱에서 WP 작업 브랜치와 계획 Commit을 준비한다.
3. 다음 CT를 Claude에 실행한다.
4. Diff, 자동 검증, 사람 확인 항목을 검토한다.
5. 승인한 CT만 Commit·Push한다.
6. 모든 CT와 Editor Guide를 마치면 통합 검증 후 PR을 준비한다.
7. GitHub에서 Merge한 뒤 앱이 실제 `MERGED`를 확인하면 WP가 완료된다.

## 추가 작업과 작업 대화

- CT를 실행한 뒤 Commit 전까지 같은 Claude 세션(`--resume`)으로 추가 작업을 반복해서 지시한다. 요청마다 새 CT·새 세션·Commit을 만들지 않는다.
- 실행 중에는 보낼 수 없지만 다음 요청을 미리 쓸 수 있다. 접수되면 입력창을 비우고, 접수에 실패하면 내용을 남긴다. 자동 대기열은 없다.
- 브랜치나 HEAD가 실행 때와 달라지면 세션을 이어가지 않는다. 추가 작업은 CT의 허용 경로를 넓히지 않으며, 범위 밖 경로는 거부 목록에서 사용자가 허용한다.
- 대화는 세션별 로그 파일에서 복원하므로 앱 재시작과 CT Commit 뒤에도 볼 수 있다. 새 세션으로 재실행하면 이전 세션과 구분해 표시한다.
- 요청을 기록하지 않던 이전 버전의 실행은 응답만 보이고, 요청은 기록이 없다고 표시한다.

## 변경 동기화와 Commit

- 검토 중인 CT의 변경 목록은 창이 포커스를 얻을 때, Claude 실행·검증이 끝날 때, `새로고침`을 누를 때 다시 읽는다. Claude와 GitHub는 호출하지 않으며, 지속적인 파일 감시나 주기적 조회는 하지 않는다.
- 마지막으로 본 뒤 달라진 파일은 `[신규]`, `[추가 변경]`으로 표시한다. 누가 바꿨는지는 Git으로 알 수 없으므로 표시하지 않는다.
- 사람 확인·범위 밖·보호 경로·바이너리 확인 체크와 자동 검증 결과는 확인할 때의 작업 트리 내용에 묶인다. 내용이 실제로 바뀌면 무효가 되고, 포커스 복귀·새로고침·스테이징만으로는 유지된다. Editor Guide 확인 기록은 이 규칙과 무관하다.
- Commit 요청에는 화면에서 검토한 내용의 지문을 함께 보낸다. 서비스가 스테이징 전후로 지금 내용과 비교해 다르면 Commit을 중단한다. 이때 파일과 스테이징은 되돌리지 않는다.

## 설정 구조

```text
.workflow/
├─ project.yaml
└─ changes/
   └─ WP-7K3M/
      ├─ package.yaml
      ├─ editor-guide.yaml       # 선택
      └─ tasks/
         ├─ CT-001.yaml
         └─ CT-002.yaml
```

```yaml
# project.yaml
base: main
mode: team
remote: origin
protected: [Content/**, "*.uproject"]
commands:
  build: '"%UE_ROOT%\Engine\Build\BatchFiles\Build.bat" LBEditor Win64 Development -Project="%CD%\LB.uproject" -WaitMutex'
verify_timeout_minutes: 60
claude:
  max_turns: 40
  timeout_minutes: 30
  model: opus
pr_title:
  style: conventional
  types: [feat, fix, refactor, docs, test, chore]
  scopes: [monster, ui]
  require_scope: false
```

```yaml
# package.yaml
id: WP-7K3M
title: 근거리 기본 공격
branch: feat/wp-7k3m-melee-attack
base: main
description: PR 본문 설명
pr_type: feat
pr_scope: monster
verify:
  - use: build
  - manual: 2인 멀티에서 체력이 동일하게 감소한다
```

```yaml
# tasks/CT-001.yaml
id: CT-001
title: 서버 권한 피해 처리
goal: 서버에서 근거리 판정 후 피해 GE를 적용한다.
done_when:
  - 클라이언트에서 피해 GE를 직접 적용하지 않는다
allow: [Source/LB/Combat/**]
context: [Source/LB/Attributes/LBHealthSet.h]
verify:
  - name: 빌드
    use: build
  - manual: PIE에서 피격 이펙트가 한 번 재생된다
```

## 경로 정책

- `.workflow/**`는 항상 보호 경로다.
- `protected`는 Claude가 수정할 수 없고 사용자 승인으로도 해제하지 않는다.
- `allow`는 정상 편집 범위다.
- 그 외 경로는 사용자의 명시적 승인이 필요하다.
- 사람이 직접 바꾼 보호 파일은 확인 후 Commit할 수 있지만 `.workflow/**`는 작업 Commit과 분리한다.
- `.uasset`, `.umap` 등 바이너리는 직접 확인 뒤에만 Commit한다.

## Editor Guide

`editor-guide.yaml`은 CT 사이의 에디터 설정과 PIE 절차를 기록한다.

```yaml
steps:
  - id: E01
    after: CT-002
    title: 공격 에셋 연결
    items:
      - target: /Game/LB/Character/BP_MeleeMonster
        action: 공격 Ability와 Data Asset 연결
        expected: 필요한 참조가 지정되어 있음
  - id: E02
    before: PR
    title: 최종 PIE 확인
    items:
      - action: Listen Server + Client에서 확인
        expected: 공격 방향과 피해가 정상 동기화됨
```

- `after: CT-ID`는 해당 CT Commit 뒤, `before: PR`은 PR 생성 전에 확인한다.
- 미확인 단계는 뒤 CT 또는 PR 생성을 차단한다.
- 체크는 사람의 확인 기록일 뿐 다른 검증·Commit을 대신하지 않는다.
- `verify.manual`과 같은 내용을 중복 작성하지 않는다.
- step 내용, 관련 CT 내용 또는 앱 Rebase가 바뀌면 확인 기록을 무효화한다.
- 안내 원문은 Claude 실행·추가 작업 프롬프트에 넣지 않는다.

## PR 제목

- 대상 저장소의 `project.yaml` `pr_title` 규칙을 따른다.
- 초안은 WP 제목과 `pr_type`, `pr_scope`로 만든다.
- 규칙이 없으면 형식을 임의로 확정하지 않는다.
- 입력 중과 PR 생성 직전에 검사하며 Claude를 호출하지 않는다.

## Rebase

- 현재 WP 브랜치, 깨끗한 작업 트리, 진행 중 작업이 없는 경우에만 시작한다.
- 충돌은 외부 에디터에서 해결하고 `git add` 후 계속하거나 취소한다.
- 자동 충돌 해결, stash, skip은 하지 않는다.
- 성공 뒤 CT 완료를 trailer로 다시 계산하고 검증·Editor Guide 확인을 무효화한다.
- Push는 자동 실행하지 않는다. 필요하면 확인된 원격 해시로 `--force-with-lease`만 사용한다.
- Rebase 전 완료 trailer가 사라지면 `확인 필요`로 표시하고 해당 CT와 뒤 작업을 차단한다.

## Stacked WP

- `Start Stacked`: 선행 브랜치를 임시 기반으로 시작
- `Update from Parent`: 선행 브랜치 최신 변경 반영
- `Rebase onto Target`: 현재 WP 변경만 최종 대상 위로 이동
- 최종 대상, 임시 기반, Stack Anchor, 백업 브랜치, 선행 PR 번호를 로컬에 기록한다.
- 정확한 저장소, PR 번호, head/base와 실제 `MERGED`가 모두 확인돼야 최종 대상으로 옮긴다.
- 트리 일치는 참고 정보일 뿐 Merge 확인을 대신하지 않는다.

## 완료 WP와 로컬 범위

- Merge 확인 뒤 완료 WP를 다시 실행하지 않는다.
- revert와 보완은 새 WP로 진행한다.
- 계획, 브랜치, 로그와 세션은 자동 삭제하지 않는다.
- 로컬 기록은 `%APPDATA%\workflow-manager\state.json`에 있으며 다른 PC와 공유되지 않는다.
