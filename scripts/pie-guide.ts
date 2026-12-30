// PIE 위임 테스트가 함께 쓰는 editor-guide.yaml. 첫 항목만 맡길 수 있다 (서버와 클라이언트를 관찰만 한다).
export const PIE_GUIDE = `steps:
  - id: E01
    after: CT-001
    title: 근접 공격 확인
    items:
      - target: /Game/LB/Maps/Lvl_GameplayTest
        action: Listen Server + Client 1에서 시작 체력 확인
        expected: 서버와 클라이언트의 체력이 같음
        pie:
          map: /Game/LB/Maps/Lvl_GameplayTest
          net_mode: listen_server
          clients: 1
          steps:
            - 클라이언트의 플레이어가 생길 때까지 기다린다
          expect:
            - on: server
              text: 서버에서 Health가 90
            - on: client1
              text: 클라이언트에서 Health가 90
      - action: PIE에서 공격 연출 확인
        expected: 연출이 자연스러움
  - id: E02
    before: PR
    title: 최종 PIE 확인
    items:
      - action: 전체 확인
        expected: 정상 동작
`;

const INPUT = `          inputs:
            - id: attack
              action: /Game/LB/Input/IA_NormalATK
          steps:`;
/** 서버와 클라이언트를 함께 띄우면서 입력도 쓰는 설정. 읽을 수는 있지만 실행 전에 막는다. */
export const PIE_MULTI_INPUT = PIE_GUIDE.replace('          steps:', INPUT);
/** 입력을 쓸 수 있는 단독 실행 설정 */
export const PIE_SOLO_INPUT = PIE_MULTI_INPUT.replace('net_mode: listen_server\n          clients: 1', 'net_mode: standalone').replace('on: server', 'on: standalone').replace('on: client1', 'on: standalone');
