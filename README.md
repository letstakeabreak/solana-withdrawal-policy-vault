# 핫가드 (HotGuard)

핫가드는 거래소의 자동 출금 키가 서명해도 솔라나 프로그램이 토큰별 출금 한도를 확인하는 금고입니다. 부산 블록체인 해커톤 Secure the Chain 트랙 출품용 프로토타입입니다.

## 먼저 실제 거래 보기

| Solana devnet 거래 | 확인할 결과 |
|---|---|
| [한도 안의 100개 출금](https://explorer.solana.com/tx/596uPQLyE71CrMdw3Jh3mvkt3iiPoiFiQkuzavojuPmSxpexs3VTJrxsYEJYv5oB6Zgobh2JKcPgs5CsKatKwkB8?cluster=devnet) | 성공. 테스트 수신 지갑의 누적 잔액 1,000개, 금고 잔액 49,000개 |
| [같은 금고에서 1개 추가 출금](https://explorer.solana.com/tx/5PbypJ1KjbyZ5RU2HijszURG3BiEfyzDwGD8PHCugsRvDFnDHbdwxEsjjvmtLyTigwyDsit7DeB2MbeXZhx1YWjz?cluster=devnet) | 프로그램의 `WindowLimitExceeded` 거부. 금고 잔액 49,000개 유지 |
| [Solana devnet 프로그램](https://explorer.solana.com/address/GwdynvbEK3inxVbaCYgJnUhPVnNRkJZ6gtdN1dT8KfRF?cluster=devnet) | 2026년 12월 7일 한국 시간에 시연한 기존 배포본 |

[시연 기록](시연_로그.md)에 devnet 거래 11개의 탐색기 링크와 13건 전체 집계를 담았습니다. 데모 영상의 devnet과 초기 LiteSVM 장면은 이 기존 배포 상태를 보여 줍니다. 동봉한 바이너리는 핫키와 승인자 주소가 겹치는 구성을 거부하도록 수정한 새 로컬 빌드입니다. 기존 공개 주소의 프로그램에는 이 변경이 배포되지 않았습니다.

## 지갑 없이 로컬 실행

2026년 12월 8일 기준 macOS arm64, Node.js 26.8.2, npm 11.19.1에서 확인했습니다. 잠금 파일에 포함된 의존성의 Node.js 요구 사항은 22.12 이상입니다. LiteSVM 1.6.3은 이 잠금 파일에서 macOS 및 Linux용 네이티브 모듈을 제공합니다.

```bash
npm ci
npm test
npm run demo
```

설치 이후 테스트와 시연은 지갑, SOL, 네트워크 RPC 없이 실행됩니다. `npm test`는 공개 14개 테스트를 실행합니다. 내부 검증용 6개를 합친 로컬 테스트 20개의 결과는 [로컬 검증 기록](로컬_검증.md)에 있습니다. `npm run demo`는 정상 출금과 한도 거부, 대액 대기, 핫키 경로 정지와 복구를 출력합니다. 기대 오류 유형이나 기록된 잔액이 다르면 시연은 실패합니다.

## 누가 자금을 움직이는가

| 역할 | 정책 |
|---|---|
| 핫키 | 토큰별 누적 한도와 건당 상한 안에서 즉시 출금, 별도 대기 요청 등록 |
| 승인자 1명 | 핫키 즉시 출금과 새 대기열 등록 긴급 정지 |
| 승인자 3명 중 2명 | 정책 변경, 기존 대기 출금 승인 또는 취소, 핫키 교체와 정지 해제 |

누적 한도는 5분 칸 12개로 최근 약 55~60분을 계산합니다. 승인자가 직접 실행하는 대기 출금은 핫키 한도에 포함되지 않으며, 정지 상태에서도 처리할 수 있습니다. 새 로컬 버전은 초기화와 키 교체에서 핫키와 승인자 주소의 중복을 거부합니다.

업비트는 2025년 11월 27일 오전 4시 42분경 솔라나 계열 자산의 비정상 출금을 공지하고 발생 시점 평가액을 약 445억 원으로 정정했습니다. 솔라나 입출금 중단 공지는 오전 5시 27분에 등록됐습니다. [업비트 정정 공지](https://www.upbit.com/service_center/notice?id=5800&view=share), [업비트 중단 공지](https://www.upbit.com/service_center/notice?id=5798&view=share)

[Squads 지출 한도](https://github.com/Squads-Protocol/v4/blob/main/programs/squads_multisig_program/src/state/spending_limit.rs), [AgentSafe](https://github.com/0xNaezo/AgentSafe), [Swig](https://build.onswig.com/solana/permissions/spending-limits)에도 자동 지출을 제한하는 정책이 있습니다. 핫가드는 토큰별 금액 한도, 운영자 다자 승인, 핫키 경로 정지와 별도 키 교체를 거래소 출금 운영에 맞춰 묶었습니다.

## 소스와 빌드 근거

- [명세](SPEC.md), [Rust 프로그램](programs/vault_guard/src/lib.rs), [TypeScript 클라이언트](src/guard.ts)
- [로컬 검증 기록](로컬_검증.md), [Rust 잠금 파일](Cargo.lock), [Node 잠금 파일](package-lock.json)
- 동봉 바이너리 `target/deploy/vault_guard.so`, 281,728바이트
- 새 로컬 바이너리 SHA-256 `976b9b31ab160447698207447265fb78db79dcb3009a47b0251df5e55394c18b`
- Mac mini에서 SBF platform-tools v1.57로 재빌드했습니다. 실제 Cargo와 LLVM 실행 조건은 검증 기록에 적었습니다. `npm run build:program`은 호환 `cargo build-sbf` 도구가 설치된 환경의 진입점입니다. 이번 빌드는 SBF Cargo 및 LLVM 직접 실행 경로로 확인했습니다.

## 적용 범위

시험용 SPL Token과 단일 금고에서 동작을 확인했습니다. 외부 보안 감사, 메인넷, 실제 거래소 동시 출금 및 운영 키 관리 검증은 후속 범위입니다. 긴급 정지는 자동 출금 경로에 적용하고, 대기 요청의 만료와 키 교체 뒤 기존 요청 재검토 절차는 운영용 적용 전 보완합니다.
