import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EXTENSION_ROLE_CONFLICT_MESSAGE } from "../../lib/actions";
import { BuyerPanel } from "./BuyerPanel";
import { BorrowerPanel } from "./BorrowerPanel";
import type { ConsoleContext } from "../types";
import type { FullSigner } from "../../lib/wallet";
import type { WalletApi } from "../../lib/useWallet";

const PASSPHRASE = "Standalone Network ; February 2017";
const BUYER = "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU";
const BORROWER = "GB7EDQHCMYZ2UTKU7MM5YOWAMP2FWRBXHO4FXXSRNKY6JTYTNC3EC3PZ";
const ESCROW = "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX";

function signer(address: string, kind: "local" | "freighter"): FullSigner {
  return {
    address,
    networkPassphrase: PASSPHRASE,
    kind,
    signTransaction: async (xdr) => ({ signedTxXdr: xdr, signerAddress: address }),
    signAuthEntry: async () => ({ signedAuthEntry: "", signerAddress: address }),
  };
}

function context(input: {
  role: "buyer" | "borrower";
  active: FullSigner;
  other: FullSigner | null;
  withFundedLoan?: boolean;
  loanStatus?: "Funded" | "Open" | "Settled";
}): ConsoleContext {
  const signersByRole = {
    borrower: input.role === "borrower" ? input.active : input.other,
    buyer: input.role === "buyer" ? input.active : input.other,
    issuer: null,
    liquidator: null,
    stranger: null,
  };
  const wallet = {
    activeRole: input.role,
    activeSigner: input.active,
    signersByRole,
    resolveSigner: (address: string) =>
      address === BORROWER
        ? signersByRole.borrower
        : address === BUYER
          ? signersByRole.buyer
          : null,
  } as unknown as WalletApi;
  const deployment = {
    network: "local",
    networkPassphrase: PASSPHRASE,
    contracts: { cover: "CCOVER", pool: "CPOOL", note: "CNOTE", gated: "CGATED", usdc: "CUSDC" },
  };
  const loan = input.withFundedLoan
    ? {
        escrow: ESCROW,
        status: input.loanStatus ?? "Funded",
        loan: {
          borrower: BORROWER,
          buyer: BUYER,
          reserve: 20_0000000n,
          collateral_amount: 20_0000000n,
          maturity: 1_800_000_000n,
        },
        debt: 0n,
        noteCollateral: 0n,
        noteCollateralRaw: 0n,
        noteBacking: 0n,
        gatedHeld: 0n,
        borrowerGated: 0n,
        usdcCash: 0n,
        noteHeld: 0n,
        outstanding: 0n,
        claimableGated: 0n,
        gatedAuthorized: true,
        auction: null,
        auctionState: "absent",
      }
    : null;
  const market = {
    ledger: 1,
    ledgerTime: 1_799_000_000,
    gatedAdmin: null,
    poolStatus: 0,
    noteReserve: { asset: "CNOTE", data: { d_rate: 1_000_000_000_000n } },
    usdcReserve: { asset: "CUSDC", data: { d_rate: 1_000_000_000_000n } },
  };
  return {
    deployment,
    market,
    loanRefs: [],
    selectedEscrow: input.withFundedLoan ? ESCROW : null,
    selectedLoan: loan,
    wallet,
    actionCtx: {
      deployment,
      signer: input.active,
      resolveSigner: wallet.resolveSigner,
    },
    signerSnapshot: null,
    signerError: null,
    performAction: async () => null,
    pendingKey: null,
    ledgerTime: 1_799_000_000,
    receipts: [],
    readiness: null,
  } as unknown as ConsoleContext;
}

function buttonTag(html: string, label: string): string {
  const tag = html.match(new RegExp(`<button[^>]*>(?=${label}</button>)`))?.[0];
  if (!tag) throw new Error(`No "${label}" button was rendered.`);
  return tag;
}

describe("two extension roles guard", () => {
  it("shows the shared guidance in both panels and disables the action", () => {
    const buyerActive = signer(BUYER, "freighter");
    const buyerCtx = context({
      role: "buyer",
      active: buyerActive,
      other: signer(BORROWER, "freighter"),
    });
    const buyerHtml = renderToStaticMarkup(
      createElement(BuyerPanel, { ctx: buyerCtx, onLoanOpened: () => undefined }),
    );
    expect(buyerHtml).toContain(EXTENSION_ROLE_CONFLICT_MESSAGE);
    expect(buttonTag(buyerHtml, "Borrower approves terms")).toContain('disabled=""');
    const localBorrowerHtml = renderToStaticMarkup(
      createElement(BuyerPanel, {
        ctx: context({
          role: "buyer",
          active: buyerActive,
          other: signer(BORROWER, "local"),
        }),
        onLoanOpened: () => undefined,
      }),
    );
    expect(buttonTag(localBorrowerHtml, "Borrower approves terms")).not.toContain(
      'disabled=""',
    );

    const borrowerActive = signer(BORROWER, "freighter");
    const borrowerCtx = context({
      role: "borrower",
      active: borrowerActive,
      other: signer(BUYER, "freighter"),
      withFundedLoan: true,
    });
    const borrowerHtml = renderToStaticMarkup(
      createElement(BorrowerPanel, { ctx: borrowerCtx }),
    );
    expect(borrowerHtml).toContain(EXTENSION_ROLE_CONFLICT_MESSAGE);
    expect(buttonTag(borrowerHtml, "Open loan")).toContain('disabled=""');
  });

  it("disables borrower open without the buyer key and names the buyer who will sign", () => {
    const borrowerActive = signer(BORROWER, "local");
    const missing = renderToStaticMarkup(
      createElement(BorrowerPanel, {
        ctx: context({ role: "borrower", active: borrowerActive, other: null, withFundedLoan: true }),
      }),
    );
    expect(missing).toContain(
      "The buyer must co-sign this draw. This browser does not hold the buyer key; set it on the Buyer role.",
    );
    expect(buttonTag(missing, "Open loan")).toContain('disabled=""');

    const held = renderToStaticMarkup(
      createElement(BorrowerPanel, {
        ctx: context({
          role: "borrower",
          active: borrowerActive,
          other: signer(BUYER, "local"),
          withFundedLoan: true,
        }),
      }),
    );
    expect(held).toContain(
      `The buyer ${BUYER} will sign this exact draw with this click.`,
    );
    expect(buttonTag(held, "Open loan")).not.toContain('disabled=""');
  });

  it.each(["Open", "Settled"] as const)(
    "does not ask for the buyer's draw signature on a loan that is already %s",
    (loanStatus) => {
      for (const [active, other] of [
        [signer(BORROWER, "local"), null],
        [signer(BORROWER, "local"), signer(BUYER, "local")],
        [signer(BORROWER, "freighter"), signer(BUYER, "freighter")],
      ] as const) {
        const html = renderToStaticMarkup(
          createElement(BorrowerPanel, {
            ctx: context({ role: "borrower", active, other, withFundedLoan: true, loanStatus }),
          }),
        );
        expect(html).not.toContain("Buyer co-signature needed");
        expect(html).not.toContain("will sign this exact draw");
        expect(html).not.toContain(EXTENSION_ROLE_CONFLICT_MESSAGE);
      }
    },
  );
});
