import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Account,
  Address,
  Keypair,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { Server } from "@stellar/stellar-sdk/rpc";
import { Client as EscrowClient } from "../contracts/covered-escrow";
import { Client as DeskClient } from "./bindings/sandbox-desk/src";
import { Client as SeatClient } from "./bindings/sandbox-seat/src";
import { Client as LoanEscrowClient } from "./bindings/loan-escrow/src";
import {
  checkDirectClose,
  closeLinkFor,
  contractErrorCode,
  cursorLedger,
  findCloseTxFor,
  loadEscrowFor,
  makeSandboxReader,
  repayCoveredAction,
  sandboxClientOptions,
} from "./contracts";
import type { SendTransport } from "./send";
import type { CoveredLoanView, SandboxReader } from "./state";
import { contractId, marketFixture, memoryStorage } from "./test-support";

describe("sandbox contract wiring", () => {
  it("decodes contract error codes from simulation messages", () => {
    expect(contractErrorCode("HostError: Error(Contract, #4)")).toBe(4);
    expect(contractErrorCode("Error(Contract, #11)")).toBe(11);
    expect(contractErrorCode("Error(Contract, #1)")).toBe(1);
    expect(contractErrorCode("simulation failed without a code")).toBeNull();
  });

  it("constructs typed clients with the method sets the page calls", () => {
    const market = marketFixture();
    const desk = new DeskClient(
      sandboxClientOptions(market, market.contracts.desk),
    );
    const deskMethods = desk.spec.funcs().map((fn) => String(fn.name().toString()));
    for (const method of [
      "start",
      "freeze",
      "unfreeze",
      "take_back",
      "try_direct",
      "loan_of",
    ]) {
      expect(deskMethods).toContain(method);
    }
    const seat = new SeatClient(
      sandboxClientOptions(market, contractId(31)),
    );
    expect(seat.spec.funcs().map((fn) => String(fn.name().toString()))).toContain(
      "collect",
    );
    const escrow = new EscrowClient(
      sandboxClientOptions(market, contractId(32)),
    );
    const escrowMethods = escrow.spec
      .funcs()
      .map((fn) => String(fn.name().toString()));
    expect(escrowMethods).toContain("loan");
    expect(escrowMethods).toContain("settle");
    const direct = new LoanEscrowClient(
      sandboxClientOptions(market, contractId(33)),
    );
    const directMethods = direct.spec
      .funcs()
      .map((fn) => String(fn.name().toString()));
    expect(directMethods).toContain("loan");
    expect(directMethods).toContain("settle");
    expect(seat.spec.funcArgsToScVals("collect", {})).toEqual([]);
    expect(
      desk.spec.funcArgsToScVals("freeze", { visitor: market.deployer }),
    ).toHaveLength(1);
    expect(
      desk.spec.funcArgsToScVals("start", {
        visitor: market.deployer,
        maturity: 1234n,
      }),
    ).toHaveLength(2);
    expect(
      escrow.spec.funcArgsToScVals("settle", {
        caller: market.deployer,
        max_topup: 0n,
      }),
    ).toHaveLength(2);
  });

  it("queries contract events by strkey contract id and decodes them without the SDK success flag", async () => {
    const market = marketFixture();
    const calls: Array<{ filters: Array<{ contractIds?: string[] }> }> = [];
    const visitorTopic = new Address(market.deployer).toScVal();
    const acted = {
      type: "contract",
      ledger: 10,
      txHash: "a".repeat(64),
      topic: [xdr.ScVal.scvSymbol("sandbox_issuer_acted"), visitorTopic],
      value: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("action"),
          val: xdr.ScVal.scvU32(1),
        }),
      ]),
    };
    const refused = {
      type: "contract",
      ledger: 11,
      txHash: "b".repeat(64),
      topic: [xdr.ScVal.scvSymbol("sandbox_direct_refused"), visitorTopic],
      value: xdr.ScVal.scvMap([]),
    };
    const started = {
      type: "contract",
      ledger: 9,
      txHash: "e".repeat(64),
      topic: [xdr.ScVal.scvSymbol("sandbox_started"), visitorTopic],
      value: xdr.ScVal.scvMap([]),
    };
    const server = {
      getEvents: async (request: { filters: Array<{ contractIds?: string[] }> }) => {
        calls.push(request);
        return { events: [started, acted, refused], cursor: "", latestLedger: 12 };
      },
    } as unknown as Parameters<typeof makeSandboxReader>[0]["server"];
    const reader = makeSandboxReader({ market, server });
    expect(await reader.issuerActions?.(market.deployer, 1000)).toEqual([1]);
    expect(await reader.directRefused?.(market.deployer, 1000)).toBe(true);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.filters[0]?.contractIds).toEqual([market.contracts.desk]);
    }
  });

  it("filters event reads by the visitor topic and paginates past 100 events", async () => {
    const market = marketFixture();
    const visitor = market.deployer;
    const topic = new Address(visitor).toScVal();
    const started = {
      type: "contract",
      ledger: 5000,
      txHash: "c".repeat(64),
      transactionIndex: 1,
      operationIndex: 0,
      topic: [xdr.ScVal.scvSymbol("sandbox_started"), topic],
      value: xdr.ScVal.scvMap([]),
    };
    const freeze = {
      type: "contract",
      ledger: 5001,
      txHash: "d".repeat(64),
      transactionIndex: 2,
      operationIndex: 0,
      topic: [xdr.ScVal.scvSymbol("sandbox_issuer_acted"), topic],
      value: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("action"), val: xdr.ScVal.scvU32(1) }),
      ]),
    };
    const filler = Array.from({ length: 100 }, (_, index) => ({
      type: "contract",
      ledger: 100 + index,
      txHash: String(index).padStart(64, "0"),
      transactionIndex: 0,
      operationIndex: 0,
      topic: [xdr.ScVal.scvSymbol("sandbox_issuer_acted"), new Address(contractId(200)).toScVal()],
      value: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("action"), val: xdr.ScVal.scvU32(1) }),
      ]),
    }));
    const requests: Array<{ filters: Array<{ contractIds?: string[]; topics?: string[][] }>; cursor?: string; startLedger?: number }> = [];
    const server = {
      getHealth: async () => ({
        status: "healthy",
        latestLedger: 6000,
        oldestLedger: 4000,
        ledgerRetentionWindow: 120960,
      }),
      getEvents: async (request: { filters: Array<{ contractIds?: string[]; topics?: string[][] }>; cursor?: string; startLedger?: number }) => {
        requests.push(request);
        if (request.startLedger !== undefined) {
          return { events: filler, cursor: "page2", latestLedger: 6000, oldestLedger: 4000 };
        }
        return { events: [started, freeze], cursor: "end", latestLedger: 6000, oldestLedger: 4000 };
      },
    } as unknown as Parameters<typeof makeSandboxReader>[0]["server"];
    const reader = makeSandboxReader({ market, server });
    const history = await reader.visitorEvents?.(visitor, contractId(30), contractId(31), 6000, 4900);
    expect(history).not.toBeNull();
    expect(history?.complete).toBe(true);
    expect(history?.events.map((event) => event.kind)).toEqual(["started", "freeze"]);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.startLedger).toBe(4900);
    expect(requests[0]?.filters[0]?.contractIds).toEqual([market.contracts.desk, contractId(30)]);
    expect(requests[0]?.filters[0]?.topics).toEqual([["*", topic.toXDR("base64")]]);
    expect(requests[1]?.cursor).toBe("page2");
  });

  it("marks a history complete:false when the visitor's start event is too old to read", async () => {
    const market = marketFixture();
    const topic = new Address(market.deployer).toScVal();
    const freeze = {
      type: "contract",
      ledger: 5001,
      txHash: "d".repeat(64),
      transactionIndex: 1,
      operationIndex: 0,
      topic: [xdr.ScVal.scvSymbol("sandbox_issuer_acted"), topic],
      value: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("action"), val: xdr.ScVal.scvU32(1) }),
      ]),
    };
    const server = {
      getHealth: async () => ({
        status: "healthy",
        latestLedger: 6000,
        oldestLedger: 4000,
        ledgerRetentionWindow: 120960,
      }),
      getEvents: async () => ({ events: [freeze], cursor: "", latestLedger: 6000, oldestLedger: 4000 }),
    } as unknown as Parameters<typeof makeSandboxReader>[0]["server"];
    const reader = makeSandboxReader({ market, server });
    const history = await reader.visitorEvents?.(market.deployer, contractId(30), contractId(31), 6000, 4900);
    expect(history?.complete).toBe(false);
  });

  const cursorAt = (ledger: number) => `${(BigInt(ledger) << 32n).toString()}-0`;
  const ledgerOf = (cursor: string) => cursorLedger(cursor)!;

  it("looks for a loan's close across the whole week the network keeps, page by page", async () => {
    const market = marketFixture();
    const escrow = contractId(30);
    const settled = {
      type: "contract",
      ledger: 1_200,
      txHash: "e".repeat(64),
      topic: [xdr.ScVal.scvSymbol("loan_settled"), new Address(market.deployer).toScVal()],
      value: xdr.ScVal.scvVoid(),
    };
    const requests: Array<{ startLedger?: number; cursor?: string }> = [];
    const server = {
      getHealth: async () => ({ status: "healthy", latestLedger: 30_000, oldestLedger: 1_000 }),
      // Each page covers 10,000 ledgers; the close is in the first, far more than 5,000 ledgers back.
      getEvents: async (input: { startLedger?: number; cursor?: string }) => {
        requests.push(input);
        const from = input.startLedger ?? ledgerOf(input.cursor!);
        const events = from <= settled.ledger ? [settled] : [];
        return { events, cursor: cursorAt(from + 10_000), latestLedger: 30_000 };
      },
      getTransaction: async () => ({ status: "NOT_FOUND" }),
    } as unknown as Parameters<typeof makeSandboxReader>[0]["server"];
    const reader = makeSandboxReader({ market, server });
    await expect(reader.findCloseTx?.(escrow, 30_000)).resolves.toEqual({ hash: settled.txHash, source: null });
    expect(requests[0]?.startLedger).toBe(1_020);
    expect(requests.length).toBeGreaterThanOrEqual(3);
  });

  it("says a settled loan's close is gone when the whole kept week has no close for it, and not when the read failed", async () => {
    const market = marketFixture();
    const quiet = {
      getHealth: async () => ({ status: "healthy", latestLedger: 30_000, oldestLedger: 1_000 }),
      getEvents: async (input: { startLedger?: number; cursor?: string }) => {
        const from = input.startLedger ?? ledgerOf(input.cursor!);
        return { events: [], cursor: cursorAt(from + 10_000), latestLedger: 30_000 };
      },
      getLatestLedger: async () => ({ sequence: 30_000 }),
    } as unknown as Parameters<typeof makeSandboxReader>[0]["server"];
    const reader = makeSandboxReader({ market, server: quiet });
    const at = async () => ({ sequence: 30_000, closeTime: 1 });
    await expect(findCloseTxFor({ market, reader: { ...reader, latestLedger: at } }, contractId(30))).resolves.toBe("gone");
    const broken = {
      ...reader,
      latestLedger: at,
      findCloseTx: async () => {
        throw new Error("getEvents unavailable");
      },
    };
    await expect(findCloseTxFor({ market, reader: broken }, contractId(30))).resolves.toBeNull();
  });

  it("follows the cursor through empty pages and then reads only what is new", async () => {
    const market = marketFixture();
    const topic = new Address(market.deployer).toScVal();
    const event = (name: string, ledger: number, hash: string) => ({
      type: "contract",
      ledger,
      txHash: hash.repeat(64),
      topic: [xdr.ScVal.scvSymbol(name), topic],
      value: xdr.ScVal.scvMap([]),
    });
    const chain = [event("sandbox_started", 70_000, "a"), event("loan_settled", 95_000, "b")];
    let latest = 100_000;
    const requests: Array<{ startLedger?: number; cursor?: string }> = [];
    const at = (ledger: number) => `${(BigInt(ledger) << 32n) + 4_294_967_295n}-4294967295`;
    const server = {
      getHealth: async () => ({ oldestLedger: 1_000 }),
      // Like the public network: at most 10,000 ledgers for each request.
      getEvents: async (request: { startLedger?: number; cursor?: string }) => {
        requests.push(request);
        const from = request.startLedger ?? cursorLedger(request.cursor!)! + 1;
        const to = Math.min(from + 9_999, latest);
        return {
          events: chain.filter((item) => item.ledger >= from && item.ledger <= to),
          cursor: at(to),
          latestLedger: latest,
        };
      },
    } as unknown as Parameters<typeof makeSandboxReader>[0]["server"];
    const read = () =>
      makeSandboxReader({ market, server }).visitorEvents!(
        market.deployer,
        contractId(30),
        contractId(31),
        latest,
        65_000,
      );
    const first = await read();
    expect(first?.complete).toBe(true);
    expect(first?.events.map((item) => item.kind)).toEqual(["started", "covered_closed"]);
    expect(requests).toHaveLength(4);

    latest = 100_001;
    chain.push(event("sandbox_direct_refused", 100_001, "c"));
    const second = await read();
    expect(second?.events.map((item) => item.kind)).toEqual([
      "started",
      "covered_closed",
      "direct_refused",
    ]);
    expect(requests).toHaveLength(5);
    expect(requests[4]?.cursor).toBe(at(100_000));
  });

  describe("the check of the direct loan", () => {
    afterEach(() => vi.restoreAllMocks());

    const check = (error: string | null) => {
      const market = marketFixture();
      vi.spyOn(Server.prototype, "getAccount").mockResolvedValue(new Account(market.deployer, "1"));
      vi.spyOn(Server.prototype, "simulateTransaction").mockResolvedValue(
        (error === null
          ? { id: "1", latestLedger: 77, events: [], _parsed: true }
          : { id: "1", latestLedger: 77, events: [], error, _parsed: true }) as never,
      );
      return checkDirectClose({ market }, { directId: contractId(33), borrower: market.deployer });
    };

    it("is a refusal when frozen shares stop it, also when the log names the pool's error first", async () => {
      await expect(check("HostError: Error(Contract, #11)\n\nEvent log")).resolves.toEqual({
        refused: true,
        ledger: 77,
      });
      await expect(
        check("Event log: Error(Contract, #1200) get_auction; Error(Contract, #11) balance is deauthorized"),
      ).resolves.toEqual({ refused: true, ledger: 77 });
    });

    it("never calls another error, or a loan that can close, a refusal", async () => {
      await expect(check("HostError: Error(Contract, #1)")).rejects.toThrow("#1");
      await expect(check("HostError: Error(Contract, #110)")).rejects.toThrow("#110");
      await expect(check(null)).resolves.toEqual({ refused: false, ledger: 77 });
    });
  });

  describe("repaying the covered loan", () => {
    const CLOSE_TIME = 1_800_000_000;
    const RESERVE = 10_000_000_000n;
    const borrower = Keypair.random();

    /** `lands` runs when the network takes the transaction; its answer is the status of the hash. */
    const repay = async (options: {
      lands?: (chain: { status: CoveredLoanView["status"]; buyerCash: bigint }) => void;
      hash?: "SUCCESS" | "FAILED" | "NOT_FOUND";
      simulationError?: string;
    }) => {
      const market = marketFixture();
      const chain = { status: "Open" as CoveredLoanView["status"], buyerCash: 1_643_836n };
      const sent: Transaction[] = [];
      let now = CLOSE_TIME;
      const server = {
        getLatestLedger: async () => ({ sequence: 100, closeTime: String(CLOSE_TIME) }),
        getFeeStats: async () => ({
          sorobanInclusionFee: { p90: "100" },
          inclusionFee: { p90: "100" },
          latestLedger: 100,
        }),
        getAccount: async (address: string) => new Account(address, "5"),
        simulateTransaction: async () =>
          options.simulationError
            ? { id: "1", latestLedger: 100, events: [], _parsed: true, error: options.simulationError }
            : {
                id: "1",
                latestLedger: 100,
                events: [],
                _parsed: true,
                transactionData: new SorobanDataBuilder().setResources(1_000_000, 10_000, 5_000),
                minResourceFee: "100000",
                result: { auth: [], retval: xdr.ScVal.scvVoid() },
              },
      } as unknown as Server;
      const transport: SendTransport = {
        send: async (signedXdr) => {
          sent.push(
            TransactionBuilder.fromXDR(signedXdr, market.networkPassphrase) as Transaction,
          );
          options.lands?.(chain);
          return { status: "PENDING" };
        },
        get: async () => ({ status: options.hash ?? "SUCCESS", ledger: 77 }),
      };
      const reader: SandboxReader = {
        latestLedger: async () => ({ sequence: 100, closeTime: CLOSE_TIME }),
        loanOf: async () => null,
        coveredLoan: async () => ({
          status: chain.status,
          maturity: CLOSE_TIME + 540,
          reserve: RESERVE,
          buyer: contractId(31),
          borrower: borrower.publicKey(),
        }),
        directLoan: async () => {
          throw new Error("a repay does not touch the direct loan");
        },
        shareState: async () => ({ authorized: false, balance: RESERVE }),
        cashBalance: async (address) => {
          expect(address).toBe(contractId(31));
          return chain.buyerCash;
        },
      };
      const outcome = await repayCoveredAction(
        {
          market,
          server,
          transport,
          reader,
          storage: memoryStorage(),
          clock: () => now,
          sleep: async (ms) => {
            now += ms / 1000;
          },
          random: () => 0,
          fetchImpl: async () => new Response("", { status: 200 }),
        },
        {
          escrowId: contractId(30),
          borrower: { address: borrower.publicKey(), secret: borrower.secret() },
        },
      );
      return { outcome, sent };
    };

    it("sends one repay of at most 1,000, signed by the borrower", async () => {
      const { outcome, sent } = await repay({});
      expect(outcome).toMatchObject({ status: "ok", ledger: 77, confirmedByChainRead: false });
      expect(sent).toHaveLength(1);
      const tx = sent[0]!;
      expect(tx.source).toBe(borrower.publicKey());
      expect(borrower.verify(tx.hash(), tx.signatures[0]!.signature())).toBe(true);
      const invoke = tx
        .toEnvelope()
        .v1()
        .tx()
        .operations()[0]!
        .body()
        .invokeHostFunctionOp()
        .hostFunction()
        .invokeContract();
      expect(Address.fromScAddress(invoke.contractAddress()).toString()).toBe(contractId(30));
      expect(String(invoke.functionName())).toBe("repay");
      expect(invoke.args().map((arg) => scValToNative(arg))).toEqual([1_000_0000000n]);
    });

    it("counts a lost reply as repaid only when the buyer has its cash back", async () => {
      const repaid = await repay({
        hash: "NOT_FOUND",
        lands: (chain) => {
          chain.status = "Settled";
          chain.buyerCash += RESERVE;
        },
      });
      expect(repaid.outcome).toMatchObject({ status: "ok", confirmedByChainRead: true });
      // Someone else closed the due loan with the buyer's cash first.
      const closed = await repay({
        hash: "NOT_FOUND",
        lands: (chain) => {
          chain.status = "Settled";
        },
      });
      expect(closed.outcome.status).toBe("pending");
      expect(closed.sent).toHaveLength(1);
    });

    it("gives the contract's code when the loan is already closed", async () => {
      const { outcome, sent } = await repay({
        simulationError: "HostError: Error(Contract, #1)",
      });
      expect(outcome).toMatchObject({ status: "failed", contractCode: 1 });
      expect(sent).toHaveLength(0);
    });
  });

  it("refuses a close-link contract that our cover did not deploy", async () => {
    const market = marketFixture();
    const fake: SandboxReader = {
      latestLedger: async () => ({ sequence: 100, closeTime: 1000 }),
      loanOf: async () => null,
      coveredLoan: async () => {
        throw new Error("must not read a fake loan");
      },
      directLoan: async () => {
        throw new Error("must not read a fake loan");
      },
      shareState: async () => ({ authorized: true, balance: 0n }),
      isEscrow: async () => false,
    };
    const result = await loadEscrowFor({ market, reader: fake }, contractId(30));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("This contract is not a loan this desk created.");
      expect(result.network).toBe(false);
    }
  });

  it("marks a refused fake contract differently from a network failure", async () => {
    const market = marketFixture();
    const down: SandboxReader = {
      latestLedger: async () => {
        throw new Error("fetch failed");
      },
      loanOf: async () => null,
      coveredLoan: async () => {
        throw new Error("fetch failed");
      },
      directLoan: async () => {
        throw new Error("fetch failed");
      },
      shareState: async () => ({ authorized: true, balance: 0n }),
    };
    const result = await loadEscrowFor({ market, reader: down }, contractId(30));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.network).toBe(true);
  });

  it("builds close links from contract addresses for each network", () => {
    const escrow = contractId(30);
    const testnet = marketFixture({ network: "testnet" });
    const local = marketFixture({ network: "local" });
    const location = { origin: "https://perihelion.example", pathname: "/try" };
    const testnetLink = new URL(closeLinkFor(testnet, location, escrow));
    expect(Array.from(testnetLink.searchParams.keys())).toEqual(["close"]);
    expect(testnetLink.searchParams.get("close")).toBe(escrow);
    const localLink = new URL(closeLinkFor(local, location, escrow));
    expect(localLink.searchParams.get("close")).toBe(escrow);
    expect(localLink.searchParams.get("network")).toBe("local");
  });
});
