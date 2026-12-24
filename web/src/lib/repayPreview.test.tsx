import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BorrowerPanel } from "../components/panels/BorrowerPanel";
import { SettleCard } from "../components/panels/SettleCard";
import type { ConsoleContext } from "../components/types";
import type { LoanSnapshot, MarketSnapshot } from "./chain";
import type { Deployment } from "./deployment";
import { STROOPS_PER_UNIT } from "./format";
import { ROLES } from "./roles";

const ADDRESS = "GDDGZWMC5C5BZ7C2W4QK7V5M4V5H5RD4F6E6K6Y5W4M3X2Q2V4J7A5B4C3D";
const CONTRACT = "CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU";
const ESCROW = "CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO";

const DEPLOYMENT: Deployment = {
  network: "local",
  rpcUrl: "http://127.0.0.1:9/rpc",
  networkPassphrase: "Standalone Network ; February 2017",
  friendbotUrl: "http://127.0.0.1:9/friendbot",
  contracts: {
    pool: CONTRACT,
    cover: CONTRACT,
    note: CONTRACT,
    gated: CONTRACT,
    usdc: CONTRACT,
  },
  loans: [],
  titleEscrows: [],
};

const ONE = STROOPS_PER_UNIT;

function reserve(asset: string) {
  return {
    asset,
    config: {
      index: asset === DEPLOYMENT.contracts.usdc ? 0 : 2,
      decimals: 7,
      enabled: true,
      c_factor: 9_000_000,
      l_factor: 0,
      util: 0,
      max_util: 1,
      r_base: 100_000,
      r_one: 500_000,
      r_two: 5_000_000,
      r_three: 15_000_000,
      reactivity: 20,
      supply_cap: 170141183460469231731687303715884105727n,
    },
    data: {
      b_rate: 1_000_000_000_000n,
      d_rate: 1_000_000_000_000n,
      b_supply: 0n,
      d_supply: 0n,
      backstop_credit: 0n,
      ir_mod: 0n,
      last_time: 0n,
    },
    scalar: 10_000_000n,
  };
}

const MARKET: MarketSnapshot = {
  ledger: 100,
  ledgerTime: 1_700_000_000,
  pooledNotes: 500n * ONE,
  pooledGated: 1_000n * ONE,
  pendingNotes: 0n,
  secondsPerLedger: 5,
  poolStatus: 0,
  noteReserve: reserve(DEPLOYMENT.contracts.note),
  usdcReserve: reserve(DEPLOYMENT.contracts.usdc),
  gatedAdmin: null,
  coverAuthorized: true,
  poolAdmin: null,
  governorNote: DEPLOYMENT.contracts.note,
  governorCash: DEPLOYMENT.contracts.usdc,
  coverConfig: {
    pool: DEPLOYMENT.contracts.pool,
    gated: DEPLOYMENT.contracts.gated,
    note: DEPLOYMENT.contracts.note,
    cash: DEPLOYMENT.contracts.usdc,
    governor: CONTRACT,
  },
};

// Withdrawable NOTE (500) exceeds the recorded outstanding NOTE (400), so the
// burn and backing amounts cannot be established from this snapshot.
const LOAN: LoanSnapshot = {
  escrow: ESCROW,
  loan: {
    borrowed: 0n,
    borrower: ADDRESS,
    buyer: ADDRESS,
    cash: DEPLOYMENT.contracts.usdc,
    collateral_amount: 500n * ONE,
    cover: DEPLOYMENT.contracts.cover,
    gated: DEPLOYMENT.contracts.gated,
    maturity: 1_800_000_000n,
    note: DEPLOYMENT.contracts.note,
    pool: DEPLOYMENT.contracts.pool,
    reserve: 20n * ONE,
    status: 1,
  },
  status: "Open",
  debt: 0n,
  noteCollateral: 500n * ONE,
  noteCollateralRaw: 500n * ONE,
  noteBacking: 500n * ONE,
  gatedHeld: 1_000n * ONE,
  borrowerGated: 0n,
  usdcCash: 0n,
  noteHeld: 0n,
  outstanding: 400n * ONE,
  claimableGated: 0n,
  gatedAuthorized: true,
  auction: null,
  auctionState: "absent",
};

const SETTLE_LOAN: LoanSnapshot = {
  ...LOAN,
  debt: 10n * ONE,
  usdcCash: 0n,
};

function context(
  overrides: {
    loan?: LoanSnapshot;
    signerUsdc?: bigint | null;
    active?: boolean;
    market?: MarketSnapshot;
  } = {},
): ConsoleContext {
  const signer = {
    address: ADDRESS,
    gated: 1_000n * ONE,
    usdc: overrides.signerUsdc === undefined ? 20n * ONE : overrides.signerUsdc,
    note: 0n,
    gatedAuthorized: true,
    blendDebt: 0n,
    noteCollateralRaw: 0n,
    noteCollateral: 0n,
    redeemRequest: null,
    xlmFunded: true,
    gatedTrustline: true,
    usdcTrustline: true,
    noteTrustline: true,
  };
  const activeSigner = overrides.active
    ? ({ address: ADDRESS } as unknown as ConsoleContext["wallet"]["activeSigner"])
    : null;
  return {
    deployment: DEPLOYMENT,
    market: overrides.market ?? MARKET,
    loanRefs: [{ escrow: ESCROW }],
    selectedEscrow: ESCROW,
    selectedLoan: overrides.loan ?? LOAN,
    wallet: {
      slots: {},
      activeRole: "borrower",
      setActiveRole: () => {},
      signersByRole: Object.fromEntries(
        ROLES.map((role) => [role, null]),
      ) as ConsoleContext["wallet"]["signersByRole"],
      activeSigner,
      freighterStatus: {
        address: null,
        networkPassphrase: null,
        network: null,
        error: null,
      },
      activeSignerIssue: null,
      issueForRole: () => null,
      slotsError: null,
      generateLocalKey: () => ({ ok: true }),
      importSecret: () => ({ ok: true }),
      connectFreighter: async () => ({ ok: true }),
      clearSigner: () => ({ ok: true }),
      resolveSigner: () => null,
    },
    actionCtx: overrides.active
      ? ({ deployment: DEPLOYMENT, signer: activeSigner } as ConsoleContext["actionCtx"])
      : null,
    signerSnapshot: signer,
    signerError: null,
    performAction: async () => null,
    pendingKey: null,
    ledgerTime: 1_700_000_000,
    receipts: [],
  };
}

describe("unknown zero-debt residual collateral previews", () => {
  it("renders the qualitative borrower explanation before any unknown figures", () => {
    const rendered = renderToStaticMarkup(
      createElement(BorrowerPanel, { ctx: context() }),
    );
    expect(rendered).toContain(
      "the burn and backing amounts cannot be established from this snapshot",
    );
    expect(rendered).toContain("On repay the escrow takes a refundable max");
    expect(rendered).not.toContain("withdraws and burns 500.00 NOTE");
    expect(rendered).not.toContain("left with a bidder needs 0.00 GATED");
  });

  it("renders the qualitative settlement explanation before any unknown figures", () => {
    const rendered = renderToStaticMarkup(
      createElement(SettleCard, { ctx: context() }),
    );
    expect(rendered).toContain(
      "the burn and backing amounts cannot be established from this snapshot",
    );
    expect(rendered).toContain("Settle withdraws and burns the NOTE it can establish");
    expect(rendered).toContain("for the borrower&#x27;s withdrawal");
    expect(rendered).not.toContain("burns 500.00 NOTE, reserves 0.00 GATED");
    expect(rendered).not.toContain("no debt and no collateral");
  });

  it("blocks settle signing when the caller holds less than the whole max top-up", () => {
    const rendered = renderToStaticMarkup(
      createElement(SettleCard, {
        ctx: context({ loan: SETTLE_LOAN, signerUsdc: 1n * ONE, active: true }),
      }),
    );
    expect(rendered).toContain("below the whole max top-up");
    expect(rendered).toContain("the unused part comes back");
    expect(rendered).toMatch(/<button[^>]*disabled[^>]*>Settle loan<\/button>/);
  });

  it("allows settle signing when the caller holds the whole max top-up and explains the refund", () => {
    const rendered = renderToStaticMarkup(
      createElement(SettleCard, {
        ctx: context({ loan: SETTLE_LOAN, signerUsdc: 20n * ONE, active: true }),
      }),
    );
    expect(rendered).toContain("pulls the whole max top-up");
    expect(rendered).toContain("the unused part comes back");
    expect(rendered).not.toContain("below the whole max top-up");
    expect(rendered).not.toMatch(/<button[^>]*disabled[^>]*>Settle loan<\/button>/);
  });

  it("explains that settle pulls the whole max top-up and refunds the unused part without an auction estimate", () => {
    const rendered = renderToStaticMarkup(
      createElement(SettleCard, {
        ctx: context({
          loan: { ...SETTLE_LOAN, auctionState: "unknown" },
          active: true,
        }),
      }),
    );
    expect(rendered).toContain(
      "the contract pulls that whole amount first and refunds the unused part after the call",
    );
    expect(rendered).not.toContain("caps its pull at this amount");
  });

  it("explains the whole max top-up pull and refund on the cover-fill path", () => {
    const coverFillLoan: LoanSnapshot = {
      ...SETTLE_LOAN,
      noteCollateralRaw: 100n * ONE,
      noteBacking: 100n * ONE,
      debt: 20n * ONE,
      usdcCash: 0n,
      auctionState: "present",
      auction: {
        block: 100,
        bid: [{ asset: MARKET.usdcReserve.asset, amount: 10n * ONE }],
        lot: [{ asset: MARKET.noteReserve.asset, amount: 100n * ONE }],
        usdcDRate: 1_000_000_000_000n,
        noteBRate: 1_000_000_000_000n,
      },
    };
    const rendered = renderToStaticMarkup(
      createElement(SettleCard, {
        ctx: context({
          loan: coverFillLoan,
          market: { ...MARKET, ledger: 300 },
          active: true,
        }),
      }),
    );
    expect(rendered).toContain(
      "whole max top-up is pulled before the fill and any unused part is refunded after it",
    );
    expect(rendered).not.toContain(
      "top-up covers any bid above that and is pulled before the fill",
    );
  });
});
