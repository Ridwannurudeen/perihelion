import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { limitRequestTime } from "../src/network";
import { runCycle } from "../src/runner";
import { StandInRpc, contractId, type StandInLoan } from "./stand-in-rpc";

const REQUEST_TIMEOUT_MS = 400;
const plainFetch = globalThis.fetch;

let rpc: StandInRpc;
let lines: string[];

beforeAll(() => limitRequestTime(REQUEST_TIMEOUT_MS));
afterAll(() => {
  globalThis.fetch = plainFetch;
});
beforeEach(async () => {
  rpc = new StandInRpc();
  lines = [];
  await rpc.start();
});
afterEach(async () => {
  await rpc.stop();
});

const loan = (n: number, status: StandInLoan["status"], maturity = 0): StandInLoan => ({
  escrow: contractId(n),
  status,
  maturity,
});
const due = (n: number): StandInLoan => loan(n, "Open", rpc.now() - 5);
const isListRead = (request: { listIndex: number | null; fn: string | null }): boolean =>
  request.listIndex !== null || request.fn === "loan_at";
const sentHashes = (): string[] =>
  rpc.transactions.filter(({ method }) => method === "send").map(({ hash }) => hash);

describe("an RPC that stops answering", () => {
  it.each(["stall", "stall-body"] as const)(
    "closes a known due loan when the list read ends in %s",
    async (fault) => {
      rpc.loans = [loan(1, "Funded")];
      const runtime = rpc.runtime(lines);
      await runCycle(runtime);

      rpc.loans[0] = due(1);
      rpc.fault = (request) => (isListRead(request) ? fault : null);
      const started = Date.now();
      const report = await runCycle(runtime);
      expect(rpc.settled.map(({ escrow }) => escrow)).toEqual([contractId(1)]);
      expect(rpc.settled[0].at - started).toBeLessThan(REQUEST_TIMEOUT_MS * 2 + 2_000);
      expect(report.errors).toEqual([
        "loan list read failed at index 1: getLedgerEntries was not answered within 0.4 seconds",
      ]);
    },
    10_000,
  );

  it("closes a loan it knows to be due before it reads the list or any other loan", async () => {
    rpc.loans = Array.from({ length: 500 }, (_, n) => loan(n + 1, "Funded"));
    rpc.loans[400] = loan(401, "Open", rpc.now() + 30);
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    expect(rpc.settled).toEqual([]);

    rpc.loans[400].maturity = rpc.now() - 1;
    runtime.openLoans!.loans[0].maturity = BigInt(rpc.now() - 1);
    rpc.requests = [];
    const report = await runCycle(runtime);
    const sent = rpc.requests.findIndex(({ method }) => method === "sendTransaction");
    expect(sent).toBeGreaterThan(-1);
    expect(sent).toBeLessThan(rpc.requests.findIndex(isListRead));
    expect(sent).toBeLessThan(20);
    expect(report.state.loans).toHaveLength(500);
    expect(report.errors).toEqual([]);
  });

  it("still knows a loan to be due after a cycle that could not read it", async () => {
    rpc.loans = [loan(1, "Open", rpc.now() + 30)];
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    rpc.fault = ({ fn }) => (fn === "get_positions" ? "error" : null);
    await runCycle(runtime);
    rpc.fault = () => null;
    rpc.clockOffset = 60;
    runtime.openLoans!.readAt -= 60_000;
    rpc.requests = [];
    await runCycle(runtime);
    const sent = rpc.requests.findIndex(({ method }) => method === "sendTransaction");
    expect(sent).toBeGreaterThan(-1);
    expect(sent).toBeLessThan(rpc.requests.findIndex(isListRead));
  });

  it("repeats a read that was not answered", async () => {
    rpc.loans = [due(1)];
    let stalls = 1;
    rpc.fault = ({ method }) => (method === "getLatestLedger" && stalls-- > 0 ? "stall" : null);
    const report = await runCycle(rpc.runtime(lines));
    expect(report.errors).toEqual([]);
    expect(rpc.count("getLatestLedger")).toBe(2);
    expect(rpc.settled).toHaveLength(1);
  }, 10_000);

  it("finds a transaction whose send was not answered and does not send another", async () => {
    rpc.loans = [due(1)];
    rpc.sendFault = () => "applied-but-unanswered";
    const report = await runCycle(rpc.runtime(lines));
    expect(sentHashes()).toHaveLength(1);
    expect(report.txHashes).toEqual(sentHashes());
    expect(report.errors).toEqual([]);
    expect(lines.join("\n")).toMatch(
      new RegExp(`result action=settle escrow=${contractId(1)} tx=${sentHashes()[0]} ledger=\\d+ status=SUCCESS`),
    );
  }, 10_000);

  it("sends the same transaction again only after looking up its hash", async () => {
    rpc.loans = [due(1)];
    let losses = 1;
    rpc.sendFault = () => (losses-- > 0 ? "lost" : null);
    const report = await runCycle(rpc.runtime(lines));
    expect(report.txHashes).toHaveLength(1);
    const [hash] = report.txHashes;
    expect(rpc.transactions.slice(0, 3)).toEqual([
      { method: "send", hash },
      { method: "get", hash },
      { method: "send", hash },
    ]);
    expect(new Set(sentHashes()).size).toBe(1);
    expect(rpc.settled).toHaveLength(1);
  }, 20_000);

  it("looks an unconfirmed send up in the next cycle before anything else is sent for that loan", async () => {
    // Chain time stays inside the transaction's lifetime until it is moved on below.
    rpc.clockOffset = -30;
    rpc.loans = [due(1)];
    rpc.sendFault = () => "lost";
    rpc.fault = ({ method }) => (method === "getTransaction" ? "error" : null);
    const runtime = { ...rpc.runtime(lines), timeoutInSeconds: 6 };
    const first = await runCycle(runtime);
    expect(first.outcomes.map(({ status }) => status)).toEqual(["send_failed"]);
    const [hash] = sentHashes();
    expect(sentHashes()).toEqual([hash]);

    // Still inside the transaction's lifetime and still unanswerable: nothing new is sent.
    await runCycle(runtime);
    expect(sentHashes()).toEqual([hash]);

    // Past its lifetime and not on chain, it can never apply, so a new one is safe.
    rpc.clockOffset = 60;
    rpc.sendFault = () => null;
    rpc.fault = () => null;
    rpc.transactions = [];
    const third = await runCycle(runtime);
    expect(rpc.transactions[0]).toEqual({ method: "get", hash });
    expect(third.txHashes).toHaveLength(1);
    expect(third.txHashes[0]).not.toBe(hash);
    expect(rpc.settled).toHaveLength(1);
  }, 30_000);

  it("records an unconfirmed send that closed the loan after all", async () => {
    rpc.loans = [due(1)];
    rpc.sendFault = () => "applied-but-unanswered";
    rpc.fault = ({ method }) => (method === "getTransaction" ? "error" : null);
    const runtime = { ...rpc.runtime(lines), timeoutInSeconds: 2 };
    expect((await runCycle(runtime)).txHashes).toEqual([]);
    rpc.fault = () => null;
    const second = await runCycle(runtime);
    expect(second.txHashes).toEqual(sentHashes());
    expect(second.txHashes).toHaveLength(1);
    expect((await runCycle(runtime)).txHashes).toEqual([]);
  }, 20_000);

  it("sends a new transaction once the lost one is past its time limit, even if no lookup is answered", async () => {
    rpc.clockOffset = -30;
    rpc.loans = [due(1)];
    let losses = 1;
    rpc.sendFault = () => (losses-- > 0 ? "lost" : null);
    rpc.fault = ({ method }) => (method === "getTransaction" ? "error" : null);
    const runtime = { ...rpc.runtime(lines), timeoutInSeconds: 2 };
    await runCycle(runtime);
    await runCycle(runtime);
    expect(sentHashes()).toHaveLength(1);

    rpc.clockOffset = 60;
    await runCycle(runtime);
    expect(new Set(sentHashes()).size).toBe(2);
    expect(rpc.settled).toHaveLength(1);
  }, 20_000);

  it("logs an error for a send that passed its time limit without reaching the chain", async () => {
    rpc.loans = [due(1)];
    rpc.sendFault = () => "lost";
    rpc.fault = ({ method }) => {
      if (method === "sendTransaction") rpc.clockOffset = 120;
      return null;
    };
    const runtime = rpc.runtime(lines);
    const errors: string[] = [];
    runtime.logger.error = (message) => void errors.push(message);
    const report = await runCycle(runtime);
    expect(report.outcomes.map(({ status }) => status)).toEqual(["send_failed"]);
    expect(errors).toEqual([
      expect.stringContaining(`result action=settle escrow=${contractId(1)} tx=${sentHashes()[0]} status=expired`),
    ]);
  }, 10_000);
});

describe("a send refused because an earlier one from this key is on its way", () => {
  const levels = (runtime: ReturnType<StandInRpc["runtime"]>): void => {
    for (const level of ["info", "warn", "error"] as const) {
      runtime.logger[level] = (message) => void lines.push(`${level.toUpperCase()} ${message}`);
    }
  };
  const errorLines = (): string[] => lines.filter((line) => line.startsWith("ERROR "));

  it.each(["try-again-later", "bad-sequence"] as const)(
    "is no error in the log when the loan is closed by the next cycle (%s)",
    async (refusal) => {
      rpc.loans = [due(1)];
      rpc.sendFault = () => refusal;
      const runtime = rpc.runtime(lines);
      levels(runtime);
      const first = await runCycle(runtime);
      expect(first.outcomes.map(({ status }) => status)).toEqual(["not_accepted"]);
      // "once" has no next cycle, so its report still says that the loan was not closed.
      expect(first.errors).toHaveLength(1);
      expect(first.txHashes).toEqual([]);
      expect(errorLines()).toEqual([]);
      expect(lines).toContainEqual(
        expect.stringMatching(
          new RegExp(`^WARN result action=settle escrow=${contractId(1)} tx=${sentHashes()[0]} status=not_accepted`),
        ),
      );
      expect(lines.at(-1)).toMatch(/cycle done .* sent=0 rejected=0 failed=0 txs=none notAccepted=1$/);

      rpc.loans[0].status = "Settled";
      const second = await runCycle(runtime);
      expect(second.errors).toEqual([]);
      expect(errorLines()).toEqual([]);
      expect(sentHashes()).toHaveLength(1);
    },
  );

  it("is an error when the loan is still open and refused again a cycle later", async () => {
    rpc.loans = [due(1)];
    rpc.sendFault = () => "try-again-later";
    const runtime = rpc.runtime(lines);
    levels(runtime);
    await runCycle(runtime);
    expect(errorLines()).toEqual([]);
    for (let cycle = 2; cycle <= 3; cycle += 1) {
      const report = await runCycle(runtime);
      expect(report.outcomes.map(({ status }) => status)).toEqual(["send_failed"]);
      expect(errorLines()).toHaveLength(cycle - 1);
      expect(errorLines().at(-1)).toContain(`tx=${sentHashes().at(-1)} status=failed`);
    }

    rpc.sendFault = () => null;
    expect((await runCycle(runtime)).txHashes).toHaveLength(1);
    expect(rpc.settled).toHaveLength(1);
  });
});

describe("redemptions never hold up a due loan", () => {
  it("closes a loan that fell due while the loans were being read", async () => {
    rpc.loans = [loan(1, "Open", rpc.now() + 30)];
    rpc.fault = ({ fn }) => {
      if (fn === "get_positions") rpc.clockOffset = 60;
      return null;
    };
    await runCycle(rpc.runtime(lines));
    expect(rpc.settled).toHaveLength(1);
  });

  it("settles before it reads events and stops at the ledger the scan began with", async () => {
    rpc.loans = [due(1)];
    rpc.redemptions.set(Keypair.random().publicKey(), 100);
    // The chain closes ledgers faster than one event read takes.
    rpc.ledgersPerEventRead = 3;
    const report = await runCycle(rpc.runtime(lines));
    const order = rpc.requests.map(({ method }) => method);
    expect(order.indexOf("sendTransaction")).toBeGreaterThan(-1);
    expect(order.indexOf("sendTransaction")).toBeLessThan(order.indexOf("getHealth"));
    expect(rpc.count("getEvents")).toBe(1);
    expect(report.state.redemption).toEqual({ status: "ok", error: null });
    expect(rpc.completed).toHaveLength(1);
  });

  it("reads only new events in later cycles and still finds a new request", async () => {
    rpc.ledger = 50_000;
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    expect(rpc.count("getEvents")).toBe(5);

    rpc.ledger += 10;
    const holder = Keypair.random().publicKey();
    rpc.redemptions.set(holder, rpc.ledger);
    rpc.requests = [];
    await runCycle(runtime);
    expect(rpc.count("getEvents")).toBe(1);
    expect(rpc.completed).toEqual([holder]);

    rpc.requests = [];
    const report = await runCycle(runtime);
    expect(rpc.count("getEvents")).toBeLessThanOrEqual(1);
    expect(report.state.redemption.status).toBe("ok");
  });

  it("starts over when its place in the events is no longer kept by the RPC", async () => {
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    rpc.ledger = 400_000;
    rpc.oldestLedger = 390_000;
    const holder = Keypair.random().publicKey();
    rpc.redemptions.set(holder, 395_000);
    const report = await runCycle(runtime);
    expect(report.state.redemption.status).toBe("ok");
    expect(rpc.completed).toEqual([holder]);
  });

  it("pauses a long scan and continues it in the next cycle", async () => {
    rpc.ledger = 25_000;
    const holder = Keypair.random().publicKey();
    rpc.redemptions.set(holder, 24_000);
    const runtime = { ...rpc.runtime(lines), optionalWorkMs: 0 };
    const first = await runCycle(runtime);
    expect(rpc.count("getEvents")).toBe(1);
    expect(first.state.redemption.status).toBe("incomplete");
    expect(first.state.redemption.error).toContain("continues in the next cycle");
    expect(first.errors).toEqual([]);
    await runCycle(runtime);
    const third = await runCycle(runtime);
    expect(rpc.count("getEvents")).toBe(3);
    expect(third.state.redemption.status).toBe("ok");
    expect(rpc.completed).toEqual([holder]);
  });

  it("completes one redemption at a time, in turn, once its time is used up", async () => {
    const holders = [1, 2, 3].map(() => Keypair.random().publicKey());
    for (const holder of holders) rpc.redemptions.set(holder, 100);
    const runtime = { ...rpc.runtime(lines), optionalWorkMs: 0 };
    await runCycle(runtime);
    expect(rpc.completed).toHaveLength(1);
    expect(lines.join("\n")).toContain("skipped=deferred");
    await runCycle(runtime);
    await runCycle(runtime);
    expect(new Set(rpc.completed)).toEqual(new Set(holders));
  });
});

describe("a chain that starts again under the same cover id", () => {
  it("finds the new loans at the old positions", async () => {
    rpc.loans = [1, 2, 3, 4].map((n) => loan(n, "Funded"));
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    rpc.ledger = 100;
    rpc.loans = [11, 12, 13].map((n) => loan(n, "Funded"));
    const reset = await runCycle(runtime);
    expect(reset.errors.join("\n")).toContain("went back from 5000 to 100");
    const report = await runCycle(runtime);
    expect(report.errors).toEqual([]);
    expect(report.state.loans.map(({ escrow }) => escrow)).toEqual([11, 12, 13].map((n) => contractId(n)));
  });

  it("does not take a loan opened again at the same address for the settled one", async () => {
    rpc.loans = [loan(1, "Settled")];
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    rpc.ledger = 100;
    rpc.loans = [due(1)];
    await runCycle(runtime);
    await runCycle(runtime);
    expect(rpc.settled.map(({ escrow }) => escrow)).toEqual([contractId(1)]);
  });

  it("keeps its list when an RPC node is only a few ledgers behind", async () => {
    rpc.loans = [loan(1, "Funded")];
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    rpc.ledger -= 5;
    await runCycle(runtime);
    rpc.loans[0] = due(1);
    rpc.fault = (request) => (isListRead(request) ? "error" : null);
    await runCycle(runtime);
    expect(rpc.settled).toHaveLength(1);
  });

  it("still closes a loan it knew when a node far behind answered and the list cannot be read", async () => {
    rpc.loans = [loan(1, "Open", rpc.now() + 30), loan(2, "Open", rpc.now() + 90)];
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    rpc.fault = (request) => (isListRead(request) ? "error" : null);
    rpc.ledger -= 50;
    runtime.openLoans!.readAt -= 60_000;
    await runCycle(runtime);
    rpc.ledger += 60;
    rpc.clockOffset = 120;
    runtime.openLoans!.readAt -= 120_000;
    await runCycle(runtime);
    expect(rpc.settled.map(({ escrow }) => escrow)).toEqual([contractId(1), contractId(2)]);
  });

  it("drops an open loan that the new chain does not list", async () => {
    rpc.loans = [loan(1, "Open", rpc.now() + 30)];
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    rpc.ledger = 100;
    rpc.loans = [loan(11, "Open", rpc.now() + 30)];
    await runCycle(runtime);
    await runCycle(runtime);
    expect(runtime.openLoans!.loans.map(({ escrow }) => escrow)).toEqual([contractId(11)]);
  });
});

it("acts on a loan named in KEEPER_ONLY_ESCROWS when the list cannot be read up to it", async () => {
  rpc.loans = Array.from({ length: 201 }, (_, n) => loan(n + 1, "Funded"));
  rpc.loans[200] = due(201);
  rpc.fault = ({ listIndex }) => (listIndex === 200 ? "error" : null);
  const report = await runCycle(rpc.runtime(lines, { onlyEscrows: [contractId(201)] }));
  expect(report.state.loans.map(({ escrow }) => escrow)).toEqual([contractId(201)]);
  expect(rpc.settled).toHaveLength(1);
});

describe("log size", () => {
  it("writes each unchanged loan once, and again when it changes", async () => {
    rpc.loans = Array.from({ length: 300 }, (_, n) => loan(n + 1, n % 2 ? "Funded" : "Settled"));
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    expect(lines.filter((line) => line.startsWith("loan "))).toHaveLength(300);

    lines.length = 0;
    await runCycle(runtime);
    expect(lines.join("\n").length).toBeLessThan(1_000);
    expect(lines.join("\n")).toContain("loans=300");

    lines.length = 0;
    rpc.loans[1] = due(2);
    rpc.loans.push(loan(301, "Funded"));
    await runCycle(runtime);
    const text = lines.join("\n");
    expect(text).toContain(`loan ${contractId(2)} status=Open`);
    expect(text).toContain(`decision loan=${contractId(2)} action=settle`);
    expect(text).toContain(`new=${contractId(301)}`);
    expect(lines.filter((line) => line.startsWith("loan "))).toHaveLength(2);
  });

  it("does not write one line per loan when a whole read fails", async () => {
    rpc.loans = Array.from({ length: 300 }, (_, n) => loan(n + 1, "Funded"));
    rpc.redemptions.set(Keypair.random().publicKey(), 100);
    const runtime = rpc.runtime(lines);
    await runCycle(runtime);
    rpc.redemptions.set(Keypair.random().publicKey(), 100);
    lines.length = 0;
    rpc.fault = ({ method, listIndex }) =>
      method === "getLedgerEntries" && listIndex === null ? "error" : null;
    const report = await runCycle(runtime);
    expect(report.errors.length).toBeGreaterThanOrEqual(300);
    expect(lines.join("\n").length).toBeLessThan(3_000);
    expect(lines.join("\n")).toContain("295 more loans");
  });
});
