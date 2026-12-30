/**
 * Real assets on Stellar mainnet, as read from the public ledger and the issuers'
 * own terms. The figures come from scripts/market/*.json; real-assets.test.ts
 * compares them. No issuer here has joined Perihelion or endorsed it.
 */
export type RealAsset = {
  code: string;
  name: string;
  /** Null when the token was not found on the ledger. */
  issuer: string | null;
  verdict: string;
  why: string;
  cashOut: string;
  sources: readonly { label: string; url: string }[];
  controls: string;
  holders: string;
  /** Result files in scripts/market. */
  files: readonly string[];
  blockers: readonly string[];
};

const REDSTONE = "https://www.redstone.finance/research/next-phase-rwa-stellar-2026/";
const ALL_CONTROLS = "The issuer approves each holder, can freeze and can take back.";
const NO_ROUTE = "The ledger showed no way to sell it for USDC on 27 December 2026.";

export const REAL_ASSETS: readonly RealAsset[] = [
  {
    code: "SPX",
    name: "SpaceX bond",
    issuer: "GCYVGZHMNWII6F3JHBPERKFCRSPS7NOMKOCFXDP2QD62ZE3JKF3465FL",
    verdict: "The clearest need we found, but not ready",
    why: "We found no way for a holder to cash out on request before 2029. Its token has the controls our contracts are built for.",
    cashOut: `The bond is due to end on 30 January 2029 and pays in euros, with no regular interest. Its issuer may extend it to 2031 or repay it early. ${NO_ROUTE}`,
    sources: [
      {
        label: "The bond's terms, in German",
        url: "https://de000a4argt1.register.nyala.de/Anleihebedingungen_SpaceX_Token_ISIN_DE000A4ARGT1.pdf",
      },
    ],
    controls: ALL_CONTROLS,
    holders: "101 approved accounts held it on 27 December 2026, and all 101 could sign for themselves. One account held 82%.",
    files: ["holder-scan-spx-2026-12-27.json", "exit-check-2026-12-27.json"],
    blockers: [
      "SpaceX shares have a public price, but we found none for this bond, which pays face value plus 85% of the issuer's gain on its stake.",
      "The borrower would have to repay a short loan from other money, long before the bond pays.",
      "The issuer has to approve our contracts. The terms say the bond can be transferred, but a German register records every transfer, and nobody has confirmed that a contract may hold it. The file we read does not match the fingerprint in the token's own listing.",
      "A buyer has to be willing to hold it until 2029 or later, and would want a larger discount than in our example.",
    ],
  },
  {
    code: "VALTS",
    name: "private credit fund",
    issuer: null,
    verdict: "Slow to cash out, but we cannot check it yet",
    why: "Waiting for the next quarter is the kind of delay a loan can bridge.",
    cashOut: "It expects to let investors cash out once a quarter, within limits, and has no public secondary market.",
    sources: [
      {
        label: "Launch release",
        url: "https://www.crypto-reporter.com/newsfeed/victory-park-capital-and-tradable-launch-valts-tokenizing-access-to-asset-backed-credit-132476/",
      },
    ],
    controls: "Unknown. We did not find its token on the public ledger.",
    holders: "Unknown.",
    files: [],
    blockers: ["We need the token's address before we can say whether our contracts fit it."],
  },
  {
    code: "CRDT",
    name: "WisdomTree private credit fund",
    issuer: "GBWMQUGPPLSC62YPGD5CEHATOQRQMNLNAV2TMEXJ4ZYOTY4TJD6J2P45",
    verdict: "Could fit, but the wait is short",
    why: "The fund pays within days, so a loan bridges very little.",
    cashOut: `Daily liquidity, paid two days after the request. ${NO_ROUTE}`,
    sources: [
      {
        label: "WisdomTree's release",
        url: "https://ir.wisdomtree.com/news-events/press-releases/detail/755/wisdomtree-brings-private-credit-onchain-with-the-launch-of",
      },
    ],
    controls: ALL_CONTROLS,
    holders: "49 approved accounts held it on 27 December 2026, and 48 could sign for themselves. One account held about three quarters.",
    files: ["holder-scan-crdt-2026-12-27.json", "exit-check-2026-12-27.json"],
    blockers: ["The issuer has to approve our contracts.", "Only about 36,000 shares are on Stellar."],
  },
  {
    code: "WTGX",
    name: "WisdomTree money market fund",
    issuer: "GDMBNMFJ3TRFLASJ6UGETFME3PJPNKPU24C7KFDBEBPQFG2CI6UC3JG6",
    verdict: "Would fit, but most holders should just sell",
    why: "It can be sold or redeemed quickly. A loan helps only when the fund's dealer has paused, the position is too large, or the holder wants to keep the shares.",
    cashOut:
      "The fund redeems daily, and WisdomTree's own dealer buys shares while it has room. The ledger showed no other way to sell it for USDC on 27 December 2026.",
    sources: [
      { label: "WisdomTree's fund FAQ", url: "https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/" },
      { label: "RedStone's redemption table", url: REDSTONE },
    ],
    controls: ALL_CONTROLS,
    holders: "594 approved accounts held it on 22 December 2026, and 592 could sign for themselves.",
    files: ["holder-scan-2026-12-22.json", "exit-check-2026-12-27.json"],
    blockers: ["The issuer has to approve our contracts."],
  },
  {
    code: "BENJI",
    name: "Franklin Templeton money market fund",
    issuer: "GBHNGLLIE3KWGKCHIKMHJ5HVZHYIK7WTBE4QF5PLAKL4CJGSEU7HZIW5",
    verdict: "Not without new signers",
    why: "It is far larger than WTGX on Stellar, but its holders cannot open a loan by themselves.",
    cashOut: `The fund redeems daily. ${NO_ROUTE}`,
    sources: [{ label: "RedStone's redemption table", url: REDSTONE }],
    controls: ALL_CONTROLS,
    holders: "1,019 approved accounts held it on 22 December 2026, and none could sign alone. Shared outside keys have to sign.",
    files: ["holder-scan-2026-12-22.json", "exit-check-2026-12-27.json"],
    blockers: ["Whoever runs the outside keys has to agree.", "The issuer has to approve our contracts."],
  },
  {
    code: "CETES",
    name: "Etherfuse Mexican treasury bills",
    issuer: "GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC",
    verdict: "You do not need us",
    why: "A lender that ends up with it can sell it at once, so nobody has to lock cash first.",
    cashOut:
      "On 27 December 2026 the ledger quoted 96,644 USDC for 1.6 million units, about 0.05% less per unit than for 160,000.",
    sources: [{ label: "RedStone's redemption table", url: REDSTONE }],
    controls: "Anyone can hold it. The issuer can freeze and take back.",
    holders: "Not scanned.",
    files: ["exit-check-2026-12-27.json"],
    blockers: ["Our contracts are built for tokens whose issuer approves each holder. This one does not."],
  },
];
