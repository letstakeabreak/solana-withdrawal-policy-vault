import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Decoder,
  getProgramDerivedAddress,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import {
  getCreateAccountInstruction,
  SYSTEM_PROGRAM_ADDRESS,
} from "@solana-program/system";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getInitializeMint2Instruction,
  getMintSize,
  getMintToInstruction,
  getTokenDecoder,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { FailedTransactionMetadata, type LiteSVM } from "litesvm";

export const PROGRAM_ID: Address = address("GwdynvbEK3inxVbaCYgJnUhPVnNRkJZ6gtdN1dT8KfRF");

const BUCKET_SECONDS = 300n;
const BUCKET_COUNT = 12;

export type SendResult = {
  label: string;
  ok: boolean;
  signature?: string;
  logs: string[];
  error?: string;
};

export interface Chain {
  send(label: string, instructions: Instruction[], feePayer: TransactionSigner): Promise<SendResult>;
  getAccount(address: Address): Promise<{ data: Uint8Array; programAddress: Address } | null>;
  minimumBalance(space: bigint): Promise<bigint>;
  now(): Promise<bigint>;
  history: SendResult[];
}

export type GuardErrorCode =
  | "DUPLICATE_SIGNER"
  | "NOT_ENOUGH_APPROVALS"
  | "INVALID_POLICY"
  | "PAUSED"
  | "NOT_HOT_KEY"
  | "POLICY_MISSING"
  | "OVER_THRESHOLD"
  | "WINDOW_LIMIT_EXCEEDED"
  | "ALREADY_CLOSED"
  | "NOT_POLICY_SIGNER"
  | "HOT_KEY_MATCHES_APPROVER";

export class GuardError extends Error {
  code: GuardErrorCode;
  logs: string[];

  constructor(code: GuardErrorCode, message: string, logs: string[]) {
    super(message);
    this.name = "GuardError";
    this.code = code;
    this.logs = logs;
  }
}

const ANCHOR_ERROR_MAP: Record<string, GuardErrorCode> = {
  DuplicateSigner: "DUPLICATE_SIGNER",
  NotEnoughApprovals: "NOT_ENOUGH_APPROVALS",
  InvalidPolicy: "INVALID_POLICY",
  Paused: "PAUSED",
  NotHotKey: "NOT_HOT_KEY",
  PolicyMissing: "POLICY_MISSING",
  OverThreshold: "OVER_THRESHOLD",
  WindowLimitExceeded: "WINDOW_LIMIT_EXCEEDED",
  AlreadyClosed: "ALREADY_CLOSED",
  NotPolicySigner: "NOT_POLICY_SIGNER",
  HotKeyMatchesApprover: "HOT_KEY_MATCHES_APPROVER",
};

const addressEncoder = getAddressEncoder();
const addressDecoder = getAddressDecoder();
const base58Decoder = getBase58Decoder();
const tokenDecoder = getTokenDecoder();
const textEncoder = new TextEncoder();

export function loadGuardProgram(svm: LiteSVM): void {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const soPath = path.resolve(here, "../target/deploy/vault_guard.so");
  svm.addProgramFromFile(PROGRAM_ID, soPath);
}

export function liteSvmChain(svm: LiteSVM): Chain {
  const history: SendResult[] = [];

  return {
    history,
    async send(label: string, instructions: Instruction[], feePayer: TransactionSigner): Promise<SendResult> {
      svm.expireBlockhash();
      const message = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(feePayer, m),
        (m) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
        (m) => appendTransactionMessageInstructions(instructions, m),
      );
      const tx = await signTransactionMessageWithSigners(message);
      const raw = svm.sendTransaction(tx);

      let result: SendResult;
      if (raw instanceof FailedTransactionMetadata) {
        const meta = raw.meta();
        result = {
          label,
          ok: false,
          signature: base58Decoder.decode(meta.signature()),
          logs: meta.logs(),
          error: raw.toString(),
        };
      } else {
        result = {
          label,
          ok: true,
          signature: base58Decoder.decode(raw.signature()),
          logs: raw.logs(),
        };
      }

      history.push(result);
      return result;
    },
    async getAccount(addr: Address) {
      const acc = svm.getAccount(addr);
      if (!acc.exists) return null;
      return { data: acc.data, programAddress: acc.programAddress };
    },
    async minimumBalance(space: bigint): Promise<bigint> {
      return svm.minimumBalanceForRentExemption(space);
    },
    async now(): Promise<bigint> {
      return svm.getClock().unixTimestamp;
    },
  };
}

function discriminator(prefix: "global" | "account", name: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(`${prefix}:${name}`).digest().subarray(0, 8));
}

function u64Le(value: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, value, true);
  return buf;
}

function pubkeyBytes(addr: Address): Uint8Array {
  return new Uint8Array(addressEncoder.encode(addr));
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function readonlyMeta(addr: Address): AccountMeta {
  return { address: addr, role: AccountRole.READONLY };
}

function writableMeta(addr: Address): AccountMeta {
  return { address: addr, role: AccountRole.WRITABLE };
}

function readonlySignerMeta(signer: TransactionSigner): AccountSignerMeta {
  return { address: signer.address, role: AccountRole.READONLY_SIGNER, signer };
}

function writableSignerMeta(signer: TransactionSigner): AccountSignerMeta {
  return { address: signer.address, role: AccountRole.WRITABLE_SIGNER, signer };
}

function assertChainOk(res: SendResult): SendResult {
  if (res.ok) return res;
  for (const line of res.logs) {
    const match = line.match(/Error Code:\s*([A-Za-z0-9_]+)/);
    if (match && match[1] in ANCHOR_ERROR_MAP) {
      const anchorName = match[1];
      const code = ANCHOR_ERROR_MAP[anchorName];
      throw new GuardError(code, `${res.label} failed with ${anchorName}`, res.logs);
    }
  }
  throw new Error(`${res.label} failed: ${res.error ?? "unknown error"}\n${res.logs.join("\n")}`);
}

export async function findVaultPda(vaultId: bigint): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: [textEncoder.encode("vault"), u64Le(vaultId)],
  });
  return pda;
}

export async function findPolicyPda(vault: Address, mint: Address): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: [textEncoder.encode("policy"), pubkeyBytes(vault), pubkeyBytes(mint)],
  });
  return pda;
}

export async function findPendingPda(vault: Address, index: bigint): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: [textEncoder.encode("pending"), pubkeyBytes(vault), u64Le(index)],
  });
  return pda;
}

async function findAta(owner: Address, mint: Address): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({
    owner,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    mint,
  });
  return ata;
}

type VaultAccountData = {
  vaultId: bigint;
  signers: [Address, Address, Address];
  hotKey: Address;
  paused: boolean;
  pendingCount: bigint;
  bump: number;
};

type TokenPolicyAccountData = {
  windowLimit: bigint;
  largeThreshold: bigint;
  buckets: bigint[];
  bucketIds: bigint[];
  bump: number;
};

type PendingAccountData = {
  vault: Address;
  mint: Address;
  destination: Address;
  amount: bigint;
  createdAt: bigint;
  executed: boolean;
  cancelled: boolean;
  bump: number;
};

const VAULT_DISC = discriminator("account", "Vault");
const POLICY_DISC = discriminator("account", "TokenPolicy");
const PENDING_DISC = discriminator("account", "Pending");

function decodeVault(data: Uint8Array): VaultAccountData {
  if (data.length < 154 || !bytesEqual(data.subarray(0, 8), VAULT_DISC)) {
    throw new Error("Invalid Vault account data");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const vaultId = view.getBigUint64(8, true);
  const s0 = addressDecoder.decode(data.subarray(16, 48));
  const s1 = addressDecoder.decode(data.subarray(48, 80));
  const s2 = addressDecoder.decode(data.subarray(80, 112));
  const hotKey = addressDecoder.decode(data.subarray(112, 144));
  const paused = data[144] !== 0;
  const pendingCount = view.getBigUint64(145, true);
  const bump = data[153];
  return { vaultId, signers: [s0, s1, s2], hotKey, paused, pendingCount, bump };
}

function decodeTokenPolicy(data: Uint8Array): TokenPolicyAccountData {
  if (data.length < 217 || !bytesEqual(data.subarray(0, 8), POLICY_DISC)) {
    throw new Error("Invalid TokenPolicy account data");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const windowLimit = view.getBigUint64(8, true);
  const largeThreshold = view.getBigUint64(16, true);
  const buckets: bigint[] = [];
  for (let i = 0; i < BUCKET_COUNT; i++) {
    buckets.push(view.getBigUint64(24 + i * 8, true));
  }
  const bucketIds: bigint[] = [];
  for (let i = 0; i < BUCKET_COUNT; i++) {
    bucketIds.push(view.getBigInt64(120 + i * 8, true));
  }
  const bump = data[216];
  return { windowLimit, largeThreshold, buckets, bucketIds, bump };
}

function decodePending(data: Uint8Array): PendingAccountData {
  if (data.length < 123 || !bytesEqual(data.subarray(0, 8), PENDING_DISC)) {
    throw new Error("Invalid Pending account data");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const vault = addressDecoder.decode(data.subarray(8, 40));
  const mint = addressDecoder.decode(data.subarray(40, 72));
  const destination = addressDecoder.decode(data.subarray(72, 104));
  const amount = view.getBigUint64(104, true);
  const createdAt = view.getBigInt64(112, true);
  const executed = data[120] !== 0;
  const cancelled = data[121] !== 0;
  const bump = data[122];
  return { vault, mint, destination, amount, createdAt, executed, cancelled, bump };
}

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  return r !== 0n && (r < 0n) !== (b < 0n) ? q - 1n : q;
}

export async function initVault(
  chain: Chain,
  payer: TransactionSigner,
  vaultId: bigint,
  signers: [Address, Address, Address],
  hotKey: Address,
): Promise<Address> {
  const vault = await findVaultPda(vaultId);
  const ix: Instruction = {
    programAddress: PROGRAM_ID,
    accounts: [
      writableMeta(vault),
      writableSignerMeta(payer),
      readonlyMeta(SYSTEM_PROGRAM_ADDRESS),
    ],
    data: concatBytes(
      discriminator("global", "init_vault"),
      u64Le(vaultId),
      pubkeyBytes(signers[0]),
      pubkeyBytes(signers[1]),
      pubkeyBytes(signers[2]),
      pubkeyBytes(hotKey),
    ),
  };
  assertChainOk(await chain.send("init_vault", [ix], payer));
  return vault;
}

export async function createTestMint(
  chain: Chain,
  payer: TransactionSigner,
  decimals: number,
): Promise<Address> {
  const mint = await generateKeyPairSigner();
  const space = BigInt(getMintSize());
  const lamports = await chain.minimumBalance(space);
  const createIx = getCreateAccountInstruction({
    payer,
    newAccount: mint,
    lamports,
    space,
    programAddress: TOKEN_PROGRAM_ADDRESS,
  });
  const initIx = getInitializeMint2Instruction({
    mint: mint.address,
    decimals,
    mintAuthority: payer.address,
    freezeAuthority: null,
  });
  assertChainOk(await chain.send("create_test_mint", [createIx, initIx], payer));
  return mint.address;
}

export async function fundVault(
  chain: Chain,
  payer: TransactionSigner,
  vault: Address,
  mint: Address,
  amount: bigint,
): Promise<SendResult> {
  const vaultAta = await findAta(vault, mint);
  const createAtaIx = getCreateAssociatedTokenIdempotentInstruction({
    payer,
    ata: vaultAta,
    owner: vault,
    mint,
  });
  const mintToIx = getMintToInstruction({
    mint,
    token: vaultAta,
    mintAuthority: payer,
    amount,
  });
  return assertChainOk(await chain.send("fund_vault", [createAtaIx, mintToIx], payer));
}

export async function setPolicy(
  chain: Chain,
  payer: TransactionSigner,
  vault: Address,
  mint: Address,
  policy: { windowLimit: bigint; largeThreshold: bigint },
  approvers: TransactionSigner[],
): Promise<SendResult> {
  const policyPda = await findPolicyPda(vault, mint);
  const ix: Instruction = {
    programAddress: PROGRAM_ID,
    accounts: [
      readonlyMeta(vault),
      readonlyMeta(mint),
      writableMeta(policyPda),
      writableSignerMeta(payer),
      readonlyMeta(SYSTEM_PROGRAM_ADDRESS),
      ...approvers.map(readonlySignerMeta),
    ],
    data: concatBytes(
      discriminator("global", "set_policy"),
      u64Le(policy.windowLimit),
      u64Le(policy.largeThreshold),
    ),
  };
  return assertChainOk(await chain.send("set_policy", [ix], payer));
}

export async function withdraw(
  chain: Chain,
  payer: TransactionSigner,
  vault: Address,
  mint: Address,
  hotKey: TransactionSigner,
  destination: Address,
  amount: bigint,
): Promise<SendResult> {
  const policyPda = await findPolicyPda(vault, mint);
  const vaultAta = await findAta(vault, mint);
  const destAta = await findAta(destination, mint);

  const createDestAtaIx = getCreateAssociatedTokenIdempotentInstruction({
    payer,
    ata: destAta,
    owner: destination,
    mint,
  });
  const withdrawIx: Instruction = {
    programAddress: PROGRAM_ID,
    accounts: [
      readonlyMeta(vault),
      readonlyMeta(mint),
      writableMeta(policyPda),
      readonlySignerMeta(hotKey),
      writableMeta(vaultAta),
      readonlyMeta(destination),
      writableMeta(destAta),
      readonlyMeta(TOKEN_PROGRAM_ADDRESS),
    ],
    data: concatBytes(discriminator("global", "withdraw"), u64Le(amount)),
  };
  return assertChainOk(await chain.send("withdraw", [createDestAtaIx, withdrawIx], payer));
}

export async function queueWithdrawal(
  chain: Chain,
  payer: TransactionSigner,
  vault: Address,
  mint: Address,
  hotKey: TransactionSigner,
  destination: Address,
  amount: bigint,
): Promise<Address> {
  const vaultAcc = await chain.getAccount(vault);
  if (!vaultAcc) throw new Error(`Vault account not found: ${vault}`);
  const vaultData = decodeVault(vaultAcc.data);
  const policyPda = await findPolicyPda(vault, mint);
  const pendingPda = await findPendingPda(vault, vaultData.pendingCount);

  const ix: Instruction = {
    programAddress: PROGRAM_ID,
    accounts: [
      writableMeta(vault),
      readonlyMeta(mint),
      readonlyMeta(policyPda),
      readonlySignerMeta(hotKey),
      readonlyMeta(destination),
      writableMeta(pendingPda),
      writableSignerMeta(payer),
      readonlyMeta(SYSTEM_PROGRAM_ADDRESS),
    ],
    data: concatBytes(discriminator("global", "queue_withdrawal"), u64Le(amount)),
  };
  assertChainOk(await chain.send("queue_withdrawal", [ix], payer));
  return pendingPda;
}

export async function approvePending(
  chain: Chain,
  payer: TransactionSigner,
  vault: Address,
  pending: Address,
  approvers: TransactionSigner[],
): Promise<SendResult> {
  const pendingAcc = await chain.getAccount(pending);
  if (!pendingAcc) throw new Error(`Pending account not found: ${pending}`);
  const pendingData = decodePending(pendingAcc.data);
  const vaultAta = await findAta(vault, pendingData.mint);
  const destAta = await findAta(pendingData.destination, pendingData.mint);

  const createDestAtaIx = getCreateAssociatedTokenIdempotentInstruction({
    payer,
    ata: destAta,
    owner: pendingData.destination,
    mint: pendingData.mint,
  });
  const approveIx: Instruction = {
    programAddress: PROGRAM_ID,
    accounts: [
      readonlyMeta(vault),
      writableMeta(pending),
      readonlyMeta(pendingData.mint),
      writableMeta(vaultAta),
      readonlyMeta(pendingData.destination),
      writableMeta(destAta),
      readonlyMeta(TOKEN_PROGRAM_ADDRESS),
      ...approvers.map(readonlySignerMeta),
    ],
    data: discriminator("global", "approve_pending"),
  };
  return assertChainOk(await chain.send("approve_pending", [createDestAtaIx, approveIx], payer));
}

export async function cancelPending(
  chain: Chain,
  payer: TransactionSigner,
  vault: Address,
  pending: Address,
  approvers: TransactionSigner[],
): Promise<SendResult> {
  const ix: Instruction = {
    programAddress: PROGRAM_ID,
    accounts: [
      readonlyMeta(vault),
      writableMeta(pending),
      ...approvers.map(readonlySignerMeta),
    ],
    data: discriminator("global", "cancel_pending"),
  };
  return assertChainOk(await chain.send("cancel_pending", [ix], payer));
}

export async function pause(
  chain: Chain,
  payer: TransactionSigner,
  vault: Address,
  signer: TransactionSigner,
): Promise<SendResult> {
  const ix: Instruction = {
    programAddress: PROGRAM_ID,
    accounts: [
      writableMeta(vault),
      readonlySignerMeta(signer),
    ],
    data: discriminator("global", "pause"),
  };
  return assertChainOk(await chain.send("pause", [ix], payer));
}

export async function unpause(
  chain: Chain,
  payer: TransactionSigner,
  vault: Address,
  approvers: TransactionSigner[],
): Promise<SendResult> {
  const ix: Instruction = {
    programAddress: PROGRAM_ID,
    accounts: [
      writableMeta(vault),
      ...approvers.map(readonlySignerMeta),
    ],
    data: discriminator("global", "unpause"),
  };
  return assertChainOk(await chain.send("unpause", [ix], payer));
}

export async function rotateHotKey(
  chain: Chain,
  payer: TransactionSigner,
  vault: Address,
  newHotKey: Address,
  approvers: TransactionSigner[],
): Promise<SendResult> {
  const ix: Instruction = {
    programAddress: PROGRAM_ID,
    accounts: [
      writableMeta(vault),
      ...approvers.map(readonlySignerMeta),
    ],
    data: concatBytes(discriminator("global", "rotate_hot_key"), pubkeyBytes(newHotKey)),
  };
  return assertChainOk(await chain.send("rotate_hot_key", [ix], payer));
}

export async function windowUsage(
  chain: Chain,
  vault: Address,
  mint: Address,
): Promise<{ used: bigint; limit: bigint; remaining: bigint }> {
  const policyPda = await findPolicyPda(vault, mint);
  const acc = await chain.getAccount(policyPda);
  if (!acc) {
    throw new GuardError("POLICY_MISSING", `TokenPolicy not found for mint ${mint}`, []);
  }
  const policy = decodeTokenPolicy(acc.data);
  const now = await chain.now();
  const curBucketId = floorDiv(now, BUCKET_SECONDS);
  const cutoff = curBucketId - BigInt(BUCKET_COUNT);

  let used = 0n;
  for (let i = 0; i < BUCKET_COUNT; i++) {
    if (policy.bucketIds[i] > cutoff) {
      used += policy.buckets[i];
    }
  }
  const limit = policy.windowLimit;
  const remaining = limit > used ? limit - used : 0n;
  return { used, limit, remaining };
}

export async function tokenBalance(
  chain: Chain,
  mint: Address,
  owner: Address,
): Promise<bigint> {
  const ata = await findAta(owner, mint);
  const acc = await chain.getAccount(ata);
  if (!acc) return 0n;
  return tokenDecoder.decode(acc.data).amount;
}

export async function vaultBalance(
  chain: Chain,
  vault: Address,
  mint: Address,
): Promise<bigint> {
  return tokenBalance(chain, mint, vault);
}
