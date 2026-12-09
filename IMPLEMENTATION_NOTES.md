# 구현 메모: 핫가드 1단계 (`vault_guard`)

## 1. 설계 판단

### 계정 구조
- `Vault` PDA(`["vault", vault_id(u64 LE)]`): 금고 전역 상태(`vault_id`, `signers: [Pubkey; 3]`, `hot_key`, `paused`, `pending_count`, `bump`)를 보관합니다. 금고 토큰 계정(ATA)의 소유권(authority)을 이 PDA에 두어, 프로그램 서명(`invoke_signed`) 없이는 토큰이 이동할 수 없게 했습니다.
- `TokenPolicy` PDA(`["policy", vault, mint]`): 토큰 민트마다 독립된 정책과 이동 창 사용량을 저장합니다. `set_policy`는 `init_if_needed`를 써서 최초 생성과 정책 변경을 하나의 명령으로 처리하고, 변경 시 `window_limit`, `large_threshold`, `bump`만 덮어써 기존 `buckets`와 `bucket_ids` 기록을 유지합니다.
- `Pending` PDA(`["pending", vault, index(u64 LE)]`): 등록 시점의 `vault.pending_count`를 인덱스로 써서 PDA를 만들고, 등록이 끝나면 `pending_count`를 1 증가시킵니다. 각 요청이 독립된 계정이라 대기열 요청이 여러 개 쌓여도 순서와 무관하게 승인 또는 취소할 수 있습니다.
- 토큰 이전은 `withdraw`와 `approve_pending` 모두 SPL Token `TransferChecked` CPI를 사용합니다. `destination_ata`는 클라이언트가 같은 트랜잭션 앞부분에 `CreateAssociatedTokenIdempotent` 명령으로 준비하므로, 트랜잭션이 정책 위반으로 실패하면 ATA 생성도 함께 롤백됩니다.

### 승인자 세는 방법
- `set_policy`, `approve_pending`, `cancel_pending`, `unpause`, `rotate_hot_key`는 승인자를 `remaining_accounts`로 받습니다.
- `require_two_approvals` 함수는 `seen: [bool; 3]` 배열로 `vault.signers`의 각 슬롯을 추적합니다. `acc.is_signer`가 참이고 `vault.signers[i]`와 일치하며 아직 세지 않은 슬롯(`!seen[i]`)일 때만 개수를 1 올립니다.
- 이 방식으로 같은 승인자 키를 두 번 넣어도 1명으로만 계산되며, 승인자 목록에 없는 키(예: 핫키, 외부 키)나 서명 플래그가 없는 계정은 무시합니다. 서로 다른 유효 승인자가 2명 미만이면 `NotEnoughApprovals`를 반환합니다.

### 시간 칸 계산
- `Clock::get()?.unix_timestamp`만 사용합니다.
- `cur_bucket_id = unix_timestamp.div_euclid(300)`(5분 단위 내림 나눗셈)로 현재 칸 번호를 구하고, `slot = cur_bucket_id.rem_euclid(12)`로 12칸 원형 배열 자리를 찾습니다.
- 최근 1시간 사용량은 `cutoff = cur_bucket_id.saturating_sub(12)`를 기준으로 `bucket_ids[i] > cutoff`인 자리의 `buckets[i]` 합으로 계산합니다. 덧셈 검사는 `u128`로 수행해 `u64::MAX` 부근 금액에서도 오버플로 패닉 대신 `WindowLimitExceeded`가 나오도록 했습니다.
- 출금이 통과하면 `bucket_ids[slot] != cur_bucket_id`일 때 해당 칸을 새 값으로 덮어쓰고, 같으면 기존 값에 `amount`를 더합니다.
- 클라이언트의 `windowUsage` 함수도 동일한 `floorDiv(now, 300n)` 및 `bucketIds[i] > curBucketId - 12n` 규칙으로 읽기 전용 집계를 계산합니다. `withdraw` 내부에서는 클라이언트 사전 검사를 하지 않고 항상 체인에 트랜잭션을 보냅니다.

## 2. 계정 크기와 트랜잭션 크기

### 온체인 계정 크기 및 렌트 면제 예치금 (LiteSVM 1.6.3 실측)
| 계정 | 판별자 | 본문 크기 | 총 크기 | 렌트 면제 최소 lamports |
|---|---:|---:|---:|---:|
| `Vault` | 8 B | 146 B | 154 B | 1,432,560 |
| `TokenPolicy` | 8 B | 209 B | 217 B | 1,752,600 |
| `Pending` | 8 B | 115 B | 123 B | 1,275,080 |

- `Vault` 본문: `vault_id(8) + signers(96) + hot_key(32) + paused(1) + pending_count(8) + bump(1) = 146 B`
- `TokenPolicy` 본문: `window_limit(8) + large_threshold(8) + buckets(96) + bucket_ids(96) + bump(1) = 209 B`
- `Pending` 본문: `vault(32) + mint(32) + destination(32) + amount(8) + created_at(8) + executed(1) + cancelled(1) + bump(1) = 115 B`

### 직렬화 트랜잭션 크기 (v0 메시지, LiteSVM 실측, Solana 최대치 1,232 B)
| 명령 (클라이언트 전송 기준) | 직렬화 크기 | 비고 |
|---|---:|---|
| `init_vault` | 383 B | 1개 명령, 서명자 1명(payer) |
| `create_test_mint` | 392 B | `CreateAccount` + `InitializeMint2`, 서명자 2명 |
| `fund_vault` | 353 B | `CreateATAIdempotent` + `MintTo`, 서명자 1명 |
| `set_policy` | 522 B | 서명자 3명(payer + 승인자 2명) |
| `withdraw` | 589 B | `CreateATAIdempotent` + `withdraw`, 서명자 2명(payer + hotKey) |
| `queue_withdrawal` | 483 B | 서명자 2명(payer + hotKey) |
| `approve_pending` | 678 B | `CreateATAIdempotent` + `approve_pending`, 서명자 3명(payer + 승인자 2명) |
| `cancel_pending` | 439 B | 서명자 3명(payer + 승인자 2명) |
| `pause` | 309 B | 서명자 2명(payer + 승인자 1명) |
| `unpause` | 406 B | 서명자 3명(payer + 승인자 2명) |
| `rotate_hot_key` | 438 B | 서명자 3명(payer + 승인자 2명) |

모든 트랜잭션은 678 B 이하로, Solana 단일 트랜잭션 한도(1,232 B) 대비 여유가 충분합니다. 빌드된 프로그램 바이너리(`target/deploy/vault_guard.so`) 크기는 279,936 B입니다.

## 3. 애매했던 곳과 고른 해석

1. `withdraw`와 `queue_withdrawal`에서 정책 계정이 없을 때의 오류 순서
   - Anchor 계정을 `Account<'info, TokenPolicy>`로 선언하면 핸들러 진입 전에 Anchor 기본 오류 `AccountNotInitialized`가 발생해 SPEC의 검사 순서(`Paused`, `NotHotKey`, `PolicyMissing`, `OverThreshold`, `WindowLimitExceeded`)가 깨집니다.
   - 이를 해결하기 위해 두 명령에서는 `policy`를 PDA 시드 제약만 건 `UncheckedAccount`로 받고, 핸들러 안에서 `paused`, `hot_key`를 먼저 검사한 뒤 직접 소유자와 판별자를 확인해 역직렬화하고, 실패 시 `PolicyMissing`을 반환하도록 했습니다.
   - 같은 이유로 `withdraw`와 `approve_pending`의 `vault_ata`도 `UncheckedAccount`로 두고, 정책 및 권한 검사를 마친 뒤 `get_associated_token_address`로 주소를 대조하고 SPL Token `TransferChecked` CPI에 넘겼습니다. 입금이 한 번도 안 된 민트로 호출해도 `PolicyMissing`이나 `Paused`가 먼저 정확히 반환됩니다.

2. 정책 하향 조정으로 `window_limit < used`가 된 경우
   - 기존 칸 기록을 유지한 상태에서 승인자 2명이 `window_limit`을 현재 사용량보다 낮출 수 있습니다.
   - `withdraw`에서는 `used + amount <= window_limit` 검사로 즉시 차단되며, 클라이언트의 `windowUsage`는 음수를 피하기 위해 `remaining`을 `0n`으로 고정했습니다.

3. `approve_pending`과 `cancel_pending`의 권한 검사 대 닫힘 검사 순서
   - 두 명령 모두 `require_two_approvals`를 먼저 검사하고 그다음 `AlreadyClosed`를 검사합니다. 권한 없는 호출자에게는 상태 정보보다 권한 부족(`NotEnoughApprovals`)을 먼저 알리는 편이 안전하기 때문입니다.

4. `approve_pending`에서 `destination_ata`가 아직 없는 경우
   - 대기열 등록 시점에는 토큰을 옮기지 않으므로 수신자의 ATA가 아직 없을 수 있습니다. 클라이언트 `approvePending`은 온체인 `Pending` 계정에서 `mint`와 `destination`을 읽어 `CreateAssociatedTokenIdempotent`를 같은 트랜잭션 앞단에 붙였습니다. 승인이 거부되면 ATA 생성도 함께 롤백됩니다.

5. `set_policy`에서 `window_limit == 0`과 `large_threshold == 0`
   - SPEC은 `large_threshold > window_limit`일 때만 `InvalidPolicy`로 규정합니다. 따라서 `0 == 0`은 허용되며, 이 경우 0 초과 출금은 모두 `OverThreshold`로 막힙니다.

## 4. 남은 위험

- 한도 내 피해 잔존: 핫키가 유출되면 토큰마다 최근 1시간 누적 한도(`window_limit`)까지는 여전히 빠져나갑니다. 이 구조는 피해를 0으로 없애는 장치가 아니라 긴급 정지 전까지 최대 손실 상한을 고정하는 장치입니다.
- 승인자 2명 동시 탈취: 정책 승인자 3명 중 2명의 키가 함께 유출되면 한도 상향, 핫키 교체, 대기열 승인이 모두 가능해집니다. 승인자 키의 오프라인 콜드 보관이 필수 전제입니다.
- 대기열 스팸: SPEC에 따라 `queue_withdrawal`에는 금액 제한이나 건수 제한이 없으므로, 유출된 핫키가 다수의 `Pending` 계정을 등록해 운영자 승인 화면을 채우고 `payer`의 렌트 예치금을 소모할 수 있습니다. 2단계에서 `Pending` 계정 닫기(렌트 회수)와 승인 화면 필터링, 대기열 건수 제한 검토가 필요합니다.
- 토큰 프로그램 범위: 현재 1단계는 기존 SPL Token 프로그램(`Tokenkeg...`)만 지원합니다. Token-2022(전송 수수료, 전송 훅 포함 민트)는 2단계에서 `token_interface`로 확장해야 합니다.
- 목적지 허용 목록 부재: 거래소 출금은 고객의 임의 주소로 나가므로 목적지 화이트리스트를 두지 않았습니다.
- 시계 오차 및 칸 경계: 5분 단위 12칸 원형 배열은 실제 최근 55분에서 60분 사이의 이동 창을 근사합니다. Solana 블록 타임스탬프의 소폭 드리프트(수 초 수준)와 최대 5분의 칸 경계 양자화 오차가 존재합니다.
