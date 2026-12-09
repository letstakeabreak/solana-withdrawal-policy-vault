import assert from "node:assert/strict";
import { LiteSVM } from "litesvm";
import { generateKeyPairSigner, lamports, type Address } from "@solana/kit";
import * as G from "../src/guard.ts";

const DECIMALS = 6;
const UNIT = 10n ** BigInt(DECIMALS);

function formatTokens(raw: bigint): string {
  const whole = raw / UNIT;
  const frac = raw % UNIT;
  if (frac === 0n) {
    return whole.toLocaleString("en-US");
  }
  const fracStr = frac.toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return `${whole.toLocaleString("en-US")}.${fracStr}`;
}

function formatRatio(part: bigint, total: bigint): string {
  const pct = Number((part * 1000n) / total) / 10;
  return `${pct.toFixed(1)}%`;
}

function anchorErrorNameFromLogs(logs: string[]): string {
  for (const line of logs) {
    const m = line.match(/Error Code:\s*([A-Za-z0-9_]+)/);
    if (m) return m[1];
  }
  return "UnknownError";
}

function assertPolicyRejection(error: unknown, code: G.GuardErrorCode, anchorName: string): true {
  if (!(error instanceof G.GuardError)) throw error;
  assert.equal(error.code, code, "예상한 출금 정책 오류와 다릅니다.");
  assert.equal(anchorErrorNameFromLogs(error.logs), anchorName, "예상한 온체인 오류 로그와 다릅니다.");
  return true;
}

async function main() {
  const svm = new LiteSVM().withDefaultPrograms();
  G.loadGuardProgram(svm);
  const clock = svm.getClock();
  clock.unixTimestamp = 1_800_000_000n;
  svm.setClock(clock);
  const chain = G.liteSvmChain(svm);

  const mk = async () => {
    const signer = await generateKeyPairSigner();
    svm.airdrop(signer.address, lamports(10_000_000_000n));
    return signer;
  };

  const payer = await mk();
  const s1 = await mk();
  const s2 = await mk();
  const s3 = await mk();
  const hotKey = await mk();
  const newHotKey = await mk();
  const customer = await mk();
  const attacker = await mk();

  const depositPerToken = 50_000n * UNIT;
  const windowLimit = 1_000n * UNIT;
  const largeThreshold = 300n * UNIT;

  // 1. 금고 생성, 토큰 3종 입금, 정책 설정
  const vault = await G.initVault(
    chain,
    payer,
    1n,
    [s1.address, s2.address, s3.address],
    hotKey.address,
  );
  const tokenNames = ["토큰 A", "토큰 B", "토큰 C"] as const;
  const mints: Address[] = [];
  for (let i = 0; i < tokenNames.length; i++) {
    const mint = await G.createTestMint(chain, payer, DECIMALS);
    await G.fundVault(chain, payer, vault, mint, depositPerToken);
    assert.equal(await G.vaultBalance(chain, vault, mint), depositPerToken, `${tokenNames[i]} 입금 잔액`);
    await G.setPolicy(
      chain,
      payer,
      vault,
      mint,
      { windowLimit, largeThreshold },
      [s1, s2],
    );
    mints.push(mint);
  }
  console.log(
    `1. 성공: 금고를 생성하고 승인자 3명, 핫키 1개를 등록했습니다. 토큰 3종을 각 ${formatTokens(depositPerToken)}개 입금하고, 승인자 2명 서명으로 1시간 한도 ${formatTokens(windowLimit)}개, 즉시 출금 상한 ${formatTokens(largeThreshold)}개를 설정했습니다.`,
  );

  // 2. 정상 출금
  const normalAmount = 200n * UNIT;
  const tokenAMint = mints[0];
  await G.withdraw(chain, payer, vault, tokenAMint, hotKey, customer.address, normalAmount);
  const customerBal = await G.tokenBalance(chain, tokenAMint, customer.address);
  assert.equal(customerBal, normalAmount, "정상 출금 뒤 고객 잔액");
  assert.equal(await G.vaultBalance(chain, vault, tokenAMint), depositPerToken - normalAmount, "정상 출금 뒤 금고 잔액");
  console.log(
    `2. 성공: 정상 출금으로 토큰 A ${formatTokens(normalAmount)}개를 출금했습니다. 고객 잔액은 ${formatTokens(customerBal)}개입니다.`,
  );

  // 3. 공격: 토큰 3종 각각 100개씩 50회 반복 출금 시도
  const attackChunk = 100n * UNIT;
  const attemptsPerToken = 50;
  let totalSuccess = 0;
  let totalRejected = 0;
  const limitErrorName = "WindowLimitExceeded";

  for (const mint of mints) {
    for (let i = 0; i < attemptsPerToken; i++) {
      try {
        await G.withdraw(chain, payer, vault, mint, hotKey, attacker.address, attackChunk);
        totalSuccess++;
      } catch (error) {
        assertPolicyRejection(error, "WINDOW_LIMIT_EXCEEDED", limitErrorName);
        totalRejected++;
      }
    }
  }

  const expectedVaultBalance = depositPerToken - windowLimit;
  const expectedAttackerABalance = windowLimit - normalAmount;
  let expectedSuccess = 0;
  const stolenParts: string[] = [];
  const remainParts: string[] = [];
  for (let i = 0; i < mints.length; i++) {
    const stolen = await G.tokenBalance(chain, mints[i], attacker.address);
    const remain = await G.vaultBalance(chain, vault, mints[i]);
    const expectedStolen = i === 0 ? expectedAttackerABalance : windowLimit;
    assert.equal(stolen, expectedStolen, `${tokenNames[i]} 한도 시연 뒤 공격자 잔액`);
    assert.equal(remain, expectedVaultBalance, `${tokenNames[i]} 한도 시연 뒤 금고 잔액`);
    expectedSuccess += Number(expectedStolen / attackChunk);
    stolenParts.push(`${tokenNames[i]} ${formatTokens(stolen)}개`);
    remainParts.push(`${tokenNames[i]} ${formatTokens(remain)}개(${formatRatio(remain, depositPerToken)})`);
  }
  assert.equal(totalSuccess, expectedSuccess, "한도 시연 성공 횟수");
  assert.equal(totalRejected, attemptsPerToken * mints.length - expectedSuccess, "한도 시연 거부 횟수");
  console.log(
    `3. 거부(${limitErrorName}): 털린 핫키로 토큰 3종에 각 ${formatTokens(attackChunk)}개씩 ${attemptsPerToken}회 출금을 시도해 ${totalSuccess}회 성공, ${totalRejected}회 체인 거부되었습니다. 공격자가 가져간 양: ${stolenParts.join(", ")}, 금고에 남은 양: ${remainParts.join(", ")}입니다.`,
  );

  // 4. 공격자가 한 번에 40,000개 출금 시도 및 대기열 등록
  const checkTokenABalances = async (stage: string) => {
    const attackerBalance = await G.tokenBalance(chain, tokenAMint, attacker.address);
    assert.equal(attackerBalance, expectedAttackerABalance, `${stage} 뒤 공격자 잔액`);
    assert.equal(await G.vaultBalance(chain, vault, tokenAMint), expectedVaultBalance, `${stage} 뒤 금고 잔액`);
    assert.equal(await G.tokenBalance(chain, tokenAMint, customer.address), normalAmount, `${stage} 뒤 고객 잔액`);
    return attackerBalance;
  };

  const hugeAmount = 40_000n * UNIT;
  const thresholdErrorName = "OverThreshold";
  await assert.rejects(
    G.withdraw(chain, payer, vault, tokenAMint, hotKey, attacker.address, hugeAmount),
    (error) => assertPolicyRejection(error, "OVER_THRESHOLD", thresholdErrorName),
  );
  const attackerBeforeQueue = await checkTokenABalances("대액 즉시 출금 거부");
  const pending = await G.queueWithdrawal(
    chain,
    payer,
    vault,
    tokenAMint,
    hotKey,
    attacker.address,
    hugeAmount,
  );
  const attackerAfterQueue = await checkTokenABalances("대기열 등록");
  console.log(
    `4. 거부(${thresholdErrorName}): 공격자의 토큰 A ${formatTokens(hugeAmount)}개 즉시 출금이 체인에서 거부되었습니다. 대기열 등록은 성공했으나 승인자 서명이 없어 토큰은 움직이지 않았습니다(공격자 토큰 A 잔액 ${formatTokens(attackerBeforeQueue)}개에서 ${formatTokens(attackerAfterQueue)}개로 변동 없음).`,
  );

  // 5. 승인자 1명 긴급 정지, 공격자 출금 거부
  await G.pause(chain, payer, vault, s1);
  const pausedErrorName = "Paused";
  await assert.rejects(
    G.withdraw(chain, payer, vault, tokenAMint, hotKey, attacker.address, attackChunk),
    (error) => assertPolicyRejection(error, "PAUSED", pausedErrorName),
  );
  await checkTokenABalances("정지 중 핫키 출금 거부");
  console.log(
    `5. 거부(${pausedErrorName}): 승인자 1명이 금고를 긴급 정지했고, 정지 이후 공격자의 출금 시도가 체인에서 거부되었습니다.`,
  );

  // 6. 승인자 2명 핫키 교체, 정지 해제, 대기열 40,000개 요청 취소
  await G.rotateHotKey(chain, payer, vault, newHotKey.address, [s1, s2]);
  await G.unpause(chain, payer, vault, [s1, s2]);
  await G.cancelPending(chain, payer, vault, pending, [s1, s2]);
  await checkTokenABalances("장애 대응 종료");
  console.log(
    `6. 성공: 승인자 2명이 핫키를 교체하고 긴급 정지를 해제했으며, 대기열의 토큰 A ${formatTokens(hugeAmount)}개 출금 요청을 취소했습니다.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
