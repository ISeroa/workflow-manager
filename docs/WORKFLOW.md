# Workflow Rules

## 완료 기준

- **CT:** 하나의 검토 가능한 Commit 작업
- **WP:** 여러 CT를 하나의 PR로 전달하는 작업 단위
- **CT 완료:** WP·CT 값이 정확히 일치하는 Commit trailer가 Git 이력에 존재
- **WP 완료:** 연결된 GitHub PR이 실제 `MERGED`

Push, PR 생성 또는 작업 트리 유사성만으로 완료를 추정하지 않는다.

## 기본 흐름

1. 앱의 `새 WP`에서 Codex와 계획을 설계해 새 브랜치에 등록하거나, 기본 브랜치에서 `.workflow/changes/WP-XXXX/` 계획을 직접 작성한다.
2. 앱에서 설계했으면 `계획 변경 Commit`을, 직접 작성했으면 `작업 시작`을 눌러 작업 브랜치와 계획 Commit을 준비한다.
3. 다음 CT를 Claude에 실행한다.
4. Diff, 자동 검증, 사람 확인 항목을 검토한다.
5. 승인한 CT만 Commit·Push한다.
6. 모든 CT와 Editor Guide를 마치면 통합 검증 후 PR을 준비한다.
7. GitHub에서 Merge한 뒤 앱이 실제 `MERGED`를 확인하면 WP가 완료된다.

## 앱에서 만든 WP 초안

초안은 기준 브랜치 Commit의 `.workflow`와 합쳐 기존 로더로 검사한다. 외부에서 작성한 WP보다 다음을 더 엄격하게 본다.

- 브랜치는 새 이름이어야 하고 `<type>/<scope-or-feature>` 형식(소문자·숫자·하이픈)을 따른다. 로컬과 설정된 원격에 있는 이름은 쓰지 않는다.
- WP ID는 현재 폴더, 모든 로컬·원격 추적 브랜치, 앱의 PR 기록과 겹치지 않아야 한다.
- `package.yaml`에 `base`가 있어야 한다. 새 브랜치를 만들 기준과 PR 대상이 달라지지 않게 하기 위해서다.
- 검증은 `project.yaml`의 `commands`를 가리키는 `use`와 `manual`만 쓴다. `run`은 거부한다.
- `allow`에 보호 경로, 절대 경로, `..`을 쓸 수 없다. CT가 하나 이상 있어야 한다.
- Unreal 프로젝트에는 `editor-guide.yaml`이 필요하다. `before: PR` 단계가 없으면 경고한다.
- 등록할 때 원격을 다시 조회하고, 미리 본 뒤 초안이나 기준 Commit이 바뀌었으면 멈춘다.

Codex는 요청받았을 때만 `pie`를 새로 넣고, 초안에 있던 `pie`는 재설계 때도 옮긴다. 재설계 뒤 `pie` 수가 줄면 대화에 알린다.

저장소 옆에 `<저장소 이름>-wiki/workflow/workflow-task-authoring.md`가 있으면 Codex가 계획 작성 기준으로 읽는다.

## CT별 Codex 자동 검토

- 실행할 때 고른 CT만 대상이다. Claude가 정상 종료하고 변경이 있으며, 등록된 자동 검증이 모두 통과하고 그 결과가 지금 작업 트리의 것일 때 시작한다. 검토하려고 검증을 다시 돌리지 않는다.
- 결과는 Claude 실행 횟수, 작업 트리 지문, CT 계약(목표·완료 조건·허용 경로·검증)에 묶인다. 셋이 같은 요청을 이미 보냈으면 다시 시작하지 않고, 지문이나 계약이 달라지면 최신 결과로 보지 않는다.
- `turn/start`를 보내기 직전에 브랜치·HEAD·지문·계약과 검증 통과가 그대로인지 다시 확인한다. 요청을 보내기 전에 멈춘 검토는 검토한 것으로 치지 않는다.
- 로컬 상태를 함께 쓰는 앱이 여러 개여도 저장소·WP·CT·세션·실행 횟수·지문·계약이 같은 요청은 하나만 보낸다.
- 결과를 받지 못하고 끝난 검토(실패·취소)는 자동으로 다시 보내지 않는다. 변경과 검증 결과가 그대로면 `다시 검토`를 눌러 같은 내용을 한 번 더 요청할 수 있다.
- 검토는 Commit 조건이 아니다. 새 Claude 실행, 브랜치 전환, Rebase, Commit, 저장소 변경이 일어나면 진행 중인 검토를 중단한다.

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
      ├─ editor-guide.yaml       # Unreal 대상 WP에 필수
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

`editor-guide.yaml`은 CT 사이의 에디터 설정과 PIE 절차를 기록한다. Unreal 대상 저장소의 모든 새 WP에 필수로 작성하고, [기본 템플릿](templates/editor-guide.yaml)을 WP 내용에 맞게 구체화한다.

```yaml
steps:
  - id: E01
    before_commit: CT-002
    title: 공격 에셋 연결
    items:
      - target: /Game/LB/Character/BP_MeleeMonster
        action: 공격 Ability와 Data Asset 연결
        expected: 필요한 참조가 지정되어 있음
  - id: E02
    before_commit: CT-003
    title: 공격 Data Asset 값 저장
    items:
      - target: /Game/LB/Data/DA_MeleeAttack
        action: 새 피해 계수 필드에 값을 입력하고 Save
        expected: DA_MeleeAttack.uasset이 Git 변경 목록에 표시됨
  - id: E03
    before: PR
    title: 최종 PIE 확인
    items:
      - action: Listen Server + Client에서 확인
        expected: 공격 방향과 피해가 정상 동기화됨
```

- `after: CT-ID`는 해당 CT Commit 뒤, `before: PR`은 PR 생성 전에 확인한다.
- `before_commit: CT-ID`는 앞선 CT가 모두 완료되고 해당 CT를 실행해 Commit 준비 단계(검토 중)일 때 확인한다. 에디터에서 바꾼 에셋을 같은 CT Commit에 포함할 때 쓴다.
  - 모두 확인하기 전에는 UI와 서비스 모두 해당 CT의 Commit을 막는다. 실행·추가 작업은 막지 않는다.
  - 마지막 항목을 확인하면 앱이 Git 변경 목록을 다시 읽고, 감지한 `.uasset`/`.umap` 경로와 상태를 카드에 보여 준다.
  - `변경 검토하고 Commit`은 기존 Commit 영역으로 이동할 뿐 자동 Commit하지 않는다. 바이너리 확인(`ackBinary`), 보호 경로 확인, 범위 밖 승인, 검증 통과 조건은 그대로다.
  - 에셋 저장으로 작업 트리가 바뀌면 기존 검증 결과는 오래된 것으로 처리되므로 검증을 다시 실행해야 Commit할 수 있다.
  - 확인 기록은 앞선 CT의 Commit 내용과 해당 CT의 Claude 실행 세션에 묶인다. 해당 CT가 Commit되면 지나간 안내로 표시한다.
- 한 step에는 `after`, `before_commit`, `before` 중 정확히 하나만 쓴다. 중복이나 없는 CT 참조는 `.workflow` 오류다.
- 현재 확인 시점이 된 Editor Guide가 남아 있으면 일반 Push와 이력 덮어쓰기 Push를 모두 차단한다. 기본 순서는 `Claude 실행 → 에디터 작업 → 재검증 → Commit → Push`다.
- 에셋·맵·Blueprint·Data Asset처럼 Git 변경이 생기는 작업은 `before_commit`에 두고, `after`는 해당 CT Commit 뒤 변경 없이 확인하는 절차에만 사용한다.
- 모든 WP에 `before: PR` 최종 Editor/PIE 확인 step을 하나 이상 둔다.
- 에셋·Blueprint·Data Asset·Project Settings 연결처럼 저장 결과가 Git 변경으로 남는 절차는 관련 CT의 `before_commit: CT-ID` step으로 작성한다.
- item은 `target`, `action`, `expected`를 구체적으로 작성하고, 에디터 재시작이 필요하면 `restart_editor: true`를 쓴다.
- 확정되지 않은 에셋 경로나 절차를 추측해 작성하지 않는다. WP 계획을 확정한 뒤 placeholder 없이 Commit한다.
- 미확인 단계는 뒤 CT 또는 PR 생성을 차단한다.
- 체크는 사람의 확인 기록일 뿐 다른 검증·Commit을 대신하지 않는다.
- 각 항목의 체크·해제는 서비스가 검증한 뒤 즉시 저장한다. 모든 항목을 마치기 전에 앱을 닫아도 저장된 체크가 복원된다.
  - 서비스는 저장 후 같은 무효화 규칙으로 그 카드의 최신 상태와 완료 여부 변화(`completeChanged`)를 돌려준다.
  - 카드 완료 여부가 그대로인 중간 체크는 전체 상태를 다시 읽지 않고 그 카드의 체크와 남은 항목 수만 갱신한다.
  - 마지막 항목을 체크해 완료되거나 완료된 카드의 체크를 해제하면 전체 상태를 한 번 다시 읽어 Commit·Push·PR 차단을 반영한다.
  - 저장에 실패하면 화면 상태를 바꾸지 않고 오류를 표시한다.
- `verify.manual`과 같은 내용을 중복 작성하지 않는다.
- step 내용, 관련 CT 내용 또는 앱 Rebase가 바뀌면 확인 기록을 무효화한다.
- 안내 원문은 Claude 실행·추가 작업 프롬프트에 넣지 않는다.

### PIE 위임

item에 선택 항목 `pie`를 쓰면 그 항목에 `대신 맡기기`가 보인다. 설정이 없는 항목은 설명에 PIE가 있어도 직접 확인한다. 형식은 [기본 템플릿](templates/editor-guide.yaml)의 주석을 따른다.

- `map`, `net_mode`, `steps`, `expect`는 필수다. `net_mode`가 `standalone`이 아니면 `clients`(서버 외 클라이언트 수)도 필요하다. 조건마다 관찰할 쪽(`on`)을 정한다. 등록된 자동화 테스트를 참조하는 형식은 아직 없다.
- 버튼을 누르면 맵·모드·조건, 에디터 상태, Claude와 Codex의 사용량을 보여 준다. 모델을 고르고 `PIE 실행`을 누르기 전에는 모델 요청을 보내거나 에디터를 바꾸지 않는다. 실패해도 다른 모델로 넘어가지 않는다.
- 저장소의 에디터가 준비되지 않았거나, 다른 프로젝트가 열려 있거나, 이미 PIE 중이면 시작하지 않는다. 저장하지 않은 맵 변경이 있어도 시작하지 않으며 저장하거나 버리지 않는다. 실행하면 에디터의 열린 맵이 대상 맵으로 바뀐다.
- PIE는 앱이 먼저 열어 맵과 서버·클라이언트 구성을 확인하고, 확인된 뒤에만 모델을 부른다. 열지 못하면 모델을 부르지 않고 `확인 불가`로 남긴다. 에디터가 바빠 구성 확인이 시간을 넘긴 경우(`PIE_MAP_QUERY_FAILED`)에만, 앞의 PIE가 끝난 것을 확인하고 한 번 더 연다.
- 모델은 PIE 종료, `inputs`에 적은 입력, 대기, 상태·Attribute·액터·로그 읽기, 캡처만 할 수 있다. Gameplay Tag는 NarshaMCP가 액터 태그만 비교해 확인할 수 없다. 태그가 필요한 조건은 직접 확인한다.
- 취소·실패·시간 초과(15분)·앱 종료 때는 앱이 시작한 PIE만 끝낸다. 그 PIE인지 확인할 수 없으면 끄지 않고 직접 확인하라고 알린다.
- NarshaMCP 0.14.7은 PIE 월드가 둘 이상이면 입력을 거부한다. 그래서 서버와 클라이언트를 함께 띄우면서 `inputs`가 있는 항목은 모델을 부르기 전에 이유를 보이고 막는다. `inputs`와 입력 절차를 빼면 관찰만 맡길 수 있다. 입력이 필요하면 `standalone`을 쓰거나 직접 확인한다.
- 결과는 `통과`, `실패`, `확인 불가`, `취소`다. 조건은 지정된 쪽에서 실제로 관찰한 앱의 기록이 있어야 통과한다. 로그와 캡처는 서버와 클라이언트를 나눌 수 없어 멀티플레이 조건의 단독 근거가 되지 않는다.
- 결과는 확인 체크나 Commit·Push·PR 조건을 바꾸지 않는다. 안내나 관련 작업이 바뀌면 예전 결과로 표시하고, Rebase하면 지운다.

사용량 표시:

- Codex는 `account/rateLimits/read`가 돌려준 구간만 보여 준다.
- Claude는 모델을 부르지 않는 `/usage` 명령의 출력(`usage_report`)을 읽는다. 문서화되지 않은 출력이라 형식이 바뀌면 이 앱의 Claude 실행 중 받은 `rate_limit_event`를 `마지막 확인 값`으로 보여 준다.
- 초기화 시각이 지난 값, 빠진 값, 다른 계정의 값은 현재 값으로 쓰지 않는다. 실행 중 받은 알림에 없는 구간이나 비율은 앞서 확인한 값을 그 확인 시각과 함께 남긴다. 확인할 수 없어도 사용자가 직접 정해 실행할 수 있다.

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
