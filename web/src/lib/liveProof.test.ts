import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadNoteBalance,
  loadProofAnswer,
  parseNoteBalanceResponse,
  parseProofResponse,
  type LiveProofReads,
  type ProofQuery,
  type RecordedProofCase,
} from "./liveProof";
import { parseTitleHistory, recordedFailingEscrows } from "./title";
import titleHistoryJson from "../../../deployments/title-history.json";

const NOTE = "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD";
const DESK = "CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ";
const ESCROW = "CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO";

function noteQuery(): ProofQuery {
  return {
    id: "note-transfer",
    kind: "note-transfer",
    label: "Send one to a stranger",
    contractName: "NOTE",
    contractId: NOTE,
    transaction: "not-a-query",
  };
}

function titleQuery(
  escrow = ESCROW,
  recorded: RecordedProofCase = {
    verdict: "UnderwriterSide",
    pull: { tag: "Contract", code: 10 },
    probe: { tag: "Contract", code: 10 },
    date: "18 Dec",
  },
): ProofQuery {
  return {
    id: "title-case-1",
    kind: "title-deliver",
    label: "Shares tied up in a sell order",
    contractName: "TitleDesk",
    contractId: DESK,
    escrow,
    transaction: "not-a-query",
    recorded,
  };
}

function outcome(tag: string, code?: number) {
  return {
    vec: code === undefined ? [{ symbol: tag }] : [{ symbol: tag }, { u32: code }],
  };
}

function delivery(verdict: string, pull: ReturnType<typeof outcome>, probe: ReturnType<typeof outcome>) {
  return {
    map: [
      { key: { symbol: "probe" }, val: probe },
      { key: { symbol: "pull" }, val: pull },
      { key: { symbol: "verdict" }, val: { vec: [{ symbol: verdict }] } },
    ],
  };
}

function rpcBody(result: unknown) {
  return { jsonrpc: "2.0", id: 0, result };
}

describe("live proof parsing", () => {
  it("answers the NOTE transfer refusal from the live error", () => {
    const answer = parseProofResponse(
      noteQuery(),
      rpcBody({
        error: "HostError: Error(Contract, #1)",
        latestLedger: 6374173,
      }),
    );
    expect(answer).toMatchObject({
      status: "answered",
      ledger: 6374173,
      contractId: NOTE,
      contractName: "NOTE",
      tag: "Refused",
    });
    if (answer.status !== "answered") throw new Error("expected an answer");
    expect(answer.plain).toBe(
      "No. The receipt cannot go to an account that is not registered.",
    );
    expect(answer.reason).toBe(
      "This holds even if the lending pool approves the transfer. It keeps the receipt with registered accounts.",
    );
    expect(answer.detail).toContain("NotAllowed (#1)");
  });

  it("never tags a non-NotAllowed NOTE error as Refused", () => {
    for (const [code, name] of [
      [2, "InsufficientBalance"],
      [3, "InsufficientAllowance"],
      [6, "ZeroAmount"],
    ] as const) {
      const answer = parseProofResponse(
        noteQuery(),
        rpcBody({
          error: `HostError: Error(Contract, #${code})`,
          latestLedger: 6374174,
        }),
      );
      expect(answer).toEqual({
        status: "unavailable",
        message: `The NOTE contract stopped for a different reason (${name} #${code}), so this does not answer the question.`,
      });
    }
  });

  it("answers a delivery verdict with the contract outcome codes", () => {
    const answer = parseProofResponse(
      titleQuery(),
      rpcBody({
        latestLedger: 6374173,
        results: [
          {
            returnValueJson: delivery(
              "UnderwriterSide",
              outcome("Contract", 10),
              outcome("Contract", 10),
            ),
          },
        ],
      }),
    );
    expect(answer).toMatchObject({
      status: "answered",
      ledger: 6374173,
      contractId: DESK,
      contractName: "TitleDesk",
      tag: "Sender's side",
    });
    if (answer.status !== "answered") throw new Error("expected an answer");
    expect(answer.plain).toBe("The sender's side.");
    expect(answer.reason).toBe(
      "The shares were promised to an open sell order, so they could not move.",
    );
    expect(answer.changedNotice).toBeUndefined();
    expect(answer.detail).toContain("UnderwriterSide");
    expect(answer.detail).toContain("Contract #10");
  });

  it("names the receiver side and keeps the probe code separate", () => {
    const answer = parseProofResponse(
      titleQuery(ESCROW, {
        verdict: "BorrowerSide",
        pull: { tag: "Contract", code: 10 },
        probe: { tag: "Contract", code: 9001 },
        date: "18 Dec",
      }),
      rpcBody({
        latestLedger: 6374180,
        results: [
          {
            returnValueJson: delivery(
              "BorrowerSide",
              outcome("Contract", 10),
              outcome("Contract", 9001),
            ),
          },
        ],
      }),
    );
    if (answer.status !== "answered") throw new Error("expected an answer");
    expect(answer.tag).toBe("Receiver's side");
    expect(answer.plain).toBe("The receiver's side.");
    expect(answer.reason).toBe(
      "The receiver's account is set to hold fewer shares than were sent.",
    );
    expect(answer.detail).toContain("BorrowerSide");
    expect(answer.detail).toContain("pull Contract #10");
    expect(answer.detail).toContain("probe Contract #9001 (ProbeOk)");
  });

  it("flags a changed escrow and explains an expired approval (case 3, pull #9)", () => {
    const answer = parseProofResponse(
      titleQuery(
        "CB2JWLSAUJZXQ77QKDRNZBPHPY5C7WWOTK2IIG2HRVVRZPU74DJPWLRY",
        {
          verdict: "BorrowerSide",
          pull: { tag: "Contract", code: 13 },
          probe: { tag: "Contract", code: 9001 },
          date: "18 Dec",
        },
      ),
      rpcBody({
        latestLedger: 6443150,
        results: [
          {
            returnValueJson: delivery(
              "UnderwriterSide",
              outcome("Contract", 9),
              outcome("Contract", 9),
            ),
          },
        ],
      }),
    );
    if (answer.status !== "answered") throw new Error("expected an answer");
    expect(answer.changedNotice).toBe(
      "This escrow has changed since it was recorded on 18 Dec, so it no longer shows this case.",
    );
    expect(answer.tag).toBe("Sender's side");
    expect(answer.plain).toBe("The sender's side.");
    expect(answer.reason).toBe("The sender's approval is missing or expired.");
    expect(answer.detail).toContain("pull Contract #9 (allowance missing or expired)");
    expect(answer.detail).toContain("probe Contract #9 (allowance missing or expired)");
  });

  it("shows Already delivered for a retry error 9003", () => {
    const answer = parseProofResponse(
      titleQuery(),
      rpcBody({
        latestLedger: 6374181,
        results: [
          {
            returnValueJson: delivery(
              "Inconclusive",
              outcome("Contract", 9003),
              outcome("NotRun"),
            ),
          },
        ],
      }),
    );
    if (answer.status !== "answered") throw new Error("expected an answer");
    expect(answer.plain).toContain("Already delivered");
    expect(answer.detail).toContain("AlreadyPulled");
    expect(answer.changedNotice).toContain("This escrow has changed");
  });

  it("shows a desk rejection from the contract error", () => {
    const answer = parseProofResponse(
      titleQuery(),
      rpcBody({
        error: "HostError: Error(Contract, #9101)",
        latestLedger: 6374182,
      }),
    );
    if (answer.status !== "answered") throw new Error("expected an answer");
    expect(answer.plain).toContain("not opened by the desk");
    expect(answer.detail).toContain("UnknownEscrow (#9101)");
    expect(answer.tag).toBe("Refused");
  });

  it("never treats a successful simulation as proof of refusal", () => {
    const answer = parseProofResponse(
      noteQuery(),
      rpcBody({
        latestLedger: 6374183,
        results: [{ returnValueJson: null }],
      }),
    );
    expect(answer.status).toBe("unavailable");
  });

  it("separates JSON-RPC errors from an unreachable testnet", () => {
    const rpcError = parseProofResponse(noteQuery(), {
      jsonrpc: "2.0",
      id: 0,
      error: { code: -32603, message: "invalid parameters" },
    });
    expect(rpcError).toMatchObject({
      status: "unavailable",
      message: "Stellar testnet returned an error. No result is shown.",
    });
    const missing = parseProofResponse(noteQuery(), {});
    expect(missing).toMatchObject({
      status: "unavailable",
      message: "Testnet did not answer. No result is shown.",
    });
  });

  it("only accepts the exact contract host error format", () => {
    expect(
      parseProofResponse(noteQuery(), rpcBody({ error: "#1" })).status,
    ).toBe("unavailable");
    expect(
      parseProofResponse(
        noteQuery(),
        rpcBody({ error: "other text mentions #1", latestLedger: 1 }),
      ).status,
    ).toBe("unavailable");
    expect(
      parseProofResponse(
        noteQuery(),
        rpcBody({
          error: "HostError: Error(Contract, #1)",
          latestLedger: 1,
        }),
      ).status,
    ).toBe("answered");
    expect(
      parseProofResponse(
        titleQuery(),
        rpcBody({ latestLedger: 1, results: [{ returnValueJson: { map: [] } }] }),
      ).status,
    ).toBe("unavailable");
  });
});

describe("loadProofAnswer", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts a simulateTransaction call and parses the live result", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method: string;
        params: { transaction: string };
      };
      expect(body.method).toBe("simulateTransaction");
      expect(body.params.transaction).toBe("encoded-call");
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () =>
          rpcBody({
            error: "HostError: Error(Contract, #1)",
            latestLedger: 6374190,
          }),
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    const reads: LiveProofReads = {
      rpcUrl: "https://rpc.example",
      queries: [{ ...noteQuery(), transaction: "encoded-call" }],
    };
    const answer = await loadProofAnswer(
      reads,
      reads.queries[0]!,
      new AbortController().signal,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(answer).toMatchObject({ status: "answered", ledger: 6374190 });
  });

  it("reports unavailable on HTTP or network failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    const reads: LiveProofReads = {
      rpcUrl: "https://rpc.example",
      queries: [noteQuery()],
    };
    expect(
      await loadProofAnswer(reads, noteQuery(), new AbortController().signal),
    ).toMatchObject({
      status: "unavailable",
      message: "Testnet did not answer. No result is shown.",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 502, statusText: "Bad Gateway" }) as Response),
    );
    expect(
      await loadProofAnswer(reads, noteQuery(), new AbortController().signal),
    ).toMatchObject({ status: "unavailable" });
  });
});

describe("live NOTE balance", () => {
  it("parses an i128 balance reply and rejects incomplete replies", () => {
    expect(
      parseNoteBalanceResponse(
        rpcBody({ latestLedger: 1, results: [{ returnValueJson: { i128: "0" } }] }),
      ),
    ).toBe(0n);
    expect(
      parseNoteBalanceResponse(
        rpcBody({ latestLedger: 1, results: [{ returnValueJson: { i128: "10000000" } }] }),
      ),
    ).toBe(10_000_000n);
    expect(parseNoteBalanceResponse(rpcBody({ error: "HostError" }))).toBeNull();
    expect(parseNoteBalanceResponse({ error: { code: -32603 } })).toBeNull();
    expect(
      parseNoteBalanceResponse(rpcBody({ results: [{ returnValueJson: {} }] })),
    ).toBeNull();
  });

  it("asks the RPC for the pool balance and returns null on failure", async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        ({
          ok: true,
          status: 200,
          json: async () =>
            rpcBody({
              latestLedger: 6379875,
              results: [{ returnValueJson: { i128: "0" } }],
            }),
        }) as Response,
    );
    vi.stubGlobal("fetch", fetchMock);
    const reads: LiveProofReads = {
      rpcUrl: "https://rpc.example",
      queries: [],
      noteBalance: {
        contractId: NOTE,
        pool: ESCROW,
        transaction: "balance-call",
      },
    };
    expect(await loadNoteBalance(reads, new AbortController().signal)).toBe(0n);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      params: { transaction: string };
    };
    expect(body.params.transaction).toBe("balance-call");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await loadNoteBalance(reads, new AbortController().signal)).toBeNull();
  });
});

describe("recorded title proof cases", () => {
  it("lists the three failing recorded cases with recorded verdicts and pull codes", () => {
    const history = parseTitleHistory(titleHistoryJson);
    const cases = recordedFailingEscrows(history, DESK);
    expect(cases.map((item) => item.caseId)).toEqual(["1", "2", "3"]);
    expect(cases.map((item) => item.label)).toEqual([
      "Shares tied up in a sell order",
      "Receiver's limit too low",
      "Receiver not set up",
    ]);
    expect(cases.map((item) => item.verdict)).toEqual([
      "UnderwriterSide",
      "BorrowerSide",
      "BorrowerSide",
    ]);
    expect(cases.map((item) => item.pull)).toEqual([
      { tag: "Contract", code: 10 },
      { tag: "Contract", code: 10 },
      { tag: "Contract", code: 13 },
    ]);
    expect(cases.map((item) => item.date)).toEqual(["18 Dec", "18 Dec", "18 Dec"]);
    expect(cases.map((item) => item.escrow)).toEqual([
      "CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO",
      "CADU7A3NYPLRTGPX7ZNLSENGG6SGXASQGCRWTGRSQ5XUG2SIE3QUIWZW",
      "CB2JWLSAUJZXQ77QKDRNZBPHPY5C7WWOTK2IIG2HRVVRZPU74DJPWLRY",
    ]);
    expect(recordedFailingEscrows(history, "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX")).toEqual([]);
    expect(recordedFailingEscrows({ ...history, loaded: false }, DESK)).toEqual([]);
  });
});
