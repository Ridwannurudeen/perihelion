import { describe, expect, it, vi } from "vitest";
import {
  pendingKey,
  readPending,
  submitSigned,
  type GetResponse,
  type SendResponse,
  type SendTransport,
  type SignedTransactionRecord,
} from "./send";
import { memoryStorage } from "./test-support";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function record(overrides: Partial<SignedTransactionRecord> = {}): SignedTransactionRecord {
  return {
    hash: HASH_A,
    maxTime: 1000,
    xdr: "signed-one",
    label: "test",
    stateBefore: "before",
    savedAt: 900,
    ...overrides,
  };
}

function options(overrides: {
  transport?: SendTransport;
  storage?: ReturnType<typeof memoryStorage>;
  clock?: () => number | Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  readState?: () => Promise<string>;
  maxPolls?: number;
  busyRetries?: number;
  buildResend?: () => Promise<SignedTransactionRecord>;
  parseResult?: (value: unknown) => string;
  stateLog?: string[];
}) {
  const storage = overrides.storage ?? memoryStorage();
  const clock = overrides.clock ?? (() => 1100);
  const transport =
    overrides.transport ??
    ({
      send: async () => ({ status: "PENDING" }),
      get: async () => ({ status: "NOT_FOUND" }),
    } satisfies SendTransport);
  return {
    record: record(),
    transport,
    storage,
    network: "testnet",
    clock,
    sleep: overrides.sleep ?? (async () => undefined),
    readState: overrides.readState ?? (async () => "before"),
    maxPolls: overrides.maxPolls ?? 1,
    ...(overrides.busyRetries !== undefined ? { busyRetries: overrides.busyRetries } : {}),
    parseResult: overrides.parseResult,
    buildResend: overrides.buildResend,
  };
}

describe("signed transaction send and recovery", () => {
  it("saves the signed hash and maxTime before sending, then confirms", async () => {
    const storage = memoryStorage();
    let sawSaved = false;
    const transport: SendTransport = {
      send: async () => {
        const saved = readPending(storage, "testnet", "test");
        sawSaved =
          saved !== null && saved.hash === HASH_A && saved.maxTime === 1000;
        return { status: "PENDING" };
      },
      get: async () => ({ status: "SUCCESS", ledger: 17, returnValue: "ok" }),
    };
    const result = await submitSigned(
      options({
        transport,
        storage,
        parseResult: (value) => String(value),
      }),
    );
    expect(sawSaved).toBe(true);
    expect(result).toEqual({
      outcome: "confirmed",
      hash: HASH_A,
      ledger: 17,
      result: "ok",
    });
    expect(readPending(storage, "testnet", "test")).toBeNull();
  });

  it("reads loan state before the hash after a lost reply, and never resends on a changed state", async () => {
    const log: string[] = [];
    const storage = memoryStorage();
    const transport: SendTransport = {
      send: async () => {
        throw new Error("socket reset");
      },
      get: async () => {
        log.push("get");
        return { status: "NOT_FOUND" };
      },
    };
    const buildResend = vi.fn(async () => record({ hash: HASH_B, xdr: "signed-two" }));
    const result = await submitSigned(
      options({
        transport,
        storage,
        clock: () => 5000,
        readState: async () => {
          log.push("state");
          return "after";
        },
        buildResend,
      }),
    );
    expect(log).toEqual(["state", "get"]);
    expect(result.outcome).toBe("state-changed");
    expect(buildResend).not.toHaveBeenCalled();
    expect(readPending(storage, "testnet", "test")).toBeNull();
  });

  it("confirms from the old hash when the state changed and the transaction succeeded", async () => {
    const transport: SendTransport = {
      send: async () => {
        throw new Error("lost reply");
      },
      get: async () => ({ status: "SUCCESS", ledger: 22, returnValue: 1 }),
    };
    const result = await submitSigned(
      options({ transport, readState: async () => "after" }),
    );
    expect(result).toEqual({
      outcome: "confirmed",
      hash: HASH_A,
      ledger: 22,
      result: undefined,
    });
  });

  it("reports success from the old hash after a thrown send when state is unchanged", async () => {
    const transport: SendTransport = {
      send: async () => {
        throw new Error("lost reply");
      },
      get: async () => ({ status: "SUCCESS", ledger: 9 }),
    };
    const result = await submitSigned(options({ transport }));
    expect(result.outcome).toBe("confirmed");
    expect(result.ledger).toBe(9);
  });

  it("waits, without resending, when the old transaction has not expired", async () => {
    const send = vi.fn(async (): Promise<SendResponse> => ({ status: "PENDING" }));
    const get = vi.fn(async (): Promise<GetResponse> => ({ status: "NOT_FOUND" }));
    const buildResend = vi.fn(async () => record({ hash: HASH_B, xdr: "signed-two" }));
    const result = await submitSigned(
      options({
        transport: { send, get },
        clock: () => 999,
        maxPolls: 1,
        buildResend,
      }),
    );
    expect(result.outcome).toBe("waiting");
    expect(send).toHaveBeenCalledTimes(1);
    expect(buildResend).not.toHaveBeenCalled();
  });

  it("resends once after expiry when state is unchanged and the old hash is unknown", async () => {
    const storage = memoryStorage();
    const sent: string[] = [];
    let savedBeforeResend = false;
    const transport: SendTransport = {
      send: async (xdr) => {
        sent.push(xdr);
        if (xdr === "signed-two") {
          const saved = readPending(storage, "testnet", "test");
          savedBeforeResend =
            saved !== null &&
            saved.hash === HASH_B &&
            saved.maxTime === 2000 &&
            saved.resendUsed === true;
        }
        return { status: "PENDING" };
      },
      get: async (hash) => {
        if (hash === HASH_B) {
          return { status: "SUCCESS", ledger: 55, returnValue: "done" };
        }
        return { status: "NOT_FOUND" };
      },
    };
    const result = await submitSigned(
      options({
        transport,
        storage,
        clock: () => 1500,
        maxPolls: 1,
        parseResult: (value) => String(value),
        buildResend: async () =>
          record({ hash: HASH_B, maxTime: 2000, xdr: "signed-two", savedAt: 1500 }),
      }),
    );
    expect(sent).toEqual(["signed-one", "signed-two"]);
    expect(savedBeforeResend).toBe(true);
    expect(result).toEqual({
      outcome: "confirmed",
      hash: HASH_B,
      ledger: 55,
      result: "done",
    });
    expect(readPending(storage, "testnet", "test")).toBeNull();
  });

  it("sends at most twice even when the re-send also loses its reply", async () => {
    const storage = memoryStorage();
    let sends = 0;
    const transport: SendTransport = {
      send: async () => {
        sends += 1;
        if (sends === 1) return { status: "PENDING" };
        throw new Error("reply lost again");
      },
      get: async () => ({ status: "NOT_FOUND" }),
    };
    const result = await submitSigned(
      options({
        transport,
        storage,
        clock: () => 1500,
        maxPolls: 1,
        buildResend: async () =>
          record({ hash: HASH_B, maxTime: 2000, xdr: "signed-two", savedAt: 1500 }),
      }),
    );
    expect(sends).toBe(2);
    expect(result.outcome).toBe("unknown");
    expect(result.hash).toBe(HASH_B);
    const saved = readPending(storage, "testnet", "test");
    expect(saved?.hash).toBe(HASH_B);
    expect(saved?.resendUsed).toBe(true);
  });

  it("never resends a record that already used its one re-send", async () => {
    const send = vi.fn(async (): Promise<SendResponse> => ({ status: "PENDING" }));
    const transport: SendTransport = {
      send,
      get: async () => ({ status: "NOT_FOUND" }),
    };
    const storage = memoryStorage();
    storage.setItem(
      pendingKey("testnet", "test"),
      JSON.stringify(record({ hash: HASH_B, xdr: "signed-two", resendUsed: true, maxTime: 1000 })),
    );
    const opts = options({ transport, storage, clock: () => 1500, maxPolls: 1 });
    opts.record = record({ hash: HASH_B, xdr: "signed-two", resendUsed: true, maxTime: 1000 });
    const result = await submitSigned(opts);
    expect(result.outcome).toBe("expired");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps the pending record when chain state or the hash lookup is unavailable", async () => {
    const storage = memoryStorage();
    const transport: SendTransport = {
      send: async () => {
        throw new Error("lost reply");
      },
      get: async () => {
        throw new Error("rpc down");
      },
    };
    const result = await submitSigned(
      options({
        transport,
        storage,
        readState: async () => {
          throw new Error("rpc down");
        },
      }),
    );
    expect(result.outcome).toBe("unavailable");
    expect(readPending(storage, "testnet", "test")?.hash).toBe(HASH_A);
  });

  it("shows the busy line and retries only after checking chain state, never twice", async () => {
    const busyMessages: string[] = [];
    const sent: string[] = [];
    const sleeps: number[] = [];
    let sendCount = 0;
    const transport: SendTransport = {
      send: async (xdr) => {
        sent.push(xdr);
        sendCount += 1;
        return sendCount === 1 ? { status: "TRY_AGAIN_LATER" } : { status: "PENDING" };
      },
      get: async () => ({ status: "NOT_FOUND" }),
    };
    const result = await submitSigned({
      ...options({
        transport,
        clock: () => 900,
        busyRetries: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        maxPolls: 1,
      }),
      onBusy: (message) => busyMessages.push(message),
    });
    expect(busyMessages.length).toBeGreaterThanOrEqual(1);
    expect(busyMessages[0]).toBe("The network is busy, trying again");
    expect(sent).toEqual(["signed-one", "signed-one"]);
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
    expect(result.outcome).toBe("busy");
    expect(result.message).toBe("The network is busy, trying again");
  });

  it("does not retry a busy send when the chain state already changed", async () => {
    const busyMessages: string[] = [];
    const send = vi.fn(async (): Promise<SendResponse> => ({ status: "TRY_AGAIN_LATER" }));
    let reads = 0;
    const result = await submitSigned({
      ...options({
        transport: { send, get: async () => ({ status: "NOT_FOUND" }) },
        clock: () => 900,
        readState: async () => {
          reads += 1;
          return "after";
        },
      }),
      onBusy: (message) => busyMessages.push(message),
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe("state-changed");
    expect(busyMessages).toEqual([]);
  });

  it("reports explicit network rejection without resending", async () => {
    const storage = memoryStorage();
    const send = vi.fn(async (): Promise<SendResponse> => ({
      status: "ERROR",
      code: "txInsufficientBalance",
    }));
    const result = await submitSigned(
      options({ transport: { send, get: async () => ({ status: "NOT_FOUND" }) }, storage }),
    );
    expect(result.outcome).toBe("rejected");
    expect(send).toHaveBeenCalledTimes(1);
    expect(readPending(storage, "testnet", "test")).toBeNull();
  });

  it("does not call an unexplained ERROR reply a refusal", async () => {
    const result = await submitSigned(
      options({
        transport: {
          send: async () => ({ status: "ERROR" }),
          get: async () => ({ status: "NOT_FOUND" }),
        },
      }),
    );
    expect(result.outcome).toBe("unknown");
    expect(result.message).toBe(
      "We could not confirm this step. Checking the chain before you try again.",
    );
  });

  it("finds a landed transaction behind an ERROR reply", async () => {
    const result = await submitSigned(
      options({
        transport: {
          send: async () => ({ status: "ERROR", code: "txBadSeq" }),
          get: async () => ({ status: "SUCCESS", ledger: 9 }),
        },
      }),
    );
    expect(result).toMatchObject({ outcome: "confirmed", ledger: 9 });
  });

  it("replaces an envelope once when a lagging node gave an old sequence number", async () => {
    const sent: string[] = [];
    const transport: SendTransport = {
      send: async (xdr) => {
        sent.push(xdr);
        return xdr === "signed-one"
          ? { status: "ERROR", code: "txBadSeq" }
          : { status: "PENDING" };
      },
      get: async (hash) =>
        hash === HASH_B ? { status: "SUCCESS", ledger: 12 } : { status: "NOT_FOUND" },
    };
    const buildResend = async () => record({ hash: HASH_B, xdr: "signed-two" });
    const result = await submitSigned(options({ transport, buildResend }));
    expect(sent).toEqual(["signed-one", "signed-two"]);
    expect(result).toMatchObject({ outcome: "confirmed", hash: HASH_B });

    const stuck = await submitSigned(
      options({
        transport: {
          send: async () => ({ status: "ERROR", code: "txBadSeq" }),
          get: async () => ({ status: "NOT_FOUND" }),
        },
        buildResend,
      }),
    );
    expect(stuck.outcome).toBe("unknown");
  });

  it("judges expiry by the chain's clock, not the computer's", async () => {
    const busy: SendTransport = {
      send: async () => ({ status: "TRY_AGAIN_LATER" }),
      get: async () => ({ status: "NOT_FOUND" }),
    };
    const chainNow = async () => 900;
    const result = await submitSigned(options({ transport: busy, clock: chainNow, busyRetries: 1 }));
    expect(result.outcome).toBe("busy");
    const unread = await submitSigned(
      options({
        transport: busy,
        clock: async () => {
          throw new Error("rpc down");
        },
      }),
    );
    expect(unread.outcome).toBe("unavailable");
  });
});
