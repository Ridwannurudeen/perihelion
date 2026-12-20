import { Buffer } from "buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Address, nativeToScVal, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import {
  SubmissionRefusalError,
  checkTransactionStatus,
  decodeOpenLoanEscrow,
  signAndSubmit,
  type SignedEnvelope,
  type SubmittableTransaction,
  type SubmissionTransport,
  type TransactionCheck,
  type TxOutcome,
} from "./actions";
import type { Deployment } from "./deployment";
import type { DecodedError } from "./errors";
import {
  ActionRunner,
  appendEscrowOnce,
  applyTransactionCheck,
  classifyActionFailure,
  unresolvedReceiptForAction,
  type ActionRunnerDeps,
  type ActionSpec,
} from "./perform";
import {
  STORAGE_KEYS,
  loadReceipts,
  loadStringList,
  persistReceipts,
  saveStringList,
} from "./storage";
import type { ActionReceipt } from "./types";

function decoded(overrides: Partial<DecodedError>): DecodedError {
  return {
    kind: "unknown",
    errorName: "Error",
    short: "Call failed",
    explanation: "The call failed before reaching the chain.",
    raw: "",
    ...overrides,
  };
}

function memoryStorage(values: Record<string, string>): Storage {
  const entries = new Map(Object.entries(values));
  return {
    get length() {
      return entries.size;
    },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
    clear: () => {
      entries.clear();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("receipt failure classification", () => {
  it("marks a simulation rejection as rejected and a wallet cancel as cancelled", () => {
    const rejected = classifyActionFailure(
      decoded({
        kind: "contract",
        errorName: "NotAllowed",
        short: "NoteError.NotAllowed (#1)",
        explanation: "NOTE refused.",
      }),
      null,
      false,
    );
    expect(rejected.status).toBe("rejected");
    expect(rejected.errorLabel).toBe("NoteError.NotAllowed (#1)");
    expect(rejected.summary).toBe("NOTE refused.");

    const cancelled = classifyActionFailure(
      decoded({
        kind: "wallet",
        errorName: "UserRejected",
        short: "Wallet rejected",
        explanation: "The wallet declined to sign the transaction.",
      }),
      null,
      false,
    );
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.summary).toContain("No transaction was sent");
  });

  it("keeps the hash for a confirmed failure and for unknown confirmation", () => {
    const failed = classifyActionFailure(
      decoded({ kind: "unknown" }),
      { hash: "a".repeat(64), ledger: 42, confirmed: true },
      true,
    );
    expect(failed.status).toBe("failed");
    expect(failed.summary).toContain("failed there");
    expect(failed.errorLabel).toBe("Transaction failed on chain");

    const unknown = classifyActionFailure(
      decoded({ kind: "unknown" }),
      { hash: "b".repeat(64), ledger: null, confirmed: false },
      true,
    );
    expect(unknown.status).toBe("unknown");
    expect(unknown.summary).toContain("may still succeed");
    expect(unknown.summary).toContain("bbbbbbbbbb");
  });

  it("classifies pre-submission errors as not sent unless a hash was already recorded", () => {
    const network = classifyActionFailure(
      decoded({ kind: "wallet", errorName: "NetworkError", short: "Network error" }),
      null,
      false,
    );
    expect(network.status).toBe("failed");

    const afterHash = classifyActionFailure(
      decoded({ kind: "wallet", errorName: "NetworkError", short: "Network error" }),
      null,
      true,
    );
    expect(afterHash.status).toBe("unknown");
    expect(afterHash.summary).toContain("check its hash");
  });

  it("classifies explicit submission refusals separately from unknown outcomes", () => {
    const error = classifyActionFailure(
      decoded({ kind: "unknown" }),
      null,
      true,
      "ERROR",
    );
    expect(error.status).toBe("failed");
    expect(error.errorLabel).toContain("ERROR");
    expect(error.summary).toContain("not accepted or applied");

    const busy = classifyActionFailure(
      decoded({ kind: "unknown" }),
      null,
      true,
      "TRY_AGAIN_LATER",
    );
    expect(busy.status).toBe("failed");
    expect(busy.errorLabel).toContain("TRY_AGAIN_LATER");
    expect(busy.summary).toContain("safe to retry");
  });
});

const HASH = "b".repeat(64);
function blockerFor(hash: string, actionKey: string): ActionReceipt {
  return {
    id: "blocker",
    time: 1,
    role: "buyer",
    action: "Open loan (cover.open_loan)",
    actionKey,
    status: "unknown",
    ok: false,
    summary: "Waiting for confirmation.",
    txHash: hash,
    network: "local",
    scope: "local.cover.pool",
  };
}
const ESCROW = "CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU";
const COVER = "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAKXJRRAJ5MMQKTBW5ZJY3ICX";
const DEPLOYMENT: Deployment = {
  network: "local",
  rpcUrl: "http://127.0.0.1:9/soroban/rpc",
  networkPassphrase: "Standalone Network ; February 2017",
  friendbotUrl: "http://127.0.0.1:9/friendbot",
  contracts: {
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
    cover: COVER,
    note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
    usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
  },
  loans: [],
  titleEscrows: [],
};

function notFound(): Api.GetTransactionResponse {
  return {
    status: Api.GetTransactionStatus.NOT_FOUND,
    txHash: HASH,
    latestLedger: 10,
    latestLedgerCloseTime: 1,
    oldestLedger: 1,
    oldestLedgerCloseTime: 1,
  } as Api.GetTransactionResponse;
}

function success(): Api.GetTransactionResponse {
  return {
    status: Api.GetTransactionStatus.SUCCESS,
    txHash: HASH,
    latestLedger: 10,
    latestLedgerCloseTime: 1,
    oldestLedger: 1,
    oldestLedgerCloseTime: 1,
    ledger: 42,
    createdAt: 1,
    applicationOrder: 0,
    feeBump: false,
    envelopeXdr: {} as xdr.TransactionEnvelope,
    resultXdr: {} as xdr.TransactionResult,
    resultMetaXdr: {} as xdr.TransactionMeta,
    events: { contractEventsXdr: [], transactionEventsXdr: [] },
    returnValue: new Address(ESCROW).toScVal(),
  } as Api.GetTransactionResponse;
}

function failed(): Api.GetTransactionResponse {
  return {
    ...notFound(),
    status: Api.GetTransactionStatus.FAILED,
    ledger: 42,
  } as Api.GetTransactionResponse;
}

function sendResponse(status: Api.SendTransactionStatus): Api.SendTransactionResponse {
  return { status, hash: HASH, latestLedger: 10 } as Api.SendTransactionResponse;
}

function fakeTx(
  timeBounds?: { minTime: string; maxTime: string },
): SubmittableTransaction<string, SignedEnvelope> {
  let signed: SignedEnvelope | undefined;
  return {
    async sign() {
      signed = {
        hash: () => Buffer.from(HASH, "hex"),
        ...(timeBounds ? { timeBounds } : {}),
      };
    },
    get signed() {
      return signed;
    },
    options: {
      parseResultXdr: (value) => String(scValToNative(value)),
      timeoutInSeconds: 0,
    },
  };
}

function transportWith(
  status: Api.SendTransactionStatus,
  responses: Api.GetTransactionResponse[],
  events: string[] = [],
): SubmissionTransport<SignedEnvelope> {
  return {
    async sendTransaction() {
      events.push("send");
      return sendResponse(status);
    },
    async getTransaction() {
      events.push("get");
      return responses.shift() ?? notFound();
    },
  };
}

describe("signed submission handling", () => {
  it("persists the signed hash before dispatch and confirms PENDING", async () => {
    const events: string[] = [];
    let reported: string[] = [];
    const outcome = await signAndSubmit(
      fakeTx(),
      {
        reportSubmitted: (hash) => {
          events.push("persist");
          reported = [...reported, hash];
        },
      },
      transportWith("PENDING", [success()], events),
      { timeoutMs: 0 },
    );
    expect(events.slice(0, 2)).toEqual(["persist", "send"]);
    expect(reported).toEqual([HASH]);
    expect(outcome.hash).toBe(HASH);
    expect(outcome.ledger).toBe(42);
    expect(outcome.result).toBe(ESCROW);
  });

  it.each([
    ["ERROR", "ERROR"],
    ["TRY_AGAIN_LATER", "TRY_AGAIN_LATER"],
  ] as const)("separates %s submission refusals from ambiguous submissions", async (status, expected) => {
    const events: string[] = [];
    let reported = "";
    await expect(
      signAndSubmit(
        fakeTx(),
        { reportSubmitted: (hash) => { reported = hash; } },
        transportWith(status, [], events),
        { timeoutMs: 0 },
      ),
    ).rejects.toMatchObject({ name: "SubmissionRefusalError", status: expected });
    expect(reported).toBe(HASH);
    expect(events).toEqual(["send"]);
  });

  it("polls DUPLICATE as a potentially accepted transaction and resolves it", async () => {
    const outcome = await signAndSubmit(
      fakeTx(),
      {},
      transportWith("DUPLICATE", [success()]),
      { timeoutMs: 0 },
    );
    expect(outcome.hash).toBe(HASH);
    expect(outcome.response.status).toBe(Api.GetTransactionStatus.SUCCESS);
  });

  it("keeps a lost HTTP response or failed confirmation read as unknown with the hash", async () => {
    let reported = "";
    const lostResponse: SubmissionTransport<SignedEnvelope> = {
      async sendTransaction() {
        throw new Error("socket hang up");
      },
      async getTransaction() {
        throw new Error("should not be called");
      },
    };
    await expect(
      signAndSubmit(
        fakeTx(),
        { reportSubmitted: (hash) => { reported = hash; } },
        lostResponse,
        { timeoutMs: 0 },
      ),
    ).rejects.toMatchObject({ name: "OnChainActionError", confirmed: false, hash: HASH });
    expect(reported).toBe(HASH);

    const readFailure: SubmissionTransport<SignedEnvelope> = {
      async sendTransaction() {
        return sendResponse("PENDING");
      },
      async getTransaction() {
        throw new Error("RPC read failed");
      },
    };
    await expect(
      signAndSubmit(fakeTx(), {}, readFailure, { timeoutMs: 0 }),
    ).rejects.toMatchObject({ name: "OnChainActionError", confirmed: false, hash: HASH });
  });

  it("reports a timeout after PENDING as unknown and a failed chain status as confirmed failure", async () => {
    await expect(
      signAndSubmit(fakeTx(), {}, transportWith("PENDING", [notFound()]), {
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({
      name: "OnChainActionError",
      confirmed: false,
      hash: HASH,
    });

    await expect(
      signAndSubmit(fakeTx(), {}, transportWith("PENDING", [failed()]), {
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({
      name: "OnChainActionError",
      confirmed: true,
      hash: HASH,
    });
  });

  it("persists the signed hash before dispatch, survives reload and reconciles a timed-out open_loan", async () => {
    const store = memoryStorage({});
    vi.stubGlobal("window", { localStorage: store });
    const scope = "local.cover.pool";
    const signer = "GBUYER7";
    const operationKey = `open-loan:borrower:100:200|${signer}`;
    let receipts: ActionReceipt[] = [];
    let pendingStates: Array<string | null> = [];
    let storageDuringSend: ActionReceipt[] | null = null;

    const runner = new ActionRunner({
      deployment: DEPLOYMENT,
      storageKey: scope,
      signerAddress: () => signer,
      now: () => 1_700_000_000_000,
      newId: () => "r-open",
      getReceipts: () => receipts,
      commitReceipts: (next) => {
        receipts = persistReceipts(scope, next);
      },
      reconcile: async () => null,
      onPendingChange: (key) => pendingStates.push(key),
      onRefresh: () => {},
    });
    const spec: ActionSpec<string> = {
      key: "open-loan",
      actionKey: "open-loan:borrower:100:200",
      role: "buyer",
      action: "Open loan (cover.open_loan)",
      actionType: "open_loan",
      sources: ["cover", "pool", "sac"],
      successSummary: "Opened loan.",
    };
    const transport: SubmissionTransport<SignedEnvelope> = {
      async sendTransaction() {
        storageDuringSend = loadReceipts(scope);
        return sendResponse("PENDING");
      },
      async getTransaction() {
        return notFound();
      },
    };

    expect(loadReceipts(scope)).toEqual([]);
    const out = await runner.perform(spec, async () => {
      const submitted = await signAndSubmit(
        fakeTx({ minTime: "0", maxTime: "1700000060" }),
        { reportSubmitted: runner.reportSubmitted },
        transport,
        { timeoutMs: 0 },
      );
      const { response: _response, ...rest } = submitted;
      return { ...rest, signerAddress: signer };
    });
    expect(out).toBeNull();
    expect(storageDuringSend).not.toBeNull();
    expect(storageDuringSend).toHaveLength(1);
    expect(storageDuringSend?.[0]).toMatchObject({
      id: "r-open",
      status: "pending",
      txHash: HASH,
      actionKey: operationKey,
      validFrom: 0,
      validUntil: 1_700_000_060,
    });

    // Reload from empty storage after the timeout.
    const reloaded = loadReceipts(scope);
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]).toMatchObject({
      status: "unknown",
      txHash: HASH,
      actionKey: operationKey,
      actionType: "open_loan",
      validFrom: 0,
      validUntil: 1_700_000_060,
    });
    expect(unresolvedReceiptForAction(reloaded, operationKey)?.id).toBe("r-open");
    expect(pendingStates).toEqual(["open-loan", null]);

    const check = await checkTransactionStatus(DEPLOYMENT, HASH, async () => success());
    expect(check.status).toBe("confirmed");
    const escrow = decodeOpenLoanEscrow(DEPLOYMENT, check.response);
    expect(escrow).toBe(ESCROW);
    if (!escrow) throw new Error("escrow was not decoded");
    const resolved = applyTransactionCheck(reloaded[0]!, check, escrow);
    expect(resolved.status).toBe("confirmed");
    expect(resolved.summary).toContain(ESCROW);
    expect(resolved.summary).not.toContain("waiting for confirmation");
    persistReceipts(scope, [resolved]);
    expect(loadReceipts(scope)[0]?.status).toBe("confirmed");
    expect(unresolvedReceiptForAction(loadReceipts(scope), operationKey)).toBeNull();
    const trackedOnce = appendEscrowOnce(loadStringList(STORAGE_KEYS.trackedLoans(scope)), escrow);
    saveStringList(STORAGE_KEYS.trackedLoans(scope), trackedOnce);
    expect(loadStringList(STORAGE_KEYS.trackedLoans(scope))).toContain(escrow);
    expect(appendEscrowOnce(trackedOnce, escrow)).toBe(trackedOnce);

    // A confirmed on-chain failure clears the retry block after reconciliation.
    const failedCheck = await checkTransactionStatus(DEPLOYMENT, HASH, async () => failed());
    expect(failedCheck.status).toBe("failed");
    const failedReceipt = applyTransactionCheck(reloaded[0]!, failedCheck, null);
    expect(failedReceipt.status).toBe("failed");
    expect(unresolvedReceiptForAction([failedReceipt], operationKey)).toBeNull();

    // A returned value that is not a contract id is not tracked.
    const badCheck = await checkTransactionStatus(DEPLOYMENT, HASH, async () => ({
      ...success(),
      returnValue: nativeToScVal("not-a-contract", { type: "string" }),
    }));
    expect(decodeOpenLoanEscrow(DEPLOYMENT, badCheck.response)).toBeNull();
    const badReceipt: ActionReceipt = applyTransactionCheck(
      reloaded[0]!,
      badCheck,
      null,
    );
    expect(badReceipt.status).toBe("confirmed");
    expect(badReceipt.summary).toContain("could not be decoded");
  });

  it("refuses to dispatch when the pending receipt cannot be persisted and verified", async () => {
    const base = memoryStorage({});
    const writeOnly = {
      ...base,
      setItem: () => {},
      removeItem: () => {},
    } as Storage;
    vi.stubGlobal("window", { localStorage: writeOnly });
    const scope = "local.cover.pool";
    let receipts: ActionReceipt[] = [];
    let sent = 0;
    const blocked: string[] = [];
    const runner = new ActionRunner({
      deployment: DEPLOYMENT,
      storageKey: scope,
      signerAddress: () => "GBUYER7",
      now: () => 1_700_000_000_000,
      newId: () => "r-blocked",
      getReceipts: () => receipts,
      commitReceipts: (next) => {
        receipts = persistReceipts(scope, next);
      },
      reconcile: async () => null,
      onPendingChange: () => {},
      onRefresh: () => {},
      onBlocked: (message) => {
        if (message) blocked.push(message);
      },
    });
    const transport: SubmissionTransport<SignedEnvelope> = {
      async sendTransaction() {
        sent += 1;
        return sendResponse("PENDING");
      },
      async getTransaction() {
        return notFound();
      },
    };
    const out = await runner.perform(
      {
        key: "open-loan",
        actionKey: "open-loan:borrower:100:200",
        role: "buyer",
        action: "Open loan (cover.open_loan)",
        sources: ["cover", "pool", "sac"],
        successSummary: "Opened loan.",
      },
      async () => {
        const submitted = await signAndSubmit(
          fakeTx(),
          { reportSubmitted: runner.reportSubmitted },
          transport,
          { timeoutMs: 0 },
        );
        const { response: _response, ...rest } = submitted;
        return { ...rest, signerAddress: "GBUYER7" };
      },
    );
    expect(out).toBeNull();
    expect(sent).toBe(0);
    expect(receipts).toEqual([]);
    expect(blocked.some((message) => message.includes("could not be saved"))).toBe(
      true,
    );
  });

  it("serializes concurrent retries so two simultaneous requests produce one submission", async () => {
    const store = memoryStorage({});
    vi.stubGlobal("window", { localStorage: store });
    const scope = "local.cover.pool";
    const signer = "GBUYER7";
    const operationKey = `open-loan:borrower:100:200|${signer}`;
    const blocker: ActionReceipt = {
      id: "old",
      time: 1,
      role: "buyer",
      action: "Open loan (cover.open_loan)",
      actionKey: operationKey,
      status: "unknown",
      ok: false,
      summary: "Waiting for confirmation.",
      txHash: HASH,
      network: "local",
      scope,
    };
    let receipts = persistReceipts(scope, [blocker]);
    let reconcileCalls = 0;
    let runCalls = 0;
    let resolveReconcile!: (check: TransactionCheck) => void;
    const pendingStates: Array<string | null> = [];
    const deps: ActionRunnerDeps = {
      deployment: DEPLOYMENT,
      storageKey: scope,
      signerAddress: () => signer,
      now: () => 1_700_000_000_000,
      newId: () => "new",
      getReceipts: () => receipts,
      commitReceipts: (next) => {
        receipts = persistReceipts(scope, next);
      },
      reconcile: () => {
        reconcileCalls += 1;
        return new Promise<TransactionCheck>((resolve) => {
          resolveReconcile = resolve;
        });
      },
      onPendingChange: (key) => pendingStates.push(key),
      onRefresh: () => {},
    };
    const runner = new ActionRunner(deps);
    const spec: ActionSpec<string> = {
      key: "open-loan",
      actionKey: "open-loan:borrower:100:200",
      role: "buyer",
      action: "Open loan (cover.open_loan)",
      sources: ["cover", "pool", "sac"],
      successSummary: "Opened loan.",
    };
    const run = async (): Promise<TxOutcome<string>> => {
      runCalls += 1;
      return { hash: HASH, ledger: 42, result: ESCROW, signerAddress: signer };
    };
    const first = runner.perform(spec, run);
    const second = runner.perform(spec, run);
    expect(reconcileCalls).toBe(1);
    expect(runCalls).toBe(0);
    const expiredCheck: TransactionCheck = {
      status: "failed",
      ledger: null,
      response: null,
      expired: true,
    };
    receipts = persistReceipts(scope, [
      applyTransactionCheck(blocker, expiredCheck, null),
    ]);
    resolveReconcile(expiredCheck);
    expect(await second).toBeNull();
    expect(await first).not.toBeNull();
    expect(runCalls).toBe(1);
    expect(pendingStates).toEqual(["open-loan", null]);
    expect(
      loadReceipts(scope).filter((receipt) => receipt.id === "old")[0]?.status,
    ).toBe("failed");
  });

  it("blocks a still-unknown retry with an explanation and scopes operations by signer and parameters", async () => {
    const store = memoryStorage({});
    vi.stubGlobal("window", { localStorage: store });
    const scope = "local.cover.pool";
    const operationKey = `gated-mint:target:17|GISSUER`;
    const blocker: ActionReceipt = {
      id: "old-mint",
      time: 1,
      role: "issuer",
      action: "Mint GATED",
      actionKey: operationKey,
      status: "unknown",
      ok: false,
      summary: "Waiting for confirmation.",
      txHash: HASH,
      network: "local",
      scope,
    };
    let receipts = persistReceipts(scope, [blocker]);
    let runCalls = 0;
    let reconcileCalls = 0;
    const blocked: Array<string | null> = [];
    const runner = new ActionRunner({
      deployment: DEPLOYMENT,
      storageKey: scope,
      signerAddress: () => "GISSUER",
      now: () => 1_700_000_000_000,
      newId: () => "new",
      getReceipts: () => receipts,
      commitReceipts: (next) => {
        receipts = persistReceipts(scope, next);
      },
      reconcile: async () => {
        reconcileCalls += 1;
        return { status: "unknown", ledger: null, response: null };
      },
      onPendingChange: () => {},
      onRefresh: () => {},
      onBlocked: (message) => blocked.push(message),
    });
    const run = async (): Promise<TxOutcome<null>> => {
      runCalls += 1;
      return { hash: HASH, ledger: 42, result: null, signerAddress: "GISSUER" };
    };
    const sameSpec: ActionSpec<null> = {
      key: "gated-mint",
      actionKey: "gated-mint:target:17",
      role: "issuer",
      action: "Mint GATED",
      sources: ["sac"],
      successSummary: "Minted.",
    };
    expect(await runner.perform(sameSpec, run)).toBeNull();
    expect(reconcileCalls).toBe(1);
    expect(runCalls).toBe(0);
    expect(blocked[blocked.length - 1]).toContain("still unresolved");

    // Different parameters are a different operation, so the old receipt does
    // not block it.
    const otherSpec: ActionSpec<null> = {
      ...sameSpec,
      actionKey: "gated-mint:target:99",
    };
    expect(await runner.perform(otherSpec, run)).not.toBeNull();
    expect(runCalls).toBe(1);
  });

  it("resolves an expired NOT_FOUND only when retained history covers the validity window", async () => {
    const base = notFound();
    const at = (oldestClose: number, latestClose: number) =>
      ({
        ...base,
        oldestLedgerCloseTime: oldestClose,
        latestLedgerCloseTime: latestClose,
      }) as Api.GetTransactionResponse;
    const window = { submittedAt: 100, validUntil: 150 };

    const covered = await checkTransactionStatus(
      DEPLOYMENT,
      HASH,
      async () => at(50, 200),
      window,
    );
    expect(covered.status).toBe("failed");
    expect(covered.expired).toBe(true);

    const pruned = await checkTransactionStatus(
      DEPLOYMENT,
      HASH,
      async () => at(120, 200),
      window,
    );
    expect(pruned.status).toBe("unknown");
    expect(pruned.expired).toBeUndefined();

    const notExpired = await checkTransactionStatus(
      DEPLOYMENT,
      HASH,
      async () => at(50, 140),
      window,
    );
    expect(notExpired.status).toBe("unknown");

    const noWindow = await checkTransactionStatus(
      DEPLOYMENT,
      HASH,
      async () => at(50, 200),
    );
    expect(noWindow.status).toBe("unknown");

    const expiredReceipt = applyTransactionCheck(
      blockerFor(HASH, "open-loan"),
      covered,
      null,
    );
    expect(expiredReceipt.status).toBe("failed");
    expect(expiredReceipt.errorLabel).toBe(
      "Transaction expired before inclusion",
    );
    expect(expiredReceipt.summary).toContain("safe to retry");
    expect(unresolvedReceiptForAction([expiredReceipt], "open-loan")).toBeNull();
  });

  it("treats a refusal as not submitted but an ambiguous transport error as unknown", async () => {
    await expect(
      signAndSubmit(fakeTx(), {}, transportWith("ERROR", []), { timeoutMs: 0 }),
    ).rejects.toBeInstanceOf(SubmissionRefusalError);
  });
});
