import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadProofAnswer,
  parseProofResponse,
  type LiveProofReads,
  type ProofQuery,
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
    label: "Try to take the collateral receipt",
    contractName: "NOTE",
    contractId: NOTE,
    transaction: "not-a-query",
  };
}

function titleQuery(escrow = ESCROW): ProofQuery {
  return {
    id: "title-case-1",
    kind: "title-deliver",
    label: "Seller's shares are locked by a sell offer",
    contractName: "TitleDesk",
    contractId: DESK,
    escrow,
    transaction: "not-a-query",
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
    });
    if (answer.status !== "answered") throw new Error("expected an answer");
    expect(answer.plain).toContain("Refused");
    expect(answer.plain).toContain("outsider");
    expect(answer.detail).toContain("NotAllowed (#1)");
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
    });
    if (answer.status !== "answered") throw new Error("expected an answer");
    expect(answer.plain).toBe("The seller is at fault.");
    expect(answer.detail).toContain("UnderwriterSide");
    expect(answer.detail).toContain("Contract #10");
  });

  it("names the buyer side and keeps the probe code separate", () => {
    const answer = parseProofResponse(
      titleQuery(),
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
    expect(answer.plain).toBe("The buyer is at fault.");
    expect(answer.detail).toContain("BorrowerSide");
    expect(answer.detail).toContain("pull Contract #10");
    expect(answer.detail).toContain("probe Contract #9001 (ProbeOk)");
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

  it("reports unavailable when the answer is incomplete or the RPC errors", () => {
    expect(
      parseProofResponse(noteQuery(), {
        jsonrpc: "2.0",
        id: 0,
        error: { code: -32603, message: "boom" },
      }).status,
    ).toBe("unavailable");
    expect(
      parseProofResponse(noteQuery(), rpcBody({ error: "#1" })).status,
    ).toBe("unavailable");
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
    ).toMatchObject({ status: "unavailable" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 502, statusText: "Bad Gateway" }) as Response),
    );
    expect(
      await loadProofAnswer(reads, noteQuery(), new AbortController().signal),
    ).toMatchObject({ status: "unavailable" });
  });
});

describe("recorded title proof cases", () => {
  it("lists the three failing recorded cases for the deployed desk without answers", () => {
    const history = parseTitleHistory(titleHistoryJson);
    const cases = recordedFailingEscrows(history, DESK);
    expect(cases.map((item) => item.caseId)).toEqual(["1", "2", "3"]);
    expect(cases.map((item) => item.label)).toEqual([
      "Seller's shares are locked by a sell offer",
      "Buyer's trustline limit is too low",
      "Buyer has no trustline",
    ]);
    expect(cases.map((item) => item.escrow)).toEqual([
      "CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO",
      "CADU7A3NYPLRTGPX7ZNLSENGG6SGXASQGCRWTGRSQ5XUG2SIE3QUIWZW",
      "CB2JWLSAUJZXQ77QKDRNZBPHPY5C7WWOTK2IIG2HRVVRZPU74DJPWLRY",
    ]);
    expect(recordedFailingEscrows(history, "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX")).toEqual([]);
    expect(recordedFailingEscrows({ ...history, loaded: false }, DESK)).toEqual([]);
  });
});
