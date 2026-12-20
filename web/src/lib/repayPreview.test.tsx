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

function context(): ConsoleContext {
  const signer = {
    address: ADDRESS,
    gated: 1_000n * ONE,
    usdc: 20n * ONE,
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
  return {
    deployment: DEPLOYMENT,
    market: MARKET,
    loanRefs: [{ escrow: ESCROW }],
    selectedEscrow: ESCROW,
    selectedLoan: LOAN,
    wallet: {
      slots: {},
      activeRole: "borrower",
      setActiveRole: () => {},
      signersByRole: Object.fromEntries(
        ROLES.map((role) => [role, null]),
      ) as ConsoleContext["wallet"]["signersByRole"],
      activeSigner: null,
      freighterStatus: {
        address: null,
        networkPassphrase: null,
        network: null,
        error: null,
      },
      activeSignerIssue: null,
      issueForRole: () => null,
      slotsError: null,
      generateLocalKey: () => {},
      importSecret: () => ({ ok: true }),
      connectFreighter: async () => ({ ok: true }),
      clearSigner: () => {},
      resolveSigner: () => null,
    },
    actionCtx: null,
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
    expect(rendered).not.toContain("orphaned NOTE needs 0.00 GATED");
  });

  it("renders the qualitative settlement explanation before any unknown figures", () => {
    const rendered = renderToStaticMarkup(
      createElement(SettleCard, { ctx: context() }),
    );
    expect(rendered).toContain(
      "the burn and backing amounts cannot be established from this snapshot",
    );
    expect(rendered).toContain("Settle withdraws and burns the NOTE it can establish");
    expect(rendered).not.toContain("burns 500.00 NOTE, reserves 0.00 GATED");
  });
});
