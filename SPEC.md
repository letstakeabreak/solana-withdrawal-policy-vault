# SPEC: 핫가드 거래소 핫월렛 출금 정책 금고

## 한 줄

솔라나 프로그램이 토큰별 누적 한도와 건당 상한을 핫키 단독 즉시 출금에 적용합니다. 큰 출금은 별도 등록 후 운영자 2명이 승인합니다.

## 범위

이 명세는 동봉 로컬 바이너리에 적용됩니다. 핫키가 승인자와 같은 주소인 구성은 초기화와 키 교체 시 거부합니다. 기존 공개 devnet 시연과 동봉 바이너리의 버전 및 환경 차이는 [README](README.md)와 [로컬 검증 기록](로컬_검증.md)에 적었습니다. 운영 환경의 업그레이드 권한 및 대기열 수명 관리, Token-2022는 후속 검증 범위입니다.

## 프로그램 주소
`GwdynvbEK3inxVbaCYgJnUhPVnNRkJZ6gtdN1dT8KfRF`. `declare_id!`와 `src/guard.ts`의 `PROGRAM_ID`가 이 값이어야 합니다. 이 주소의 키 파일은 이 폴더에 없고 필요하지도 않습니다(LiteSVM은 아무 주소에나 프로그램을 올립니다).

## 역할
| 역할 | 실제 주체 예시 | 키 |
|---|---|---|
| payer | 운영 수수료 지갑 | 수수료와 계정 생성비 |
| hot key | 출금 서버(자동 처리) | 한도 안 즉시 출금, 큰 출금 대기열 등록 |
| policy signers 3명 | 보안 책임자, 재무 책임자, 외부 수탁 파트너(각자 콜드 키) | 정책 변경, 대기열 승인, 핫키 교체, 정지 해제는 3명 중 2명. 긴급 정지는 1명 |
| attacker | 핫키를 훔친 공격자 | 핫키와 같은 권한 |

## 온체인 상태
1. `Vault` PDA, seeds `["vault", vault_id(u64 LE 8바이트)]`: `vault_id: u64`, `signers: [Pubkey; 3]`(서로 달라야 함), `hot_key: Pubkey`, `paused: bool`, `pending_count: u64`, `bump: u8`.
2. 금고 토큰 계정: 금고 PDA 소유의 연결 토큰 계정(ATA, SPL Token 프로그램). 입금은 누구나 이 ATA로 보내면 됩니다.
3. `TokenPolicy` PDA, seeds `["policy", vault, mint]`: `window_limit: u64`(최근 1시간 누적 한도, 토큰 최소 단위), `large_threshold: u64`(한 건이 이 값을 넘으면 즉시 출금 불가), `buckets: [u64; 12]`, `bucket_ids: [i64; 12]`, `bump: u8`.
   - 시간 칸: `bucket_id = floor(unix_timestamp / 300)`(5분). 칸 자리 = `bucket_id mod 12`. 자리에 저장된 `bucket_ids`가 지금 `bucket_id`와 다르면 그 자리는 0으로 보고 새로 씁니다.
   - 최근 1시간 사용량 = `bucket_ids[i] > 지금 bucket_id - 12`인 자리의 `buckets[i]` 합. 즉 지금 칸과 앞의 11칸(55분에서 60분)입니다. 시간은 `Clock::get()?.unix_timestamp`만 씁니다.
4. `Pending` PDA, seeds `["pending", vault, index(u64 LE)]`(`index`는 등록 시점의 `vault.pending_count`, 등록 후 1 증가): `vault`, `mint`, `destination`(받는 토큰 계정 주인 주소), `amount`, `created_at: i64`, `executed: bool`, `cancelled: bool`, `bump`.

## 명령 (Anchor instruction 이름 그대로)
1. `init_vault(vault_id: u64, signers: [Pubkey; 3], hot_key: Pubkey)`: payer가 서명. signers가 서로 같으면 `DuplicateSigner`. 핫키와 승인자 중 한 명의 주소가 같으면 `HotKeyMatchesApprover`.
2. `set_policy(window_limit: u64, large_threshold: u64)`: 계정 vault, mint, policy(init_if_needed), payer. 승인자는 `remaining_accounts`에 서명자로 넘깁니다. `vault.signers`에 있는 서로 다른 서명자가 2명 미만이면 `NotEnoughApprovals`. 같은 승인자를 두 번 넣어도 1명으로 셉니다. `large_threshold > window_limit`이면 `InvalidPolicy`. 정책을 바꿔도 기존 칸 기록은 유지합니다.
3. `withdraw(amount: u64)`: 서명자 hot_key. 금고 ATA에서 `destination` 주인의 ATA로 SPL Token `TransferChecked`(받는 ATA는 클라이언트가 같은 트랜잭션에서 idempotent 생성). 검사 순서: `paused`면 `Paused`, 서명자가 `vault.hot_key`가 아니면 `NotHotKey`, 정책 계정이 없으면 `PolicyMissing`, `amount > large_threshold`면 `OverThreshold`, 최근 1시간 사용량 + amount > window_limit이면 `WindowLimitExceeded`. 통과하면 지금 칸에 amount를 더하고 이전합니다. 실패하면 아무 상태도 바뀌지 않습니다.
4. `queue_withdrawal(amount: u64)`: 서명자 hot_key, 계정에 destination 주소. `Pending`을 만들고 토큰은 움직이지 않습니다. paused면 `Paused`, 핫키가 아니면 `NotHotKey`, 정책 없으면 `PolicyMissing`. 금액 제한 없음.
5. `approve_pending()`: 승인자 2명 이상(`remaining_accounts`, 규칙은 2와 같음). 이전을 실행하고 `executed = true`. 이미 실행 또는 취소됐으면 `AlreadyClosed`. 대기열 승인 출금은 1시간 한도 칸에 더하지 않습니다(승인자 2명이 직접 본 출금이기 때문). paused여도 승인 출금은 됩니다.
6. `cancel_pending()`: 승인자 2명 이상. `cancelled = true`. 이미 닫혔으면 `AlreadyClosed`.
7. `pause()`: 서명자가 `vault.signers` 중 1명이면 됨. 아니면 `NotPolicySigner`.
8. `unpause()`: 승인자 2명 이상.
9. `rotate_hot_key(new_hot_key: Pubkey)`: 승인자 2명 이상. 새 핫키와 승인자 주소가 같으면 `HotKeyMatchesApprover`.

Anchor 오류 이름은 위에 적은 그대로(`DuplicateSigner`, `NotEnoughApprovals`, `InvalidPolicy`, `Paused`, `NotHotKey`, `PolicyMissing`, `OverThreshold`, `WindowLimitExceeded`, `AlreadyClosed`, `NotPolicySigner`, `HotKeyMatchesApprover`) 정의합니다. 체인 로그에 `Error Code: <이름>`이 찍혀야 합니다.

## TypeScript 클라이언트 `src/guard.ts` (테스트가 쓰는 계약)
`Chain`은 K1과 같은 계약입니다.
```ts
type SendResult = { label: string; ok: boolean; signature?: string; logs: string[]; error?: string };
interface Chain {
  send(label: string, instructions: Instruction[], feePayer: TransactionSigner): Promise<SendResult>;
  getAccount(address: Address): Promise<{ data: Uint8Array; programAddress: Address } | null>;
  minimumBalance(space: bigint): Promise<bigint>;
  now(): Promise<bigint>; // 체인 시계 unix_timestamp
  history: SendResult[];
}
function liteSvmChain(svm: LiteSVM): Chain;        // send마다 svm.expireBlockhash()를 먼저 부름
function loadGuardProgram(svm: LiteSVM): void;     // target/deploy/vault_guard.so를 PROGRAM_ID에 올림
const PROGRAM_ID: Address;
class GuardError extends Error { code: "DUPLICATE_SIGNER" | "NOT_ENOUGH_APPROVALS" | "INVALID_POLICY" | "PAUSED" | "NOT_HOT_KEY" | "POLICY_MISSING" | "OVER_THRESHOLD" | "WINDOW_LIMIT_EXCEEDED" | "ALREADY_CLOSED" | "NOT_POLICY_SIGNER" | "HOT_KEY_MATCHES_APPROVER"; logs: string[] }
```
함수(모두 실패 시 `GuardError`를 던지고, 코드는 체인 로그의 Anchor 오류 이름에서 고릅니다):
- `initVault(chain, payer, vaultId: bigint, signers: [Address, Address, Address], hotKey: Address): Promise<Address>`(금고 PDA)
- `createTestMint(chain, payer, decimals: number): Promise<Address>`(SPL Token 민트, mint authority payer)
- `fundVault(chain, payer, vault, mint, amount: bigint)`: 금고 ATA를 필요하면 만들고 발행
- `setPolicy(chain, payer, vault, mint, policy: { windowLimit: bigint; largeThreshold: bigint }, approvers: TransactionSigner[])`
- `withdraw(chain, payer, vault, mint, hotKey: TransactionSigner, destination: Address, amount: bigint): Promise<SendResult>`
- `queueWithdrawal(chain, payer, vault, mint, hotKey, destination, amount): Promise<Address>`(Pending 주소)
- `approvePending(chain, payer, vault, pending: Address, approvers: TransactionSigner[])`
- `cancelPending(chain, payer, vault, pending, approvers)`
- `pause(chain, payer, vault, signer: TransactionSigner)`, `unpause(chain, payer, vault, approvers)`, `rotateHotKey(chain, payer, vault, newHotKey: Address, approvers)`
- `windowUsage(chain, vault, mint): Promise<{ used: bigint; limit: bigint; remaining: bigint }>`: 정책 계정과 `chain.now()`로 위 규칙대로 계산
- `tokenBalance(chain, mint, owner: Address): Promise<bigint>`: ATA 잔액, 없으면 0n
- `vaultBalance(chain, vault, mint): Promise<bigint>`

거부는 반드시 체인에 보내 프로그램이 거부한 결과여야 합니다. 클라이언트가 미리 계산해서 막으면 안 됩니다(시연의 핵심 주장이 "핫키가 털려도 체인이 막는다"입니다). `windowUsage`는 화면 표시용이며 `withdraw` 안에서 쓰지 않습니다.

## 시연 스크립트 `npm run demo`
LiteSVM에서 아래 순서를 실행하고 각 줄에 성공 또는 거부와 체인 로그의 오류 이름을 한국어로 출력합니다. 종료 코드 0. 금액은 토큰 단위로 출력합니다.
1. 금고 생성(승인자 3명, 핫키 1개), 토큰 3종(decimals 6)을 각 50,000개 입금, 토큰마다 1시간 한도 1,000개, 즉시 출금 상한 300개 설정(승인자 2명).
2. 정상 출금: 토큰 A 200개 성공.
3. 공격: 핫키를 훔친 공격자가 토큰 3종 각각에 100개씩 반복 출금을 50번 시도. 각 토큰은 누적 1,000개에서 체인이 `WindowLimitExceeded`로 거부. 마지막에 "공격자가 가져간 양: 토큰별 N개, 금고에 남은 양: 토큰별 M개(비율)"를 출력.
4. 공격자가 한 번에 40,000개 출금 시도, `OverThreshold`로 거부. 대기열 등록은 되지만 승인자가 없어 토큰은 움직이지 않음.
5. 승인자 1명이 긴급 정지, 공격자 출금 `Paused`로 거부.
6. 승인자 2명이 핫키 교체와 정지 해제, 대기열의 40,000개 요청 취소.

## 완료 기준
- `npm run build:program`이 `target/deploy/vault_guard.so`를 만듦.
- `npm test` 전부 통과, 숨김 테스트 통과, `tests/`, `SPEC.md`, `BRIEF.md`, `package.json`  무변경.
- `npm run demo` 종료 코드 0, 3, 4, 5번 줄에 체인 거부 오류 이름이 찍힘.
- 테스트 입력값(금액, 금고 번호)을 `programs/`와 `src/`에 하드코딩하지 않음.
- `IMPLEMENTATION_NOTES.md`에 설계 판단, 계정 크기, 남은 위험을 적음.

## 알려진 한계 (발표에서 먼저 밝힘)
- 한도 안의 양(이 예시에서 토큰별 시간당 1,000개)은 여전히 빠집니다. 피해를 0으로 만드는 장치가 아니라 상한을 정하는 장치입니다.
- 승인자 키 2개가 함께 털리면 막지 못합니다. 승인자 키는 콜드 보관이 전제입니다.
- 대기열 등록에 금액 제한이 없어 공격자가 대기열을 채울 수 있습니다. 승인 화면에서 걸러야 합니다.
- 출금 목적지 허용 목록은 없습니다. 거래소 출금은 고객의 임의 주소로 나가기 때문입니다.
