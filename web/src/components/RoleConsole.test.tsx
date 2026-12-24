import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ParticipantChecklist } from "./ParticipantChecklist";
import { RoleConsole } from "./RoleConsole";
import { RolesIntro } from "./RolesIntro";
import { strangerTries } from "../lib/stranger-tries";
import { StrangerAnswers, StrangerTry } from "./StrangerTry";
import type { ConsoleContext } from "./types";
import type { Deployment } from "../lib/deployment";
import { NetworkProvider } from "../lib/network";
import { ROLES, type Role } from "../lib/roles";
import type { FullSigner } from "../lib/wallet";
import type { WalletApi } from "../lib/useWallet";
import type { MarketSnapshot } from "../lib/chain";

const PASSPHRASE = "Test SDF Network ; September 2015";
const ADDRESS = "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU";
const FOLD_NOTE =
  "Set an account for this role first, then use its actions. Open to see them all.";

const DEPLOYMENT: Deployment = {
  network: "testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: PASSPHRASE,
  friendbotUrl: "https://friendbot.stellar.org",
  contracts: {
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
    cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
    note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
    usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
    governor: "CAV65UVWOSUBTY3FOKTKTZD3AJ3XYCQXPCV32WRUSMILME3OVN3HV6OS",
    oracle: "CDXAJLARN654GDOULJBIDXNSCPJRCWW2JNMKUA6R5WQUSMI74O2ID22B",
  },
  loans: [],
  titleEscrows: [],
};

const MARKET = {
  ledger: 100,
  ledgerTime: 1_799_000_000,
  gatedAdmin: null,
  poolStatus: 0,
  coverAuthorized: true,
  coverConfig: null,
  poolAdmin: null,
  governorNote: null,
  governorCash: null,
  oracleDecimals: 14,
  pooledGated: 0n,
  pooledNotes: 0n,
  pendingNotes: 0n,
  usdcReserve: {
    asset: DEPLOYMENT.contracts.usdc,
    config: { index: 0 },
    data: { d_rate: 1_000_000_000_000n },
  },
  noteReserve: {
    asset: DEPLOYMENT.contracts.note,
    config: { index: 1, l_factor: 0 },
    data: { b_rate: 1_000_000_000_000n },
  },
} as unknown as MarketSnapshot;

const ACTIONS: Record<Role, string[]> = {
  borrower: ["Open the loan", "Repay loan", "Settle loan", "Move leftover loan receipts to the pool"],
  buyer: ["Open a covered loan", "Cancel or claim", "Settle loan"],
  issuer: [
    "Authorize accounts on GATED",
    "Cover on GATED",
    "Selected loan escrow on GATED",
    "Another address",
    "Issue GATED",
  ],
  liquidator: [
    "Fill the auction",
    "Repay debt &amp; withdraw NOTE",
    "Register as a redeemer",
    "Request redemption",
  ],
  stranger: ["Take the shares", "Redeem against an open loan", "Borrow loan receipts from Blend"],
};

function signer(kind: "local" | "freighter"): FullSigner {
  return {
    address: ADDRESS,
    networkPassphrase: PASSPHRASE,
    kind,
    signTransaction: async (xdr) => ({ signedTxXdr: xdr, signerAddress: ADDRESS }),
    signAuthEntry: async () => ({ signedAuthEntry: "", signerAddress: ADDRESS }),
  };
}

function wallet(role: Role, active: FullSigner | null): WalletApi {
  return {
    slots: {},
    slotsError: null,
    activeRole: role,
    setActiveRole: () => undefined,
    signersByRole: {
      borrower: null,
      buyer: null,
      issuer: null,
      liquidator: null,
      stranger: null,
    },
    activeSigner: active,
    freighterStatus: {
      address: null,
      networkPassphrase: null,
      network: null,
      error: null,
    },
    activeSignerIssue: null,
    issueForRole: () => null,
    generateLocalKey: () => ({ ok: true }),
    importSecret: () => ({ ok: true }),
    connectFreighter: async () => ({ ok: true }),
    clearSigner: () => ({ ok: true }),
    resolveSigner: () => null,
  };
}

function context(role: Role, active: FullSigner | null): ConsoleContext {
  return {
    deployment: DEPLOYMENT,
    market: MARKET,
    loanRefs: [],
    selectedEscrow: null,
    selectedLoan: null,
    wallet: wallet(role, active),
    actionCtx: active
      ? {
          deployment: DEPLOYMENT,
          signer: active,
          resolveSigner: () => null,
        }
      : null,
    signerSnapshot: null,
    signerError: null,
    performAction: async () => null,
    pendingKey: null,
    ledgerTime: 1_799_000_000,
    receipts: [],
    readiness: null,
  } as unknown as ConsoleContext;
}

function render(
  role: Role,
  active: FullSigner | null,
  loan: { escrow: string; name: string } | null = null,
): string {
  return renderToStaticMarkup(
    createElement(NetworkProvider, {
      deployment: DEPLOYMENT,
      children: createElement(RoleConsole, {
        ctx: { ...context(role, active), selectedEscrow: loan?.escrow ?? null },
        loanName: loan?.name ?? null,
        latestReceipt: null,
        onLoanOpened: () => undefined,
      }),
    }),
  );
}

describe("the console for a first visitor", () => {
  it.each(ROLES)(
    "folds %s actions into one line and keeps every action in the folded details",
    (role) => {
      const html = render(role, null);
      expect(html.split(FOLD_NOTE).length - 1).toBe(1);
      expect(html).toContain('<details class="console-more">');
      expect(html).toContain("Generate local key");
      expect(html).toContain("Use Varial");
      expect(html).toContain("Import key");
      const foldStart = html.indexOf('<details class="console-more">');
      const beforeFold = html.slice(0, foldStart);
      expect(beforeFold).not.toContain("<form");
      for (const action of ACTIONS[role]) {
        expect(html).toContain(action);
        expect(beforeFold).not.toContain(action);
      }
    },
  );

  it("keeps the actions folded without a signer when a loan is selected", () => {
    const html = render("buyer", null, { escrow: "CLOAN", name: "Frozen loan" });
    expect(html).toContain('<details class="console-more">');
    expect(html).toContain("Actions here apply to the loan selected above");
    expect(html).toContain("<strong>Frozen loan</strong>");
    expect(render("buyer", null)).toContain("No loan with a known address is selected");
  });

  it("counts steps only for a visitor who has an account", () => {
    expect(render("buyer", null)).not.toMatch(/of 9 steps done|\d+\/9/);
    expect(render("buyer", signer("local"))).toMatch(/\d of 9 steps done/);
  });

  it("does not count a stranger's finished loan as the visitor's own steps", () => {
    const steps = (borrower: string, status: "Open" | "Settled") => {
      const ctx = context("borrower", signer("local"));
      ctx.wallet.signersByRole.borrower = signer("local");
      ctx.selectedLoan = {
        status,
        gatedAuthorized: true,
        claimableGated: 0n,
        usdcCash: 0n,
        borrowerGated: 0n,
        loan: { borrower, buyer: "GBUYER", borrowed: 1n, collateral_amount: 1n },
      } as unknown as ConsoleContext["selectedLoan"];
      const html = renderToStaticMarkup(createElement(ParticipantChecklist, { ctx }));
      return html.match(/(\d) of 9 steps done/)![1];
    };
    expect(steps("GSOMEONEELSE", "Settled")).toBe("1");
    expect(steps(ADDRESS, "Settled")).toBe("6");
    expect(steps("GSOMEONEELSE", "Open")).toBe("5");
  });

  it("does not fold the console once a signer is set", () => {
    const html = render("borrower", signer("local"));
    expect(html).not.toContain('<details class="console-more">');
    expect(html).not.toContain(FOLD_NOTE);
    expect(html).toContain("Open the loan");
  });

  it("says a refused attack stops at the simulation and is never sent", () => {
    const stranger = render("stranger", signer("local"));
    expect(stranger).not.toContain("send the real call");
    expect(stranger).toContain("no transaction is sent");
  });

  it("leaves the steps to run a loan out of the stranger's role", () => {
    for (const active of [null, signer("local")]) {
      expect(render("stranger", active)).not.toContain("Steps to run a loan yourself");
      expect(render("buyer", active)).toContain("Steps to run a loan yourself");
    }
  });

  it("keeps the stranger's error codes and test names in closed details", () => {
    const html = render("stranger", signer("local"));
    const open = html.replace(/<details(?![^>]* open)[\s\S]*?<\/details>/g, "");
    expect(html).toContain("CoverError.NotAuthorized (#7)");
    expect(html).toContain("outsider_fill_cannot_take_note_or_gated");
    expect(open).not.toMatch(/#\d|cannot_|CoverError|PoolError|NoteError/);
    expect(open).toContain("Try to register as redeemer");
    expect(open).toContain("Try to borrow NOTE");
  });

  it("moves contract function names into tooltips instead of visible tags", () => {
    const borrower = render("borrower", signer("local"));
    expect(borrower).toContain('title="escrow.open"');
    expect(borrower).toContain('title="escrow.repay"');
    expect(borrower).not.toContain(">escrow.open<");
    expect(borrower).not.toContain(">escrow.repay<");

    const buyer = render("buyer", signer("local"));
    expect(buyer).toContain('title="cover.open_loan"');
    expect(buyer).not.toContain(">cover.open_loan<");

    const issuer = render("issuer", signer("local"));
    expect(issuer).toContain('title="set_authorized"');
    expect(issuer).toContain('title="mint"');
    expect(issuer).not.toContain(">set_authorized<");
    expect(issuer).not.toContain(">mint<");
  });
});

describe("the introduction to the role actions", () => {
  const intro = (network: "testnet" | "local", strangerTry = true) =>
    renderToStaticMarkup(
      createElement(RolesIntro, {
        network,
        networkLabel: network === "testnet" ? "Stellar Testnet" : "Local network",
        strangerTry,
      }),
    );

  it("tells a new testnet visitor what works at once and what does not", () => {
    const html = intro("testnet");
    expect(html).toContain('<a href="#stranger-try">Start as the Stranger</a>');
    expect(html).toContain("press one button and watch the live contracts refuse. No key needed.");
    expect(html).toContain("a new account does not have");
    expect(intro("testnet", false)).not.toContain("#stranger-try");
  });

  it("does not claim that limit on a local network, where the visitor has the issuer key", () => {
    expect(intro("local")).not.toContain("a new account does not have");
    expect(intro("local")).toContain("Everything uses test money on Local network.");
  });
});

describe("the stranger's button without a key", () => {
  const html = renderToStaticMarkup(
    createElement(StrangerTry, { deployment: DEPLOYMENT, networkLabel: "Stellar Testnet" }),
  );

  it("says what the button does, needs no key and shows no answer before it is pressed", () => {
    expect(html).toContain('id="stranger-try"');
    expect(html).toMatch(/<button[^>]*>Try to take the shares<\/button>/);
    expect(html).toContain("Try to get shares without the issuer&#x27;s approval. Only test calls, no key needed.");
    expect(html).not.toContain("behind these loans");
    expect(html).not.toMatch(/[Rr]efused/);
  });

  it("shows the answers with codes and test names in closed technical details", () => {
    const tries = strangerTries(DEPLOYMENT);
    const shown = renderToStaticMarkup(
      createElement(StrangerAnswers, {
        tries,
        answers: tries.map(() => ({
          status: "refused" as const,
          plain: "No shares for you.",
          code: 13,
          ledger: 42,
        })),
        networkLabel: "Stellar Testnet",
      }),
    ).replace(/<!-- -->/g, "");
    const open = shown.replace(/<details[\s\S]*<\/details>/, "");
    expect(open).toContain("The live contracts refused all three.");
    expect(open).toContain(
      "These were three test calls to the contracts on Stellar Testnet, for a made-up account. Nothing was signed or sent.",
    );
    expect(open).not.toMatch(/#\d|_cannot_/);
    expect(shown).toContain("<summary>Technical details</summary>");
    expect(shown).toContain("unauthorized_outsider_cannot_register_or_withdraw_note");
    expect(shown).toContain("Answer: #13 at ledger 42.");
  });
});
