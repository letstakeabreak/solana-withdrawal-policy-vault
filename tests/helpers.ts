import { LiteSVM } from "litesvm";
import { generateKeyPairSigner, lamports, type TransactionSigner, type Address } from "@solana/kit";
import * as G from "../src/guard.ts";

export const T = 1_000_000n; // decimals 6 기준 토큰 1개

export async function setup(opts: { tokens?: number } = {}) {
  const svm = new LiteSVM().withDefaultPrograms();
  G.loadGuardProgram(svm);
  setTime(svm, 1_800_000_000n);
  const chain = G.liteSvmChain(svm);
  const mk = async () => {
    const s = await generateKeyPairSigner();
    svm.airdrop(s.address, lamports(10_000_000_000n));
    return s;
  };
  const payer = await mk();
  const s1 = await mk(), s2 = await mk(), s3 = await mk();
  const hot = await mk();
  const user = await mk();
  const outsider = await mk();
  const vaultId = BigInt(Math.floor(Math.random() * 1e9));
  const vault = await G.initVault(chain, payer, vaultId, [s1.address, s2.address, s3.address], hot.address);
  const mints: Address[] = [];
  for (let i = 0; i < (opts.tokens ?? 1); i++) {
    const m = await G.createTestMint(chain, payer, 6);
    await G.fundVault(chain, payer, vault, m, 50_000n * T);
    mints.push(m);
  }
  return { svm, chain, payer, s1, s2, s3, hot, user, outsider, vault, vaultId, mints, mk };
}

export function setTime(svm: LiteSVM, unix: bigint) {
  const c = svm.getClock();
  c.unixTimestamp = unix;
  svm.setClock(c);
}

export function addTime(svm: LiteSVM, seconds: bigint) {
  setTime(svm, svm.getClock().unixTimestamp + seconds);
}

export async function rejectedBy(p: Promise<unknown>, code: string, chain: G.Chain, sentToChain = true) {
  const before = chain.history.length;
  try {
    await p;
  } catch (e: any) {
    if (!(e instanceof G.GuardError)) throw new Error(`GuardError가 아님: ${e?.message}`);
    if (e.code !== code) throw new Error(`코드 ${e.code}, 기대 ${code}\n${e.logs?.join("\n")}`);
    if (sentToChain) {
      const last = chain.history[chain.history.length - 1];
      if (chain.history.length <= before || last.ok) throw new Error("체인에 보내지 않고 거부함");
      if (!last.logs.some((l) => l.includes(`Error Code: `))) throw new Error("체인 로그에 Anchor 오류 이름이 없음");
    }
    return e as G.GuardError;
  }
  throw new Error(`거부되지 않음, 기대 ${code}`);
}

export type Signer = TransactionSigner;
