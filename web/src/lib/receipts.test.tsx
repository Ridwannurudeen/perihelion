import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReceiptCard, ReceiptFeed } from "../components/Receipts";
import type { Deployment } from "./deployment";
import { NetworkProvider } from "./network";
import { applyTransactionCheck } from "./perform";
import type { ActionReceipt } from "./types";

const HASH = "b".repeat(64);
const DEPLOYMENT: Deployment = {
  network: "local",
  rpcUrl: "http://127.0.0.1:9/soroban/rpc",
  networkPassphrase: "Standalone Network ; February 2017",
  friendbotUrl: "http://127.0.0.1:9/friendbot",
  contracts: {
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
    cover: "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAKXJRRAJ5MMQKTBW5ZJY3ICX",
    note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
    usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
  },
  loans: [],
  titleEscrows: [],
};

function wrapped(
  child: ReturnType<typeof createElement>,
  deployment: Deployment = DEPLOYMENT,
): string {
  return renderToStaticMarkup(
    createElement(NetworkProvider, { deployment, children: child }),
  );
}

describe("receipt expiry presentation", () => {
  it("renders an expired transaction retaining its hash without an on-chain failure label", () => {
    const pending: ActionReceipt = {
      id: "expired-loan",
      time: 1_700_000_000_000,
      role: "buyer",
      action: "Open loan (cover.open_loan)",
      actionKey: "open-loan:borrower:100:200|GBUYER7",
      status: "unknown",
      ok: false,
      summary: "Waiting for confirmation.",
      txHash: HASH,
      validFrom: 0,
      validUntil: 150,
      network: "local",
      scope: "local.cover.pool",
    };
    const expired = applyTransactionCheck(
      pending,
      { status: "failed", ledger: null, response: null, expired: true },
      null,
    );
    expect(expired.status).toBe("expired");
    expect(expired.txHash).toBe(HASH);

    const card = wrapped(createElement(ReceiptCard, { receipt: expired }));
    expect(card).toContain("Expired before inclusion");
    expect(card).not.toContain("Failed on chain");
    expect(card).toContain(HASH);

    const feed = wrapped(
      createElement(ReceiptFeed, { receipts: [expired] }),
    );
    expect(feed).toContain("Expired before inclusion");
    expect(feed).not.toContain("Failed on chain");
    expect(feed).toContain(HASH);

    const failed = applyTransactionCheck(
      pending,
      { status: "failed", ledger: 42, response: null },
      null,
    );
    const failedCard = wrapped(createElement(ReceiptCard, { receipt: failed }));
    expect(failedCard).toContain("Failed on chain");
    expect(failedCard).not.toContain("Expired before inclusion");
  });

  it("uses preview wording in the action ledger empty state and proper network casing", () => {
    const preview = wrapped(
      createElement(ReceiptFeed, { receipts: [], preview: true }),
    );
    expect(preview).toContain(
      "Signing opens when the covered market deploys after the 26 Dec reserve unlock. Receipts will appear here.",
    );
    expect(preview).not.toContain("Use a role console");
    expect(preview).toContain(
      "Stored in this browser for this Local network deployment.",
    );

    const consoleMode = wrapped(createElement(ReceiptFeed, { receipts: [] }));
    expect(consoleMode).toContain(
      "No actions yet in this deployment. Use a role console and the receipt will appear here.",
    );
    expect(consoleMode).not.toContain(
      "Signing opens when the covered market deploys",
    );
  });

  it("says the testnet is not answering instead of claiming the market is undeployed", () => {
    const unavailable = wrapped(
      createElement(ReceiptFeed, {
        receipts: [],
        preview: true,
        unavailable: true,
      }),
      { ...DEPLOYMENT, network: "testnet" },
    );
    expect(unavailable).toContain(
      "Testnet is not answering. Nothing was signed or sent.",
    );
    expect(unavailable).not.toContain("Signing opens");
    expect(unavailable).not.toContain("deploys after the 26 Dec");
  });
});
