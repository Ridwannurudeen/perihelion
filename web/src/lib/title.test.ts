import { describe, expect, it } from "vitest";
import titleHistoryJson from "../../../deployments/title-history.json";
import gateFDoc from "../../../docs/testnet/gate-f.md?raw";
import gateFLog from "../../../scripts/testnet/gate_f.log?raw";
import gateFTxs from "../../../scripts/testnet/gate_f.txs?raw";
import type { Delivery } from "../contracts/title-desk";
import {
  availableSellerShares,
  buildTitleReadiness,
  deskAdminBlockReason,
  observationLedgerLabel,
  parseTitleHistory,
  readinessLabel,
  receiverCapacity,
  recordedEventsForEscrow,
  unknownHistoryForEscrow,
  type TitleReadinessInputs,
  type TitleTrustlineRead,
} from "./title";

const ONE = 10_000_000n;
const SHARES = 1_000n * ONE;
const DESK_ADMIN = "GCIDICGQ7STMXYFRRLKDEEPFHXHLSCNZRR6G2DPF37VFRPUMJHTMGUZ6";
const OTHER = "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU";
const ASSET_ISSUER = "GC4GH7OFK6YHRVY7CVE74QPGIKPDP7JB6P22H5OFZZAOUQ77I6CGNPJ6";

function trustline(overrides: Partial<TitleTrustlineRead> = {}): TitleTrustlineRead {
  return {
    balance: SHARES,
    limit: 922_337_203_685n * ONE,
    sellingLiabilities: 0n,
    buyingLiabilities: 0n,
    ...overrides,
  };
}

function inputs(
  overrides: Partial<TitleReadinessInputs> = {},
): TitleReadinessInputs {
  return {
    escrow: "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX",
    shares: SHARES,
    underwriter: "GDSMBBDGF7ADI5QSYNRDCHK4EZRO5VDO4IXRGVNCWQ67NE5PDSRAGAQT",
    recipient: OTHER,
    asset: "CD2QASF7HE76GV55SNYS2VJH5S4HKXT2SGGERAJWUEK5I6MA2BHADOMR",
    assetIssuer: ASSET_ISSUER,
    cash: "CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU",
    observationLedger: 6322174,
    sellerBalance: SHARES,
    sellerAuthorized: true,
    sellerTrustline: true,
    recipientAuthorized: true,
    recipientTrustline: true,
    sellerTrustlineInfo: trustline(),
    recipientTrustlineInfo: trustline({ balance: 0n }),
    allowance: SHARES,
    horizonError: null,
    sacError: null,
    simulated: {
      verdict: { tag: "Delivered", values: undefined },
      pull: { tag: "Ok", values: undefined },
      probe: { tag: "NotRun", values: undefined },
    } as Delivery,
    simulationError: null,
    ...overrides,
  };
}

function check(
  report: ReturnType<typeof buildTitleReadiness>,
  id: string,
) {
  return report.checks.find((item) => item.id === id);
}

describe("recorded title history", () => {
  const raw: unknown = titleHistoryJson;

  it("publishes the recorded Gate F events chronologically and keeps retries separate", () => {
    const history = parseTitleHistory(raw);
    expect(history.loaded).toBe(true);
    expect(history.error).toBeNull();
    expect(history.network).toBe("testnet");
    expect(history.events.map((event) => event.ledger)).toEqual([
      6322177, 6322189, 6322200, 6322211, 6322222, 6322226, 6322228,
    ]);
    expect(history.events.map((event) => event.verdict)).toEqual([
      "Delivered",
      "UnderwriterSide",
      "BorrowerSide",
      "BorrowerSide",
      "Delivered",
      "Inconclusive",
      null,
    ]);
    expect(history.events[5]?.kind).toBe("retry");
    expect(history.events[5]?.previousEventId).toBe("case5-delivered");
    expect(history.events[5]?.escrow).toBe(history.events[0]?.escrow);
    expect(history.events[5]?.txHash).not.toBe(history.events[0]?.txHash);
    expect(history.events[6]?.kind).toBe("simulation-rejection");
    expect(history.events[6]?.txHash).toBeNull();
    expect(history.events[6]?.error).toEqual({ code: 9101, name: "UnknownEscrow" });
    expect(
      recordedEventsForEscrow(history, history.events[0]?.escrow ?? ""),
    ).toHaveLength(2);
    expect(history.run?.deskAdmin).toBe(DESK_ADMIN);
    expect(history.unknown.map((entry) => entry.id)).toEqual([
      "earlier-superseded-runs",
      "manifest-dry-run-escrow",
    ]);
    expect(
      unknownHistoryForEscrow(
        history,
        "CDALYRYKU2FX7QLS7EMC27TRV4Y7CP3UCSNMAZS4TCP7LBZWHWYJJSQD",
      ),
    ).toHaveLength(1);
  });

  it("sorts events by ledger and rejects malformed input", () => {
    const copy = JSON.parse(JSON.stringify(raw)) as {
      events: Array<Record<string, unknown>>;
    };
    copy.events.reverse();
    expect(parseTitleHistory(copy).events[0]?.ledger).toBe(6322177);

    const badVerdict = JSON.parse(JSON.stringify(raw)) as {
      events: Array<Record<string, unknown>>;
    };
    badVerdict.events[0].verdict = "ProbablyDelivered";
    expect(parseTitleHistory(badVerdict).loaded).toBe(false);

    const badTx = JSON.parse(JSON.stringify(raw)) as {
      events: Array<Record<string, unknown>>;
    };
    badTx.events[0].txHash = "not-a-hash";
    expect(parseTitleHistory(badTx).loaded).toBe(false);

    expect(parseTitleHistory(null).loaded).toBe(false);
  });

  it("matches every event to its exact recorded transaction key, ledger, amount and verdict", () => {
    const txHashes = new Map<string, string>();
    for (const line of gateFTxs.trim().split(/\r?\n/)) {
      const [key, hash] = line.trim().split(/\s+/);
      if (key && hash) txHashes.set(key, hash);
    }
    const log = gateFLog;
    const documentedShares =
      /N = 1,000 TPROBE \(([\d,]+) stroops\)/
        .exec(gateFDoc)?.[1]
        ?.replace(/,/g, "") ?? null;
    const approveAmountByEscrow = new Map<string, string>();
    for (const line of log.split(/\r?\n/)) {
      if (!line.includes("Event: Approve (approve)")) continue;
      const spender = /spender: "([^"]+)"/.exec(line)?.[1];
      const amount = /amount: "(\d+)"/.exec(line)?.[1];
      if (spender && amount) approveAmountByEscrow.set(spender, amount);
    }
    const recordedKeys: Record<string, string> = {
      "case5-delivered": "case5_deliver",
      "case1-underwriter-side": "case1_deliver",
      "case2-borrower-side-limit": "case2_deliver",
      "case3-borrower-side-missing-trustline": "case3_deliver",
      "case4-issuer-underwriter": "case4_deliver",
      "case5-retry-already-pulled": "case5_retry_deliver",
      "stray-unknown-escrow": "stray_escrow_deploy",
    };
    const provenanceMismatches = (
      view: ReturnType<typeof parseTitleHistory>,
    ): string[] => {
      const mismatches: string[] = [];
      if (!view.run) return ["missing recorded run"];
      if (documentedShares === null) {
        mismatches.push("recorded documentation has no share amount");
      } else if (view.run.shares.toString() !== documentedShares) {
        mismatches.push("run shares do not match the recorded amount");
      }
      for (const event of view.events) {
        const key = recordedKeys[event.id];
        if (!key) {
          mismatches.push(`${event.id}: no recorded transaction key`);
          continue;
        }
        const recordedHash = txHashes.get(key);
        if (!recordedHash) {
          mismatches.push(
            `${event.id}: transaction key ${key} is missing from gate_f.txs`,
          );
          continue;
        }
        if (event.kind === "simulation-rejection") {
          if (event.txHash !== null) {
            mismatches.push(
              `${event.id}: simulation rejection must not have a tx hash`,
            );
          }
          if (event.escrowDeployTx !== recordedHash) {
            mismatches.push(
              `${event.id}: escrow deploy tx does not match ${key}`,
            );
          }
          const rejection = new RegExp(
            `## stray_deliver \\(ledger (\\d+)\\) rejected`,
          ).exec(log);
          if (!rejection) {
            mismatches.push(
              `${event.id}: no recorded rejection line in gate_f.log`,
            );
          } else if (Number(rejection[1]) !== event.ledger) {
            mismatches.push(`${event.id}: ledger does not match gate_f.log`);
          }
          if (event.verdict !== null) {
            mismatches.push(
              `${event.id}: simulation rejection must not have a verdict`,
            );
          }
          continue;
        }
        if (event.txHash !== recordedHash) {
          mismatches.push(`${event.id}: tx hash does not match ${key}`);
        }
        const recordedLine = new RegExp(
          `## ${key}\\r?\\n([^\\r\\n]+)`,
        ).exec(log)?.[1];
        if (!recordedLine) {
          mismatches.push(
            `${event.id}: no recorded result line for ${key}`,
          );
          continue;
        }
        const parsed = /^(.*), tx ([0-9a-f]{64}), ledger (\d+)$/.exec(
          recordedLine.trim(),
        );
        if (!parsed) {
          mismatches.push(`${event.id}: unexpected recorded result line`);
          continue;
        }
        const [, recordedResult, loggedHash, loggedLedger] = parsed;
        if (loggedHash !== recordedHash) {
          mismatches.push(
            `${event.id}: gate_f.log hash does not match gate_f.txs ${key}`,
          );
        }
        if (recordedResult.split(",")[0] !== event.verdict) {
          mismatches.push(`${event.id}: verdict does not match gate_f.log`);
        }
        if (Number(loggedLedger) !== event.ledger) {
          mismatches.push(`${event.id}: ledger does not match gate_f.log`);
        }
        if (approveAmountByEscrow.get(event.escrow) !== view.run.shares.toString()) {
          mismatches.push(
            `${event.id}: approved amount does not match recorded shares`,
          );
        }
      }
      return mismatches;
    };

    const history = parseTitleHistory(raw);
    expect(provenanceMismatches(history)).toEqual([]);

    const swappedRaw = JSON.parse(JSON.stringify(raw)) as {
      events: Array<Record<string, unknown>>;
    };
    const first = swappedRaw.events.find(
      (event) => event.id === "case5-delivered",
    );
    const second = swappedRaw.events.find(
      (event) => event.id === "case1-underwriter-side",
    );
    if (!first || !second) {
      throw new Error("recorded fixture is missing swap targets");
    }
    const firstHash = first.txHash;
    first.txHash = second.txHash;
    second.txHash = firstHash;
    const swapped = parseTitleHistory(swappedRaw);
    expect(swapped.loaded).toBe(true);
    expect(provenanceMismatches(swapped)).toEqual(
      expect.arrayContaining([
        "case5-delivered: tx hash does not match case5_deliver",
        "case1-underwriter-side: tx hash does not match case1_deliver",
      ]),
    );
  });
});

describe("desk administrator signing restriction", () => {
  it("accepts only the recorded desk administrator", () => {
    expect(deskAdminBlockReason(DESK_ADMIN, DESK_ADMIN)).toBeNull();
    expect(deskAdminBlockReason(OTHER, DESK_ADMIN)).toContain(
      "Only the desk administrator",
    );
    expect(deskAdminBlockReason(null, DESK_ADMIN)).toContain(
      "Only the desk administrator",
    );
    expect(deskAdminBlockReason(DESK_ADMIN, undefined)).toContain(
      "does not record titleAdmin",
    );
  });
});

describe("title readiness report", () => {
  it("reports a ready escrow when shares, liabilities, capacity, allowance and authorization all pass", () => {
    const report = buildTitleReadiness(inputs());
    expect(report.status).toBe("ready");
    expect(readinessLabel(report.status)).toBe("Ready at this observation");
    expect(report.availableSellerShares).toBe(SHARES);
    expect(report.receiverCapacity).toBe(922_337_203_685n * ONE);
    expect(report.checks.every((item) => item.status === "ok")).toBe(true);
  });

  it("blocks Gate F case 1: resting sell offer locks every seller share", () => {
    const report = buildTitleReadiness(
      inputs({
        sellerTrustlineInfo: trustline({ sellingLiabilities: SHARES }),
      }),
    );
    expect(report.status).toBe("blocked");
    expect(report.availableSellerShares).toBe(0n);
    expect(check(report, "seller-shares")?.status).toBe("blocked");
    expect(check(report, "exchange-liabilities")?.status).toBe("blocked");
    expect(check(report, "exchange-liabilities")?.detail).toContain(
      "resting SDEX sell offer",
    );
    expect(check(report, "receiver-capacity")?.status).toBe("ok");
  });

  it("blocks Gate F case 2: recipient trustline limit is below the delivery", () => {
    const report = buildTitleReadiness(
      inputs({
        recipientTrustlineInfo: trustline({ balance: 0n, limit: 500n * ONE }),
      }),
    );
    expect(report.status).toBe("blocked");
    expect(report.availableSellerShares).toBe(SHARES);
    expect(report.receiverCapacity).toBe(500n * ONE);
    expect(check(report, "seller-shares")?.status).toBe("ok");
    expect(check(report, "receiver-capacity")?.status).toBe("blocked");
    expect(check(report, "receiver-authorization")?.status).toBe("ok");
  });

  it("blocks Gate F case 3: recipient has no trustline", () => {
    const report = buildTitleReadiness(
      inputs({
        recipientTrustline: false,
        recipientAuthorized: null,
        recipientTrustlineInfo: null,
      }),
    );
    expect(report.status).toBe("blocked");
    expect(check(report, "receiver-authorization")?.status).toBe("blocked");
    expect(check(report, "receiver-authorization")?.value).toBe("no trustline");
    expect(check(report, "receiver-capacity")?.status).toBe("blocked");
  });

  it("blocks a revoked or expired allowance", () => {
    const report = buildTitleReadiness(inputs({ allowance: 0n }));
    expect(report.status).toBe("blocked");
    expect(check(report, "allowance")?.status).toBe("blocked");
    expect(check(report, "allowance")?.detail).toContain("reads as 0");
  });

  it("blocks deauthorized accounts and leaves unreadable inputs unknown", () => {
    const deauthorized = buildTitleReadiness(
      inputs({ sellerAuthorized: false }),
    );
    expect(check(deauthorized, "seller-authorization")?.status).toBe("blocked");

    const horizonDown = buildTitleReadiness(
      inputs({
        sellerTrustlineInfo: null,
        recipientTrustlineInfo: null,
        horizonError: "Horizon returned HTTP 503",
      }),
    );
    expect(horizonDown.status).toBe("unknown");
    expect(check(horizonDown, "seller-shares")?.status).toBe("unknown");
    expect(check(horizonDown, "exchange-liabilities")?.status).toBe("unknown");
    expect(check(horizonDown, "receiver-capacity")?.status).toBe("unknown");
    expect(horizonDown.availableSellerShares).toBeNull();
  });

  it("computes available shares and capacity without going negative", () => {
    expect(
      availableSellerShares(trustline({ balance: 10n, sellingLiabilities: 20n })),
    ).toBe(0n);
    expect(
      receiverCapacity(
        trustline({ balance: 8n, limit: 10n, buyingLiabilities: 5n }),
      ),
    ).toBe(0n);
    expect(availableSellerShares(null)).toBeNull();
    expect(receiverCapacity(null)).toBeNull();
  });

  it("requires a Delivered simulation and maps failures honestly", () => {
    const inconclusive = buildTitleReadiness(
      inputs({
        simulated: {
          verdict: { tag: "Inconclusive", values: undefined },
          pull: { tag: "Contract", values: [9003] },
          probe: { tag: "NotRun", values: undefined },
        } as Delivery,
      }),
    );
    expect(
      inconclusive.checks
        .filter((item) => item.id !== "simulated-delivery")
        .every((item) => item.status === "ok"),
    ).toBe(true);
    expect(inconclusive.status).toBe("unknown");
    expect(readinessLabel(inconclusive.status)).toBe(
      "Unknown at this observation",
    );
    expect(check(inconclusive, "simulated-delivery")?.status).toBe("unknown");
    expect(check(inconclusive, "simulated-delivery")?.value).toBe(
      "Inconclusive",
    );

    const failed = buildTitleReadiness(
      inputs({
        simulated: {
          verdict: { tag: "BorrowerSide", values: undefined },
          pull: { tag: "Contract", values: [13] },
          probe: { tag: "Contract", values: [9001] },
        } as Delivery,
      }),
    );
    expect(failed.status).toBe("blocked");
    expect(check(failed, "simulated-delivery")?.status).toBe("blocked");
    expect(check(failed, "simulated-delivery")?.value).toBe("BorrowerSide");

    const unavailable = buildTitleReadiness(
      inputs({
        simulated: null,
        simulationError: "TitleDesk is not in this deployment file.",
      }),
    );
    expect(unavailable.status).toBe("unknown");
    expect(check(unavailable, "simulated-delivery")?.status).toBe("unknown");
    expect(check(unavailable, "simulated-delivery")?.value).toBe(
      "unavailable",
    );
  });

  it("keeps incomplete Horizon reads unknown instead of reporting a missing trustline", () => {
    const report = buildTitleReadiness(
      inputs({
        sellerTrustline: null,
        sellerTrustlineInfo: null,
        recipientTrustline: null,
        recipientAuthorized: null,
        recipientTrustlineInfo: null,
        horizonError: "Horizon account response has no balances array",
      }),
    );
    expect(report.status).toBe("unknown");
    expect(check(report, "receiver-authorization")?.status).toBe("unknown");
    expect(check(report, "receiver-authorization")?.value).toBe("unknown");
    expect(check(report, "receiver-capacity")?.status).toBe("unknown");
  });

  it("reports issuer redemption when the recipient is the asset issuer", () => {
    const report = buildTitleReadiness(
      inputs({
        recipient: ASSET_ISSUER,
        recipientTrustline: false,
        recipientAuthorized: null,
        recipientTrustlineInfo: null,
      }),
    );
    expect(report.status).toBe("ready");
    expect(check(report, "receiver-authorization")?.status).toBe("ok");
    expect(check(report, "receiver-authorization")?.value).toBe(
      "issuer redemption",
    );
    expect(check(report, "receiver-capacity")?.status).toBe("ok");
    expect(check(report, "receiver-capacity")?.value).toBe("not applicable");
    expect(report.simulated).not.toBeNull();
    expect(check(report, "simulated-delivery")?.value).toBe("Delivered");
  });

  it("leaves an unavailable observation ledger unknown", () => {
    const report = buildTitleReadiness(inputs({ observationLedger: null }));
    expect(report.observationLedger).toBeNull();
    expect(observationLedgerLabel(null)).toBe("observation ledger unknown");
    expect(observationLedgerLabel(6322174)).toBe("observation ledger 6,322,174");
  });
});
