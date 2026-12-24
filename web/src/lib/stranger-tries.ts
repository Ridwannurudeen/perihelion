import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { REQ_BORROW, REQ_SUPPLY_COLLATERAL } from "./chain";
import type { Deployment } from "./deployment";
import { errorCode, simulate } from "./liveProof";

/** One way for an outsider to get at the shares, asked as a test call. */
export interface StrangerTry {
  title: string;
  /** Unsigned, for a throwaway account that does not exist. */
  transaction: string;
  /** Why each expected error code is a refusal, in plain words. */
  refusals: Record<number, string>;
  /** The call and its codes, for the technical details. */
  detail: string;
  tests: readonly string[];
}

export type TryAnswer =
  | { status: "refused"; plain: string; code: number; ledger: number }
  | { status: "none"; message: string };

const ONE = 10_000_000n;

function request(type: number, asset: string, amount: bigint): xdr.ScVal {
  return nativeToScVal(
    { address: asset, amount, request_type: type },
    {
      type: {
        address: ["symbol", "address"],
        amount: ["symbol", "i128"],
        request_type: ["symbol", "u32"],
      },
    },
  );
}

/** The three tries, for a new account address whose key is thrown away. */
export function strangerTries({ contracts, networkPassphrase }: Deployment): StrangerTry[] {
  const address = Keypair.random().publicKey();
  const stranger = Address.fromString(address).toScVal();
  const call = (contract: string, method: string, ...args: xdr.ScVal[]) =>
    new TransactionBuilder(new Account(address, "0"), { fee: BASE_FEE, networkPassphrase })
      .addOperation(new Contract(contract).call(method, ...args))
      .setTimeout(0)
      .build()
      .toXDR();
  return [
    {
      title: "Sign up as a holder of the shares",
      transaction: call(contracts.cover, "register_redeemer", stranger),
      refusals: {
        13: "This account is not set up to hold the shares. Even one that is needs the issuer's approval.",
      },
      detail:
        "cover.register_redeemer(stranger). Expected #13 (trustline missing) from the share token, before the cover's own check. An account with a trustline but no approval gets CoverError.NotAuthorized (#7), which our test covers.",
      tests: ["unauthorized_outsider_cannot_register_or_withdraw_note"],
    },
    {
      title: "Cash in a loan receipt for shares",
      transaction: call(
        contracts.cover,
        "request_redeem",
        stranger,
        nativeToScVal(ONE, { type: "i128" }),
        nativeToScVal(0n, { type: "i128" }),
      ),
      refusals: {
        2: "This account has no loan receipt to cash in.",
        6: "The shared pool has less than one free loan receipt. The shares behind an open loan are never in that pool.",
      },
      detail:
        "cover.request_redeem(stranger, 1 NOTE, 0). Expected CoverError.ExceedsOutstanding (#6), or NoteError.InsufficientBalance (#2) when the shared pool has room.",
      tests: ["redeem_cannot_drain_unsettled_backing"],
    },
    {
      title: "Borrow a loan receipt from the lending pool",
      transaction: call(
        contracts.pool,
        "submit",
        stranger,
        stranger,
        stranger,
        xdr.ScVal.scvVec([
          request(REQ_SUPPLY_COLLATERAL, contracts.usdc, 100n * ONE),
          request(REQ_BORROW, contracts.note, ONE),
        ]),
      ),
      refusals: { 1207: "The lending pool does not lend out loan receipts." },
      detail:
        "pool.submit(supply 100 USDC, borrow 1 NOTE). Expected PoolError.InvalidUtilRate (#1207).",
      tests: ["note_cannot_be_borrowed", "note_unborrowable_with_zero_l_factor_alone"],
    },
  ];
}

const NO_ANSWER = "The network did not answer. No result is shown.";

/** A refusal is only an expected error code from the live contract. */
export function readTry(item: StrangerTry, body: unknown): TryAnswer {
  const result = (body as { result?: { latestLedger?: unknown; error?: unknown } } | null)?.result;
  const ledger = result?.latestLedger;
  if (typeof ledger !== "number") return { status: "none", message: NO_ANSWER };
  if (typeof result?.error !== "string") {
    return {
      status: "none",
      message: "The test call was not refused, which we did not expect. Nothing was sent.",
    };
  }
  const code = errorCode(result.error);
  const plain = code === null ? undefined : item.refusals[code];
  return code !== null && plain
    ? { status: "refused", plain, code, ledger }
    : {
        status: "none",
        message: "The call stopped for a reason we did not expect, so no result is shown.",
      };
}

export async function askTry(
  rpcUrl: string,
  item: StrangerTry,
  signal: AbortSignal,
): Promise<TryAnswer> {
  try {
    return readTry(item, await simulate(rpcUrl, item.title, item.transaction, signal));
  } catch {
    return { status: "none", message: NO_ANSWER };
  }
}

export function triesSummary(answers: readonly TryAnswer[]): string {
  const refused = answers.filter((answer) => answer.status === "refused").length;
  if (refused === answers.length) return "The live contracts refused all three.";
  if (refused === 0) return "No result. None of the three tries got a clear answer.";
  return `The live contracts refused ${refused} of ${answers.length}. ${
    answers.length - refused === 1 ? "The other try has" : "The other tries have"
  } no result.`;
}
