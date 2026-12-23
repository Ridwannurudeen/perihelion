import { embeddedEvidence, parseEvidence } from "../lib/evidence";
import { embeddedLoanEvidence, parseLoanEvidence } from "../lib/loan-evidence";
import { coveredLoanCount } from "../lib/loan-count";

const blend = "https://api.llama.fi/protocol/blend-pools-v2";

function scanFileUrl(): string | null {
  try {
    const base =
      typeof __SITE_REPO_URL__ === "string" ? __SITE_REPO_URL__.trim() : "";
    if (!base) return null;
    return `${base.replace(/\/$/, "")}/blob/HEAD/scripts/market/holder-scan-2026-12-22.json`;
  } catch {
    return null;
  }
}

const issuerAccounts = [
  {
    issuer: "WisdomTree",
    asset: "WTGX, WTSY",
    approval: "Yes",
    revoke: "Yes",
    clawback: "Yes",
    account: [
      {
        code: "WTGX",
        id: "GDMBNMFJ3TRFLASJ6UGETFME3PJPNKPU24C7KFDBEBPQFG2CI6UC3JG6",
      },
      {
        code: "WTSY",
        id: "GB3ZUC7FGDEEBXY3BDEJWMPNGBFA66YRI4QQT6PBO3ZT6F33S7RL36VF",
      },
    ],
    read: "22 Dec 2026",
  },
  {
    issuer: "Franklin Templeton",
    asset: "BENJI",
    approval: "Yes",
    revoke: "Yes",
    clawback: "Yes",
    account: [
      {
        code: "BENJI",
        id: "GBHNGLLIE3KWGKCHIKMHJ5HVZHYIK7WTBE4QF5PLAKL4CJGSEU7HZIW5",
      },
    ],
    read: "22 Dec 2026",
  },
  {
    issuer: "Ondo",
    asset: "USDY",
    approval: "No",
    revoke: "Yes",
    clawback: "Yes",
    account: [{ code: "USDY", id: "GAJMPX5N...TADAZ6" }],
    read: "19 Dec 2026",
  },
  {
    issuer: "Etherfuse",
    asset: "CETES, USTRY, TESOURO",
    approval: "No",
    revoke: "Yes",
    clawback: "Yes",
    account: [{ code: "Etherfuse", id: "GCRYUGD5...4LATMYWC" }],
    read: "19 Dec 2026",
  },
  {
    issuer: "Paxos",
    asset: "PYUSD",
    approval: "No",
    revoke: "Yes",
    clawback: "Yes",
    account: [{ code: "PYUSD", id: "GDQE7IXJ...ZTU2V5" }],
    read: "19 Dec 2026",
  },
  {
    issuer: "Circle",
    asset: "USDC, EURC",
    approval: "No",
    revoke: "Yes",
    clawback: "No",
    account: [
      { code: "USDC", id: "GA5ZSEJY...K4KZVN" },
      { code: "EURC", id: "GDHU6WRG...4ITNPP2" },
    ],
    read: "19 Dec 2026",
  },
  {
    issuer: "Matrixdock",
    asset: "XAUm",
    approval: "No",
    revoke: "No",
    clawback: "No",
    account: [{ code: "XAUm", id: "GC2JDS2F...OZ272IXAUM" }],
    read: "19 Dec 2026",
  },
];

export default function Market() {
  const scanUrl = scanFileUrl();
  const publicLoans = coveredLoanCount(
    parseLoanEvidence(embeddedLoanEvidence()),
    parseEvidence(embeddedEvidence()),
  ).publicLoans;
  return (
    <>
      <section id="new">
        <h2>What is new</h2>
        <p>
          A cash-secured put is an old idea. We attach one to a single Blend
          loan. Three things follow: the lender is an ordinary Blend pool with
          unchanged code, the issuer never has to approve that pool, and the
          loan can close while the shares are frozen. The closest design we
          found is Stayput. It also locks a buyer&apos;s cash first, but on its
          own contracts, and its lender bears a take-back. On Blend, Overdose
          and Ballast rely on liquidators the issuer has approved.
        </p>
        <p>
          As of 22 December 2026 we found no other Blend market, or Blend fork,
          that repays a frozen or taken-back loan from cash locked before it
          opened. Our search was not exhaustive.{" "}
          {publicLoans > 0
            ? "Our own covered loans have run on Stellar testnet."
            : "Our own covered loans have run locally, not yet on a public network."}
        </p>
      </section>
      <section id="gap">
        <h2>How much reaches Blend?</h2>
        <p>
          On 19 December 2026, RWA.xyz counted 86 real-world assets on Stellar.
          Only two were visible in DefiLlama’s priced balances for Blend v2,
          both from Etherfuse.
        </p>
        <table>
          <thead>
            <tr>
              <th scope="col">Measure</th>
              <th scope="col">Value</th>
              <th scope="col">Date</th>
              <th scope="col">Source</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Distributed asset value on Stellar</th>
              <td>About $4.9 billion</td>
              <td>21 Dec 2026</td>
              <td>
                <a href="https://app.rwa.xyz/networks/stellar">RWA.xyz</a>
              </td>
            </tr>
            <tr>
              <th scope="row">Total value locked in Blend v2</th>
              <td>About $90.0M</td>
              <td>21 Dec 2026</td>
              <td>
                <a href={blend}>DefiLlama</a>
              </td>
            </tr>
            <tr>
              <th scope="row">Borrowed on Blend v2</th>
              <td>About $12.0M</td>
              <td>21 Dec 2026</td>
              <td>
                <a href={blend}>DefiLlama</a>
              </td>
            </tr>
            <tr>
              <th scope="row">CETES and TESOURO combined</th>
              <td>About $8,800</td>
              <td>19 Dec 2026</td>
              <td>
                <a href={blend}>DefiLlama</a>
              </td>
            </tr>
          </tbody>
        </table>
        <p>
          The last row adds about $8,200 in CETES and $551 in TESOURO. DefiLlama
          can miss unpriced assets. We found no Blend pool on Stellar mainnet
          accepting an asset that requires issuer approval, but we have not
          checked every reserve. Network issuance alone tells us little about
          demand for loans.
        </p>
        <p>
          <a href="https://www.redstone.finance/research/next-phase-rwa-stellar-2026/">
            RedStone’s 16 October 2026 research
          </a>{" "}
          reports $3.56B of distributed RWA on Stellar, $4.2M posted as lending
          collateral, about 0.1%, with 83% of RWA value lacking an on-chain
          trading market. Templar’s co-founder identified approved liquidation
          participants and dependable redemption as obstacles to lending
          against restricted fund tokens.
        </p>
      </section>
      <section id="authorization">
        <h2>Who can hold the collateral?</h2>
        <p>
          Of the seven issuers in the table below, two require approval before a
          new holder can receive tokens, six can revoke access and five can take
          shares back. These are{" "}
          <a href="https://developers.stellar.org/docs/tokens/control-asset-access">
            separate issuer controls
          </a>
          . WisdomTree and Franklin Templeton were read on 22 December 2026;
          the other five on 19 December 2026.
        </p>
        <div className="trace-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Issuer</th>
                <th scope="col">Asset</th>
                <th scope="col">Approval required</th>
                <th scope="col">Can revoke</th>
                <th scope="col">Can take back</th>
                <th scope="col">Issuer account</th>
                <th scope="col">Read</th>
              </tr>
            </thead>
            <tbody>
              {issuerAccounts.map((row) => (
                <tr key={row.issuer}>
                  <th scope="row">{row.issuer}</th>
                  <td>{row.asset}</td>
                  <td>{row.approval}</td>
                  <td>{row.revoke}</td>
                  <td>{row.clawback}</td>
                  <td>
                    {row.account.map(({ code, id }, index) => (
                      <span key={`${row.issuer}-${id}`}>
                        {index > 0 ? " " : null}
                        {id.startsWith("G") && id.length === 56 ? (
                          <a
                            href={`https://horizon.stellar.org/accounts/${id}`}
                            title={`${code} issuer account`}
                          >
                            <code>{id}</code>
                          </a>
                        ) : (
                          <code title={code}>{id}</code>
                        )}
                      </span>
                    ))}
                  </td>
                  <td>{row.read}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          Our first integration target is WisdomTree&apos;s WTGX, because its
          rules match what we built and most funded accounts can sign for
          themselves. It can be sold or redeemed quickly, so the need there is
          narrow: an empty dealer inventory, a large position, or a holder who
          does not want to sell. The larger need is shares that take days or
          weeks to redeem. No issuer has joined yet.
        </p>
        <p>
          On 22 December WTGX&apos;s issuer required approval and could revoke
          access and take shares back. 594 approved accounts held a balance,
          about 1.45 million shares in all, and on 592 of them the
          holder&apos;s own key can approve a loan.{" "}
          <a href="https://horizon.stellar.org/accounts?asset=WTGX:GDMBNMFJ3TRFLASJ6UGETFME3PJPNKPU24C7KFDBEBPQFG2CI6UC3JG6">
            Horizon lists the accounts with a WTGX trustline
          </a>
          ; the recorded account scan is also{" "}
          {scanUrl ? <a href={scanUrl}>available here</a> : "in the repository"}.
        </p>
        <p>
          The distinction matters in a liquidation. In a local test where
          Blend accepted the shares directly, an approved Blend pool took the
          tokens. An unapproved bidder then won the collateral position and
          borrowed another 100 USDC against it. The issuer could block
          withdrawal, but the bidder already controlled the position inside
          Blend.
        </p>
      </section>
      <section id="liquidators">
        <h2>How other markets clear auctions</h2>
        <ul>
          <li>
            <a href="https://aave.com/docs/aave-v3/horizon">Aave Horizon</a>{" "}
            requires approved liquidators and uses Chainlink bounds on net asset
            value to guard against bad prices.
          </li>
          <li>
            <a href="https://euler.finance/blog/building-lending-markets-for-permissioned-assets-with-securitize">
              Euler and Securitize
            </a>{" "}
            route VBILL and STAC liquidations through one approved third party.
            Recipients must also pass Securitize checks.
          </li>
          <li>
            <a href="https://www.redstone.finance/blog/redstone-settle-bringing-instant-settlement-to-real-world-assets-liquidations/">
              RedStone Settle
            </a>{" "}
            describes an auction for vetted bidders approved per token. The
            winner takes on the wait for redemption.
          </li>
          <li>
            <a href="https://github.com/Templar-Protocol/precept">Templar Precept</a>{" "}
            is a fork of Blend v2.{" "}
            <a href="https://github.com/Templar-Protocol/precept/blob/main/docs/official-markets.md">
              Its docs
            </a>{" "}
            say no official market is live yet, though{" "}
            <a href="https://defillama.com/protocol/templar-precept">
              DefiLlama
            </a>{" "}
            tracks about $3.6M supplied on Stellar (21 Dec).
          </li>
          <li>
            <a href="https://resources.symbiotic.fi/closing-the-liquidation-gap-in-onchain-rwa-lending-with-redstone">
              Symbiotic Liquid Lane
            </a>{" "}
            and{" "}
            <a href="https://docs.keyring.network/unwind/liquidations/auctions">
              Keyring Unwind
            </a>{" "}
            use committed liquidation capital or deferred claims against
            redemption proceeds.{" "}
            <a href="https://github.com/monalika-walia/Leontief">Leontief</a>{" "}
            publishes a Stellar restricted-asset adapter and lending prototype.
          </li>
          <li>
            <a href="https://github.com/Hilda26/stayput">Stayput</a> is the
            closest design we found. It also locks a buyer&apos;s cash before
            the loan, but on its own contracts rather than Blend, and its lender
            bears a share take-back.
          </li>
          <li>
            On Blend,{" "}
            <a href="https://github.com/EternalZaeron/overdose">Overdose</a> and{" "}
            <a href="https://github.com/Ballast667/ballast-contracts">
              Ballast
            </a>{" "}
            rely on liquidators the issuer has approved.{" "}
            <a href="https://github.com/BLNT-Protocol/blnt-contracts-v3">
              BLNT V3
            </a>
            , derived from Blend, adds permissioned pools and accounting for
            shares taken back.
          </li>
        </ul>
      </section>
      <section id="stellar">
        <h2>Credit already exists on Stellar</h2>
        <p>
          <a href="https://api.llama.fi/protocol/templar-lending">
            Templar Lending
          </a>{" "}
          had $10.8M locked on Stellar and $9.47M borrowed on 19 December. Its
          markets include deJAAA and deJTRSY.{" "}
          <a href="https://stellar.org/press/centrifuge-brings-derwa-to-stellar-launching-with-usd20m-into-dejtrsy-and-dejaaa">
            Centrifuge’s launch announcement
          </a>{" "}
          also names Blend. We couldn’t verify the transfer restrictions on
          those two assets.
        </p>
        <p>
          <a href="https://stellar.org/press/stellar-development-foundation-makes-strategic-investment-in-ascend-to-accelerate-compliant-rwa-infrastructure-development">
            Ascend received $1M
          </a>{" "}
          from the Stellar Development Foundation for its work on regulated
          assets. It uses restricted credit vaults built on a token standard
          for regulated assets. Perihelion has no live deposits to compare with
          these markets.
        </p>
      </section>
      <section id="approach">
        <h2>A buyer before the auction</h2>
        <p>
          Perihelion asks a buyer to commit USDC to a specific loan before the
          borrower draws funds. That cash is kept for settling the loan if
          needed, not a guaranteed exit price. The borrower can repay at
          any time; anyone else can close the loan once a liquidation auction is
          live, the loan matures, or the loan has no debt left, if funding and
          pool state allow. On an on-ice or frozen pool, ordinary exits with a
          live auction wait between 201 and 499 elapsed ledgers. The caller
          signs a maximum top-up; the contract pulls the whole limit and refunds
          the unused part, and the caller has no legal right to reimbursement.
        </p>
        <p>
          The restricted shares stay in escrow. Blend sees only a restricted
          receipt token called NOTE. Anyone can fill the auction on unmodified
          Blend v2. To withdraw NOTE and redeem it for a share of pooled shares,
          a holder needs issuer approval and registration. A liquidation fill
          does not eliminate debt: it moves matching debt to the bidder and can
          move residual debt to Blend’s backstop. See{" "}
          <a href="/how-it-works">how settlement and redemption work</a>.
        </p>
      </section>
      <section id="risks">
        <h2>What remains unproven</h2>
        <p>
          <a href="https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/">
            RedStone
          </a>{" "}
          and{" "}
          <a href="https://www.redstone.finance/research/next-phase-rwa-stellar-2026/">
            Templar’s co-founder
          </a>{" "}
          identify pricing, approved liquidation participants and dependable
          redemption as barriers. Even assets without approval requirements have
          little visible use on Blend. A reserve cannot correct a bad price.
          Perihelion still uses a test price source and has no production
          safeguard on prices.
        </p>
        <p>
          We have no issuer commitment, no regulated issuer integration and no
          confirmed reserve buyer. We demonstrate an issuer-controlled test
          asset and publish integration assessments for WisdomTree and Spiko.
          Issuers must approve the cover, each escrow and each redeemer, and can
          still take back assets; losses from an unsynchronised escrow enter the
          shared rate only after it is synchronised. Buyers lock cash for one
          loan at a time and earn no interest. The <a href="/economics">buyer
          examples</a> show when that trade can lose money.
        </p>
        <p>
          In local tests we froze the shares behind two loans during a
          liquidation. In our own direct-loan contract (not a plain Blend
          position), an outsider could not close the loan while the freeze
          lasted. In the covered loan, an outsider could, using the buyer&apos;s
          cash. A separate test shows the covered borrower can still repay
          during a freeze.{" "}
          <a href="/security#measured">See the test</a>
        </p>
        <p>
          Someone must also submit settlement, backing updates and redemption
          transactions. The contracts pay no reward for doing so. The keeper has
          run locally. See the <a href="/status">testnet deployment record</a>.
        </p>
      </section>
    </>
  );
}
