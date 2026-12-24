import { Keypair, SorobanDataBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import type {
  CompleteRedeemAction,
  KeeperAction,
  SettleAction,
  StartAuctionAction,
  SyncOrphansAction,
} from "../src/domain";
import {
  executeAction,
  FEE_HEADROOM_STROOPS,
  simulateThenSend,
  type ExecutorContext,
  type SimulatedCall,
} from "../src/executor";

const poolCalls = vi.hoisted(() => ({
  newAuction: [] as Array<Record<string, unknown>>,
}));

vi.mock("../src/contracts/pool.js", () => ({
  Client: class {
    async new_auction(args: Record<string, unknown>) {
      poolCalls.newAuction.push(args);
      return {
        simulation: {
          transactionData: new SorobanDataBuilder().setResourceFee(100n),
        },
        signAndSend: async () => ({
          sendTransactionResponse: { hash: "c".repeat(64) },
          getTransactionResponse: { status: "SUCCESS", ledger: 50 },
        }),
      };
    }
  },
}));
import type { Logger } from "../src/logger";

function simulationData(resourceFee = 100n) {
  return new SorobanDataBuilder().setResourceFee(resourceFee);
}

const ACTION: SyncOrphansAction = {
  kind: "sync_orphans",
  escrow: "CESCROW",
  orphans: 5n,
  reason: "5 orphaned NOTE",
};

const REDEEM_ACTION: CompleteRedeemAction = {
  kind: "complete_redeem",
  holder: "GHOLDER",
  amount: 100n,
  minPayout: 90n,
  readyLedger: 500,
  reason: "ready ledger passed",
};

function loggerInto(lines: string[]): Logger {
  return {
    info: (message) => lines.push(`INFO ${message}`),
    warn: (message) => lines.push(`WARN ${message}`),
    error: (message) => lines.push(`ERROR ${message}`),
  };
}

function call(overrides: Partial<SimulatedCall> = {}): SimulatedCall & {
  sends: number;
} {
  const record: SimulatedCall & { sends: number } = {
    sends: 0,
    simulation: { transactionData: simulationData() },
    signAndSend: async () => {
      record.sends += 1;
      return {
        sendTransactionResponse: { hash: "a".repeat(64) },
        getTransactionResponse: { status: "SUCCESS", ledger: 42 },
      };
    },
    ...overrides,
  };
  return record;
}

describe("simulate before send", () => {
  it("sends only after a successful simulation and reports the tx hash", async () => {
    const lines: string[] = [];
    const tx = call();
    const outcome = await simulateThenSend(ACTION, loggerInto(lines), async () => tx);
    expect(outcome).toEqual({
      status: "sent",
      action: ACTION,
      hash: "a".repeat(64),
      ledger: 42,
      simulationOk: true,
    });
    expect(tx.sends).toBe(1);
    expect(lines.join("\n")).toContain("simulation=ok sending=true");
    expect(lines.join("\n")).toContain(`tx=${"a".repeat(64)}`);
  });

  it("adds resource fee headroom before signing every transaction", async () => {
    const lines: string[] = [];
    const data = simulationData(100n);
    const tx = call({ simulation: { transactionData: data } });
    const outcome = await simulateThenSend(ACTION, loggerInto(lines), async () => tx);
    expect(outcome.status).toBe("sent");
    expect(tx.sends).toBe(1);
    expect(FEE_HEADROOM_STROOPS).toBe(1_000_000n);
    expect(data.build().resourceFee().toString()).toBe((100n + FEE_HEADROOM_STROOPS).toString());
  });

  it("never sends when simulation reports a contract or host error", async () => {
    const lines: string[] = [];
    const tx = call({
      simulation: { error: "HostError: Error(Contract, #3)" },
    });
    const outcome = await simulateThenSend(ACTION, loggerInto(lines), async () => tx);
    expect(outcome.status).toBe("simulation_rejected");
    expect(tx.sends).toBe(0);
    expect(lines.join("\n")).toContain("simulation=rejected");
    expect(lines.join("\n")).toContain("HostError");
  });

  it("never sends when building or simulating throws a simulation error", async () => {
    const lines: string[] = [];
    const outcome = await simulateThenSend(ACTION, loggerInto(lines), async () => {
      throw new Error("Transaction simulation failed: HostError");
    });
    expect(outcome).toEqual({
      status: "simulation_rejected",
      action: ACTION,
      error: "Transaction simulation failed: HostError",
    });
    expect(lines.join("\n")).toContain("simulation=rejected");
    expect(lines.join("\n")).not.toContain("sending=true");
  });

  it("propagates transport errors during build instead of treating them as simulation rejections", async () => {
    const lines: string[] = [];
    await expect(
      simulateThenSend(ACTION, loggerInto(lines), async () => {
        throw new Error("connect ETIMEDOUT 127.0.0.1:8010");
      }),
    ).rejects.toThrow("connect ETIMEDOUT 127.0.0.1:8010");
    expect(lines.join("\n")).not.toContain("simulation=rejected");
    expect(lines.join("\n")).not.toContain("sending=true");
  });

  it("logs SyncBlocked contract errors as an expected sync skip", async () => {
    const lines: string[] = [];
    const tx = call({
      simulation: { error: "HostError: Error(Contract, #9)" },
    });
    const outcome = await simulateThenSend(ACTION, loggerInto(lines), async () => tx);
    expect(outcome.status).toBe("simulation_rejected");
    expect(tx.sends).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("action=sync_orphans escrow=CESCROW");
    expect(text).toContain("skipped=SyncBlocked");
  });

  it("logs a thrown SyncBlocked simulation error as an expected sync skip", async () => {
    const lines: string[] = [];
    const outcome = await simulateThenSend(ACTION, loggerInto(lines), async () => {
      throw new Error(
        "Transaction simulation failed: HostError: Error(Contract, #9) SyncBlocked",
      );
    });
    expect(outcome.status).toBe("simulation_rejected");
    expect(lines.join("\n")).toContain("skipped=SyncBlocked");
  });

  it("never sends without simulation data, transaction data, or a complete restore", async () => {
    const cases: Array<[string, SimulatedCall["simulation"]]> = [
      ["missing", undefined],
      ["no transaction data", { error: undefined }],
      ["restore", { transactionData: {}, restorePreamble: { transactionData: "x" } }],
    ];
    for (const [label, simulation] of cases) {
      const lines: string[] = [];
      const tx = call({ simulation });
      const outcome = await simulateThenSend(ACTION, loggerInto(lines), async () => tx);
      expect(outcome.status, label).toBe("simulation_rejected");
      expect(tx.sends, label).toBe(0);
      expect(lines.join("\n"), label).not.toContain("sending=true");
    }
  });

  it("reports a transaction that finished unsuccessfully as send_failed", async () => {
    const lines: string[] = [];
    const action: KeeperAction = {
      kind: "settle",
      escrow: "CESCROW",
      maxTopup: 0n,
      auctionBlock: null,
      reason: "matured",
    };
    const tx = call({
      signAndSend: async () => ({
        sendTransactionResponse: { hash: "b".repeat(64) },
        getTransactionResponse: { status: "FAILED", ledger: 9 },
      }),
    });
    const outcome = await simulateThenSend(action, loggerInto(lines), async () => tx);
    expect(outcome).toMatchObject({
      status: "send_failed",
      hash: "b".repeat(64),
    });
    expect(lines.join("\n")).toContain("status=FAILED");
  });

  it("reports a throw from signAndSend as send_failed without hiding the error", async () => {
    const lines: string[] = [];
    const tx = call({
      signAndSend: async () => {
        throw new Error("send failed");
      },
    });
    const outcome = await simulateThenSend(ACTION, loggerInto(lines), async () => tx);
    expect(outcome).toMatchObject({ status: "send_failed", error: "send failed" });
    expect(lines.join("\n")).toContain("send failed");
  });

  it("logs and skips complete_redeem when simulation rejects with PayoutBelowMin", async () => {
    const lines: string[] = [];
    const tx = call({
      simulation: { error: "HostError: Error(Contract, #13)" },
    });
    const outcome = await simulateThenSend(REDEEM_ACTION, loggerInto(lines), async () => tx);
    expect(outcome.status).toBe("simulation_rejected");
    expect(tx.sends).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("action=complete_redeem holder=GHOLDER");
    expect(text).toContain("simulation=rejected");
    expect(text).toContain("skipped=PayoutBelowMin");
    expect(text).toContain("minPayout=90");
    expect(text).toContain("holder chose this payout floor");
    expect(text).not.toContain("sending=true");
  });

  it("recognises PayoutBelowMin when the client throws during simulation", async () => {
    const lines: string[] = [];
    const outcome = await simulateThenSend(REDEEM_ACTION, loggerInto(lines), async () => {
      throw new Error(
        "Transaction simulation failed: HostError: Error(Contract, #13) PayoutBelowMin",
      );
    });
    expect(outcome.status).toBe("simulation_rejected");
    expect(lines.join("\n")).toContain("skipped=PayoutBelowMin");
  });

  it("does not label other complete_redeem simulation failures as a payout floor skip", async () => {
    const lines: string[] = [];
    const tx = call({
      simulation: { error: "HostError: Error(Contract, #11)" },
    });
    const outcome = await simulateThenSend(REDEEM_ACTION, loggerInto(lines), async () => tx);
    expect(outcome.status).toBe("simulation_rejected");
    expect(tx.sends).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("holder=GHOLDER");
    expect(text).not.toContain("PayoutBelowMin");
  });

  it("logs a TopupTooLow settle skip without sending and names the error", async () => {
    const lines: string[] = [];
    const settle: SettleAction = {
      kind: "settle",
      escrow: "CESCROW",
      maxTopup: 0n,
      auctionBlock: 500,
      reason: "live liquidation auction",
    };
    const tx = call({
      simulation: { error: "HostError: Error(Contract, #5)" },
    });
    const outcome = await simulateThenSend(settle, loggerInto(lines), async () => tx);
    expect(outcome.status).toBe("simulation_rejected");
    expect(tx.sends).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("skipped=TopupTooLow");
    expect(text).toContain("errorName=TopupTooLow");
  });

  it("logs the stale ledger and skips settle when simulation fails with AuctionDecaying", async () => {
    const lines: string[] = [];
    const settle: SettleAction = {
      kind: "settle",
      escrow: "CESCROW",
      maxTopup: 0n,
      auctionBlock: 141,
      reason: "live liquidation auction",
    };
    const tx = call({
      simulation: { error: "HostError: Error(Contract, #8)" },
    });
    const outcome = await simulateThenSend(settle, loggerInto(lines), async () => tx);
    expect(outcome.status).toBe("simulation_rejected");
    expect(tx.sends).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("action=settle escrow=CESCROW");
    expect(text).toContain("simulation=rejected");
    expect(text).toContain("skipped=AuctionDecaying");
    expect(text).toContain("auctionBlock=141");
    expect(text).toContain("staleAtLedger=641");
    expect(text).toContain("auction stale at ledger 641");
    expect(text).not.toContain("sending=true");
  });

  it("recognises AuctionDecaying when the settle client throws during simulation", async () => {
    const lines: string[] = [];
    const settle: SettleAction = {
      kind: "settle",
      escrow: "CESCROW",
      maxTopup: 0n,
      auctionBlock: 900,
      reason: "live liquidation auction",
    };
    const outcome = await simulateThenSend(settle, loggerInto(lines), async () => {
      throw new Error(
        "Transaction simulation failed: HostError: Error(Contract, #8) AuctionDecaying",
      );
    });
    expect(outcome.status).toBe("simulation_rejected");
    const text = lines.join("\n");
    expect(text).toContain("skipped=AuctionDecaying");
    expect(text).toContain("auctionBlock=900");
    expect(text).toContain("staleAtLedger=1400");
  });

  it("logs the readable PositionNotEmpty name for a settle simulation rejection", async () => {
    const lines: string[] = [];
    const settle: SettleAction = {
      kind: "settle",
      escrow: "CESCROW",
      maxTopup: 0n,
      auctionBlock: null,
      reason: "matured",
    };
    const tx = call({
      simulation: { error: "HostError: Error(Contract, #20)" },
    });
    const outcome = await simulateThenSend(settle, loggerInto(lines), async () => tx);
    expect(outcome.status).toBe("simulation_rejected");
    expect(tx.sends).toBe(0);
    expect(lines.join("\n")).toContain("errorName=PositionNotEmpty");
  });

  it("logs the readable LoanMatured name for a settle simulation rejection", async () => {
    const lines: string[] = [];
    const settle: SettleAction = {
      kind: "settle",
      escrow: "CESCROW",
      maxTopup: 0n,
      auctionBlock: null,
      reason: "matured",
    };
    const tx = call({
      simulation: { error: "HostError: Error(Contract, #21)" },
    });
    const outcome = await simulateThenSend(settle, loggerInto(lines), async () => tx);
    expect(outcome.status).toBe("simulation_rejected");
    expect(tx.sends).toBe(0);
    expect(lines.join("\n")).toContain("errorName=LoanMatured");
  });

  it("does not label other settle failures or cover errors as AuctionDecaying", async () => {
    const lines: string[] = [];
    const settle: SettleAction = {
      kind: "settle",
      escrow: "CESCROW",
      maxTopup: 0n,
      auctionBlock: 141,
      reason: "live liquidation auction",
    };
    const settleTx = call({
      simulation: { error: "HostError: Error(Contract, #3)" },
    });
    await simulateThenSend(settle, loggerInto(lines), async () => settleTx);
    expect(settleTx.sends).toBe(0);
    const redeemTx = call({
      simulation: { error: "HostError: Error(Contract, #8)" },
    });
    await simulateThenSend(REDEEM_ACTION, loggerInto(lines), async () => redeemTx);
    const text = lines.join("\n");
    expect(text).not.toContain("skipped=AuctionDecaying");
    expect(text).not.toContain("staleAtLedger");
  });

  it("uses holder= and reports the tx hash when complete_redeem is sent", async () => {
    const lines: string[] = [];
    const tx = call();
    const outcome = await simulateThenSend(REDEEM_ACTION, loggerInto(lines), async () => tx);
    expect(outcome.status).toBe("sent");
    expect(tx.sends).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("action=complete_redeem holder=GHOLDER simulation=ok sending=true");
    expect(text).toContain(`result action=complete_redeem holder=GHOLDER tx=${"a".repeat(64)}`);
  });
});

describe("start auction handler", () => {
  it("simulates then starts a 100% user-liquidation auction with the loan assets", async () => {
    poolCalls.newAuction.length = 0;
    const keypair = Keypair.random();
    const action: StartAuctionAction = {
      kind: "start_auction",
      escrow: "CESCROW",
      pool: "CPOOL",
      cash: "CUSDC",
      note: "CNOTE",
      percent: 100,
      reason: "start a new 100% auction",
    };
    const context: ExecutorContext = {
      rpcUrl: "http://127.0.0.1:8095/soroban/rpc",
      networkPassphrase: "Standalone Network ; February 2017",
      cover: "CCOVER",
      keeper: { keypair, address: keypair.publicKey() },
      timeoutInSeconds: 60,
      unconfirmed: new Map(),
      notAccepted: { before: new Set(), now: new Set() },
    };
    const lines: string[] = [];
    const outcome = await executeAction(action, context, loggerInto(lines));
    expect(outcome).toMatchObject({ status: "sent", hash: "c".repeat(64), ledger: 50 });
    expect(poolCalls.newAuction).toEqual([
      {
        auction_type: 0,
        user: "CESCROW",
        bid: ["CUSDC"],
        lot: ["CNOTE"],
        percent: 100,
      },
    ]);
    expect(lines.join("\n")).toContain("sending=true");
  });
});
