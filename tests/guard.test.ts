import { test } from "node:test";
import assert from "node:assert/strict";
import * as G from "../src/guard.ts";
import { setup, T, addTime, rejectedBy } from "./helpers.ts";

const POLICY = { windowLimit: 1_000n * T, largeThreshold: 400n * T };

test("1. 한도 안 출금은 성공하고 잔액이 옮겨진다", async () => {
  const c = await setup();
  const [m] = c.mints;
  await G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s1, c.s2]);
  const r = await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 250n * T);
  assert.equal(r.ok, true);
  assert.equal(await G.tokenBalance(c.chain, m, c.user.address), 250n * T);
  assert.equal(await G.vaultBalance(c.chain, c.vault, m), 49_750n * T);
  const u = await G.windowUsage(c.chain, c.vault, m);
  assert.deepEqual(u, { used: 250n * T, limit: 1_000n * T, remaining: 750n * T });
});

test("2. 1시간 누적 한도를 넘는 출금은 체인이 거부하고 상태는 그대로", async () => {
  const c = await setup();
  const [m] = c.mints;
  await G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s1, c.s3]);
  await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 400n * T);
  await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 400n * T);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 300n * T), "WINDOW_LIMIT_EXCEEDED", c.chain);
  await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 200n * T);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 1n), "WINDOW_LIMIT_EXCEEDED", c.chain);
  assert.equal(await G.tokenBalance(c.chain, m, c.user.address), 1_000n * T);
  assert.equal((await G.windowUsage(c.chain, c.vault, m)).remaining, 0n);
});

test("3. 이동 창: 30분 뒤에도 막히고, 오래된 칸이 1시간을 지나면 그만큼 풀린다", async () => {
  const c = await setup();
  const [m] = c.mints;
  await G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s1, c.s2]);
  await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 400n * T); // t0
  addTime(c.svm, 30n * 60n);
  await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 400n * T); // t0+30분
  await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 200n * T);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 100n * T), "WINDOW_LIMIT_EXCEEDED", c.chain);
  addTime(c.svm, 31n * 60n + 300n); // t0+66분: t0 칸만 만료
  await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 400n * T);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 1n), "WINDOW_LIMIT_EXCEEDED", c.chain);
  addTime(c.svm, 2n * 3600n); // 모두 만료
  assert.equal((await G.windowUsage(c.chain, c.vault, m)).used, 0n);
  await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 400n * T);
});

test("4. 한 건이 즉시 출금 상한을 넘으면 거부, 대기열에 올린 뒤 승인자 2명이 승인하면 나간다", async () => {
  const c = await setup();
  const [m] = c.mints;
  await G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s1, c.s2]);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 401n * T), "OVER_THRESHOLD", c.chain);
  const p = await G.queueWithdrawal(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 5_000n * T);
  assert.equal(await G.tokenBalance(c.chain, m, c.user.address), 0n);
  await rejectedBy(G.approvePending(c.chain, c.payer, c.vault, p, [c.s2]), "NOT_ENOUGH_APPROVALS", c.chain);
  await rejectedBy(G.approvePending(c.chain, c.payer, c.vault, p, [c.s2, c.s2]), "NOT_ENOUGH_APPROVALS", c.chain);
  await rejectedBy(G.approvePending(c.chain, c.payer, c.vault, p, [c.s2, c.hot]), "NOT_ENOUGH_APPROVALS", c.chain);
  await G.approvePending(c.chain, c.payer, c.vault, p, [c.s2, c.s3]);
  assert.equal(await G.tokenBalance(c.chain, m, c.user.address), 5_000n * T);
  assert.equal((await G.windowUsage(c.chain, c.vault, m)).used, 0n);
  await rejectedBy(G.approvePending(c.chain, c.payer, c.vault, p, [c.s1, c.s3]), "ALREADY_CLOSED", c.chain);
});

test("5. 토큰마다 한도가 따로 계산된다", async () => {
  const c = await setup({ tokens: 2 });
  const [a, b] = c.mints;
  await G.setPolicy(c.chain, c.payer, c.vault, a, POLICY, [c.s1, c.s2]);
  await G.setPolicy(c.chain, c.payer, c.vault, b, { windowLimit: 500n * T, largeThreshold: 500n * T }, [c.s1, c.s2]);
  for (const amt of [400n, 400n, 200n]) await G.withdraw(c.chain, c.payer, c.vault, a, c.hot, c.user.address, amt * T);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, a, c.hot, c.user.address, 1n), "WINDOW_LIMIT_EXCEEDED", c.chain);
  await G.withdraw(c.chain, c.payer, c.vault, b, c.hot, c.user.address, 500n * T);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, b, c.hot, c.user.address, 1n), "WINDOW_LIMIT_EXCEEDED", c.chain);
});

test("6. 핫키가 아닌 키의 출금, 정책 없는 토큰 출금은 거부", async () => {
  const c = await setup({ tokens: 2 });
  const [a, b] = c.mints;
  await G.setPolicy(c.chain, c.payer, c.vault, a, POLICY, [c.s1, c.s2]);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, a, c.outsider, c.user.address, 1n * T), "NOT_HOT_KEY", c.chain);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, a, c.s1, c.user.address, 1n * T), "NOT_HOT_KEY", c.chain);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, b, c.hot, c.user.address, 1n * T), "POLICY_MISSING", c.chain);
});

test("7. 정책 변경은 승인자 2명이 필요하고, 핫키는 승인자가 될 수 없다", async () => {
  const c = await setup();
  const [m] = c.mints;
  await rejectedBy(G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s1]), "NOT_ENOUGH_APPROVALS", c.chain);
  await rejectedBy(G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s1, c.hot]), "NOT_ENOUGH_APPROVALS", c.chain);
  await rejectedBy(G.setPolicy(c.chain, c.payer, c.vault, m, { windowLimit: 100n, largeThreshold: 101n }, [c.s1, c.s2]), "INVALID_POLICY", c.chain);
  await G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s3, c.s1]);
  const u = await G.windowUsage(c.chain, c.vault, m);
  assert.equal(u.limit, 1_000n * T);
});

test("8. 긴급 정지는 승인자 1명, 해제는 2명. 정지 중 출금과 대기열 등록은 거부", async () => {
  const c = await setup();
  const [m] = c.mints;
  await G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s1, c.s2]);
  await rejectedBy(G.pause(c.chain, c.payer, c.vault, c.hot), "NOT_POLICY_SIGNER", c.chain);
  await G.pause(c.chain, c.payer, c.vault, c.s3);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 1n * T), "PAUSED", c.chain);
  await rejectedBy(G.queueWithdrawal(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 1n * T), "PAUSED", c.chain);
  await rejectedBy(G.unpause(c.chain, c.payer, c.vault, [c.s3]), "NOT_ENOUGH_APPROVALS", c.chain);
  await G.unpause(c.chain, c.payer, c.vault, [c.s1, c.s3]);
  await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 1n * T);
});

test("9. 핫키 교체 뒤 옛 핫키는 거부, 새 핫키는 성공", async () => {
  const c = await setup();
  const [m] = c.mints;
  await G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s1, c.s2]);
  const fresh = await c.mk();
  await rejectedBy(G.rotateHotKey(c.chain, c.payer, c.vault, fresh.address, [c.s1]), "NOT_ENOUGH_APPROVALS", c.chain);
  await G.rotateHotKey(c.chain, c.payer, c.vault, fresh.address, [c.s1, c.s2]);
  await rejectedBy(G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.user.address, 1n * T), "NOT_HOT_KEY", c.chain);
  await G.withdraw(c.chain, c.payer, c.vault, m, fresh, c.user.address, 1n * T);
});

test("10. 대기열 취소는 승인자 2명, 취소된 요청은 승인 불가", async () => {
  const c = await setup();
  const [m] = c.mints;
  await G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s1, c.s2]);
  const p = await G.queueWithdrawal(c.chain, c.payer, c.vault, m, c.hot, c.outsider.address, 40_000n * T);
  await rejectedBy(G.cancelPending(c.chain, c.payer, c.vault, p, [c.s1]), "NOT_ENOUGH_APPROVALS", c.chain);
  await G.cancelPending(c.chain, c.payer, c.vault, p, [c.s1, c.s2]);
  await rejectedBy(G.approvePending(c.chain, c.payer, c.vault, p, [c.s1, c.s2]), "ALREADY_CLOSED", c.chain);
  assert.equal(await G.tokenBalance(c.chain, m, c.outsider.address), 0n);
});

test("11. 공격 시뮬레이션: 털린 핫키로 토큰 3종을 반복 출금해도 토큰별 1시간 한도까지만 빠진다", async () => {
  const c = await setup({ tokens: 3 });
  for (const m of c.mints) await G.setPolicy(c.chain, c.payer, c.vault, m, POLICY, [c.s1, c.s2]);
  let rejected = 0;
  for (let i = 0; i < 15; i++) {
    for (const m of c.mints) {
      try {
        await G.withdraw(c.chain, c.payer, c.vault, m, c.hot, c.outsider.address, 100n * T);
      } catch (e) {
        assert.ok(e instanceof G.GuardError && e.code === "WINDOW_LIMIT_EXCEEDED");
        rejected++;
      }
    }
  }
  assert.equal(rejected, 15);
  for (const m of c.mints) {
    assert.equal(await G.tokenBalance(c.chain, m, c.outsider.address), 1_000n * T);
    assert.equal(await G.vaultBalance(c.chain, c.vault, m), 49_000n * T);
  }
  const fails = c.chain.history.filter((h) => !h.ok);
  assert.equal(fails.length, 15);
  assert.ok(fails.every((h) => h.logs.some((l) => l.includes("WindowLimitExceeded"))));
});

test("12. 승인자 목록에 같은 키가 있으면 금고 생성 거부", async () => {
  const c = await setup();
  await rejectedBy(G.initVault(c.chain, c.payer, c.vaultId + 1n, [c.s1.address, c.s1.address, c.s2.address], c.hot.address), "DUPLICATE_SIGNER", c.chain);
});

test("13. 금고 생성 시 핫키 주소는 모든 승인자 주소와 달라야 한다", async () => {
  const c = await setup();
  const vaultId = c.vaultId + 1n;
  const approvers = [c.s1.address, c.s2.address, c.s3.address] as const;

  for (const address of approvers) {
    await rejectedBy(
      G.initVault(c.chain, c.payer, vaultId, [...approvers], address),
      "HOT_KEY_MATCHES_APPROVER",
      c.chain,
    );
  }

  const vault = await G.initVault(c.chain, c.payer, vaultId, [...approvers], c.hot.address);
  assert.ok(await c.chain.getAccount(vault));
});

test("14. 핫키 교체 시 승인자와 겹치는 주소를 거부하고 기존 설정을 유지한다", async () => {
  const c = await setup();
  const originalVault = await c.chain.getAccount(c.vault);
  assert.ok(originalVault);
  const originalData = originalVault.data.slice();

  for (const approver of [c.s1, c.s2, c.s3]) {
    await rejectedBy(
      G.rotateHotKey(c.chain, c.payer, c.vault, approver.address, [c.s1, c.s2]),
      "HOT_KEY_MATCHES_APPROVER",
      c.chain,
    );
  }

  assert.deepEqual((await c.chain.getAccount(c.vault))?.data, originalData);
});
