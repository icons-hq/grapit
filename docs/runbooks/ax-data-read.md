# AX 읽기 길

사내 업무 플랫폼(AX)이 헤이그랩잇의 업무 표를 읽어 가는 길이다. AX 가 10분마다 당겨 가 사본을 만든다. 읽기 전용이고 AX 에서 헤이그랩잇으로 쓰는 길은 없다.

## 기능과 범위

- 경로는 `GET/POST /api/v1/internal/ax/data` 하나다. 코드는 `apps/api/src/modules/ax-read/` 에 있다.
- 표를 주지 않으면 읽을 수 있는 표와 칸 목록을, 표를 주면 그 표의 줄을 준다. 줄은 (바뀐 시각 칸, 기본 키) 순서이고 응답의 `next` 를 `after` 로 넘기면 이어 읽는다. `next` 가 `null` 이면 끝이다.
- 바뀐 시각 칸은 `updated_at`, 없으면 `created_at`, 그것도 없으면 허용 목록에 적은 칸이다. 셋 다 없는 표는 AX 가 하루 한 번 통째로 읽는다.
- 한 응답은 2MB 에서 끊는다. 호출 한도는 IP 마다 분당 120회다(`ROUTE_THROTTLES.axRead`).
- 오류는 401(인증), 400(잘못된 요청), 502(읽기 실패) 셋이다.

## 무엇이 나가나

`ax-export.tables.ts` 의 허용 목록이 정한다.

- `AX_EXPORT` 에 없는 표는 나가지 않는다. 새 표를 만들면 `AX_EXPORT` 나 `AX_WITHHELD` 중 한 곳에 적어야 한다. 적지 않으면 `ax-export.tables.spec.ts` 가 실패한다.
- `omit` 은 어떤 설정에서도 나가지 않는 칸이다. 문의 제목과 본문, 결제사 원문, 대기열과 기기 세션 번호가 여기 든다. 문의 본문은 글자 수(`char_count`)만 나간다.
- `personal` 은 개인정보 칸이다. 이름, 메일, 전화, 성별, 생년월일, 탈퇴 사유, 소셜 계정 식별자, 동의와 감사 기록의 IP 와 브라우저 정보다. `AX_SYNC_PERSONAL=on` 일 때만 나간다.
- 이름이 비밀 값 모양인 칸(token, secret, password, hash, jti, seed, payment_key, refund_key 등)은 목록과 상관없이 막는다.
- 로그인 세션, 인증 코드, 결제 웹훅 원문, 계정 병합 원본, 관리자 접근 허용 목록, 작성 중인 공연, 방문 분석 원본, 회원별 관심 프로필은 표째로 나가지 않는다.

## 문

문은 둘이다. 둘 다 넣기 전에는 닫혀 있어서 배포만으로는 아무것도 나가지 않는다.

1. API 환경 값 `AX_SYNC_SECRET`. 영문, 숫자, `_`, `-` 로 16~128자다. 요청은 `Authorization: Bearer <값>` 으로 온다. 값이 없거나 모양이 틀리면 401 이다.
2. 엣지 Worker 비밀 값 `AX_READ_ALLOWED_IPS`. AX 서버가 나가는 IP 를 쉼표로 적는다. 그 IP 가 아니면 `/api/v1/internal/ax` 아래는 404 다. 값이 없으면 모두 404 다.

켜는 차례는 다음과 같다.

1. 마이그레이션 `0069_ax_read_log` 가 적용됐는지 확인한다. 접근 기록을 못 쓰면 읽기가 502 로 실패한다.
2. API 가 쓰는 DB 계정에 `pg_read_all_stats` 가 있는지 확인한다. 아래 「DB 권한」을 본다.
3. Secret Manager 에 `AX_SYNC_SECRET` 을 만들고 API 서비스에 묶는다. Deploy 워크플로에는 연결하지 않았으므로 서비스에 직접 넣는다.
4. `wrangler secret put AX_READ_ALLOWED_IPS --env production` 으로 AX 서버 IP 를 넣는다.
5. AX 담당에게 같은 비밀 값과 주소 `https://api.heygrabit.com` 을 전한다.

끄려면 둘 중 하나를 지운다. 급하면 Worker 비밀 값을 지우는 쪽이 빠르다.

## DB 권한

이어 읽기는 진행 중인 트랜잭션보다 60초 앞선 줄까지만 준다(`settled_before`). 늦게 커밋된 줄이 이미 지나간 자리 앞에 놓여 빠지는 일을 막기 위해서다. 이 경계는 `pg_stat_activity` 의 다른 세션 시작 시각으로 구하므로 DB 계정에 `pg_read_all_stats` 가 있어야 한다. 없으면 경계를 믿을 수 없어 읽기를 502 로 실패시킨다.

```sql
select r.rolsuper or pg_has_role(current_user, 'pg_read_all_stats', 'member') from pg_roles r where r.rolname = current_user;
grant pg_read_all_stats to <API 계정>;
```

`updated_at` 을 건드리지 않은 변경과 줄 삭제는 AX 의 하루 한 번 전수 대사(`settled: false`)가 옮긴다.

## 접근 기록

`ax_read_log` 에 표 목록 읽기, 줄이 나간 쪽, 값으로 거른 읽기, 거절과 실패가 한 줄씩 남는다. 표와 칸 이름, 줄 수만 적고 값은 적지 않는다. 2년이 지난 줄은 표 목록을 읽을 때 지운다.

## 부하

AX 는 한 번에 요청 하나만 보내고 한 회차에 60쪽까지 읽는다. 읽기는 API 의 기존 DB 풀을 쓴다. 줄이 좌석 수만큼 생기는 표(`venue_layout_seats`, `performance_seat_assignments`, `seat_inventories`, `seat_operation_history`, `ticket_scan_events`)는 AX 가 처음에 꺼 두고 필요할 때 켠다. 정렬 칸에 인덱스가 없는 표는 쪽마다 표를 훑으므로, 큰 표를 켠 뒤 느려지면 `(updated_at, id)` 인덱스를 검토한다.
