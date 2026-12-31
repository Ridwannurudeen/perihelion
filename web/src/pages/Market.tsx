import { AssetCheck, SellOrBorrow } from "../components/RealAssets";
import { embeddedEvidence, parseEvidence } from "../lib/evidence";
import { embeddedLoanEvidence, parseLoanEvidence } from "../lib/loan-evidence";
import { coveredLoanCount } from "../lib/loan-count";
import {
  DIRECT_LOAN_PERCENT,
  exampleFee,
  exampleFeeOverDirectLoan,
  PAID_EXAMPLE,
} from "../lib/paid-example";
import { practiceAppHere } from "../lib/practice-app";
import { sandboxAvailable } from "../lib/site-features";

const blend = "https://api.llama.fi/protocol/blend-pools-v2";

function repoFileUrl(file: string): string | null {
  try {
    const base =
      typeof __SITE_REPO_URL__ === "string" ? __SITE_REPO_URL__.trim() : "";
    if (!base) return null;
    return `${base.replace(/\/$/, "")}/blob/HEAD/${file}`;
  } catch {
    return null;
  }
}

function scanFileUrl(file: string): string | null {
  return repoFileUrl(`scripts/market/${file}`);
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
    revoke: "Blocklist",
    clawback: "Forced transfer",
    account: [{ code: "XAUm token contract", id: "CC2RBGYN...WPVAGO" }],
    read: "30 Dec 2026",
  },
];

export default function Market({
  sandbox = sandboxAvailable(),
  app = practiceAppHere,
}: {
  sandbox?: boolean;
  app?: boolean;
}) {
  const scanUrl = scanFileUrl("holder-scan-2026-12-22.json");
  const scriptUrl = scanFileUrl("holder_scan.py");
  const replayUrl = repoFileUrl("docs/replay.md");
  const forkUrl = repoFileUrl("docs/asset-no-approval.md");
  const publicLoans = coveredLoanCount(
    parseLoanEvidence(embeddedLoanEvidence()),
    parseEvidence(embeddedEvidence()),
  ).publicLoans;
  return (
    <>
      <section id="lenders">
        <h2>What lenders asked for</h2>
        <p>
          Each statement below is public. None of these people or firms was
          speaking about Perihelion, has joined it or has endorsed it.
        </p>
        <h3>A lender on Stellar: approved liquidators and a way out</h3>
        <p>
          <strong>They said.</strong> In{" "}
          <a href="https://www.redstone.finance/research/next-phase-rwa-stellar-2026/">
            RedStone&apos;s report of October 2026
          </a>
          , the co-founder and CEO of a lending protocol on Stellar says that
          gated fund tokens would need “approved liquidators” and an assured
          way to redeem before it could responsibly lend against them. The
          quote is in a picture in the report.
        </p>
        <p>
          <strong>What we do.</strong> A buyer locks the cash before the loan
          opens. Once the loan is due, that cash pays the lender, who does not
          wait for the fund:{" "}
          <a href="https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c">
            a loan closed on testnet while its shares were frozen
          </a>
          .
        </p>
        <p>
          <strong>Where we fall short.</strong> The buyer still waits for the
          fund, or loses if the shares are taken back. We guarantee nobody a
          redemption.
        </p>
        <h3>A risk reviewer for another lending protocol: commitments, not indications</h3>
        <p>
          <strong>They said.</strong> On 15 September 2026 a risk reviewer{" "}
          <a href="https://governance.aave.com/t/arfc-onboard-hinc-neuberger-securitize-high-income-tokenized-fund-to-aave-horizon/25500">
            reviewed a tokenized bond fund
          </a>{" "}
          for another lending protocol&apos;s real-world-asset market. It noted that three firms had only indicated how much
          they could buy in a liquidation, with no committed facility or agreed
          response time. It wants
          those terms confirmed before the fund goes live, and the issuer is
          formalizing them.
        </p>
        <p>
          <strong>What we do.</strong> The buyer&apos;s cash is in the
          loan&apos;s own contract, not promised. Without it the loan cannot open.
        </p>
        <p>
          <strong>Where we fall short.</strong> That cash is tied up, at least
          one USDC for every USDC lent. Somebody still has to send the
          transaction that closes the loan, and the contracts pay no reward for it.
        </p>
      </section>
      <section id="assets">
        <h2>Which real assets need this?</h2>
        <p>
          We looked at six real assets on Stellar: five were found on the ledger
          and checked, and VALTS was not found, so we could not check it. Pick
          one. We asked no issuer, and none has joined.
        </p>
        <AssetCheck fileUrl={scanFileUrl} />
      </section>
      <section id="sell-or-borrow">
        <h2>Sell, wait or borrow?</h2>
        <p>If you can sell without a loss, you should. Try your own numbers.</p>
        <SellOrBorrow />
      </section>
      <section id="buyer">
        <h2>Why would a dealer lock cash?</h2>
        <ul>
          <li>
            <strong>Who it is.</strong> A dealer willing to own the shares. It
            needs the issuer&apos;s approval to receive them, not to lock the
            cash. It could be the issuer&apos;s own dealer.
          </li>
          <li>
            <strong>What it earns.</strong> In our example it locks{" "}
            {PAID_EXAMPLE.reserve} USDC behind an {PAID_EXAMPLE.loan} USDC loan
            for 30 days and is paid {exampleFee(30)} USDC at the start. If the
            loan is not repaid, it can also collect{" "}
            {PAID_EXAMPLE.shares.toLocaleString("en-US")} shares for about{" "}
            {PAID_EXAMPLE.loan} USDC, unless outside bidders took some.
          </li>
          <li>
            <strong>When it should not.</strong> For the fee alone. Lending the
            same cash at {DIRECT_LOAN_PERCENT}%, our example rate, earns only{" "}
            {exampleFeeOverDirectLoan(30)} USDC less. If the issuer takes the
            shares back, the buyer loses about {PAID_EXAMPLE.loan} USDC used to
            repay the lender, not all it locked, and gets the rest back. That
            is as much as about 200 such fees. The fee is paid for taking the
            risk and does not cover the loss. A dealer that does not want the
            shares should simply lend.
          </li>
          <li>
            <strong>Who would borrow against WTGX.</strong> A company that holds
            WisdomTree&apos;s WTGX and needs USDC after the fund&apos;s cut-off,
            3:30 p.m. in New York, when the fund&apos;s dealer has paused
            trading, the position is too large for it, or the company does not
            want to sell.
          </li>
        </ul>
        <p>
          We set these terms. No dealer has agreed to them, and we have not yet
          confirmed with a holder how often this is needed. The fee needs a
          separate contract and an issuer that uses our controller.{" "}
          <a href="/economics">What the buyer gets in each ending</a>
          {app ? (
            <>
              . <a href="/app?tab=back">Play the buyer on testnet</a>
            </>
          ) : null}
        </p>
      </section>
      <section id="holders">
        <h2>Who could borrow first?</h2>
        <p>
          On 22 December 2026 we scanned the holders of two tokenized funds on
          Stellar. On 592 of the 594 approved accounts that hold
          WisdomTree&apos;s WTGX, the account&apos;s own key can approve a loan
          by itself. On the 1,019 that hold Franklin Templeton&apos;s BENJI,
          none can: shared outside keys have to sign. In both cases the issuer
          must still approve each loan&apos;s escrow.
        </p>
        <p>
          Our planned first customer is a company that holds WisdomTree&apos;s
          WTGX and needs USDC after the fund&apos;s 3:30 p.m. New York cut-off. WTGX&apos;s
          rules match what we built and most funded accounts can sign for themselves.
          It can be sold or redeemed quickly, so the need there is narrow: an
          empty dealer inventory, a large position, or a holder who does not
          want to sell. No issuer has joined yet.
        </p>
        <p>
          WisdomTree&apos;s own{" "}
          <a href="https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/">
            fund FAQ
          </a>{" "}
          names collateral in lending protocols as a use for these shares. That
          is its aim, not an approval of Perihelion. The accounts hold about 1.45
          million shares in all. Anyone can repeat the scan:{" "}
          {scriptUrl ? <a href={scriptUrl}>script</a> : "the script"} and{" "}
          {scanUrl ? <a href={scanUrl}>result</a> : "the result"}
          {scanUrl && scriptUrl ? "" : " are in the repository"}. The ledger does
          not show who holds the keys.
        </p>
      </section>
      <section id="new">
        <h2>Compared with plain Blend</h2>
        <p>
          On Blend, three things come together: the lender is a Blend pool with
          unchanged code, the issuer never has to approve that pool, and taking
          back one loan&apos;s shares leaves the other loans alone. The price is
          capital: at least one USDC stays locked for every USDC
          borrowed.{" "}
          <a href="/economics#earning-cash">
            Can that cash earn while it waits?
          </a>{" "}
          {publicLoans > 0
            ? "Our own covered loans have run on Stellar testnet."
            : sandbox
              ? "Our own covered loans have run locally and in our test sandbox, not yet on our main testnet market."
              : "Our own covered loans have run locally, not yet on a public network."}
        </p>
        <p>
          {replayUrl ? (
            <a href={replayUrl}>A replay of 14 mainnet take-backs</a>
          ) : (
            "A replay of 14 mainnet take-backs (docs/replay.md in the repository)"
          )}{" "}
          runs each recorded take-back through a plain Blend pool and ours as a
          hypothetical loan, not a live loan.{" "}
          {forkUrl ? (
            <a href={forkUrl}>A mainnet fork test</a>
          ) : (
            "A mainnet fork test (docs/asset-no-approval.md in the repository)"
          )}{" "}
          tests opening and repaying loans that need no issuer approval and
          simulates freezing shares and taking them back, against the real USDY
          contract on a copy of mainnet state, with nothing sent to mainnet.
        </p>
      </section>
      <section id="gap">
        <h2>How much reaches Blend?</h2>
        <p>
          By the Stellar foundation&apos;s count, real-world assets on Stellar
          passed $6 billion on 17 December 2026. Other sources count differently,
          so their totals do not match. The
          Stellar Development Foundation names{" "}
          <a href="https://stellar.org/blog/foundation-news/stellar-2026-year-in-review">
            a tokenized fund share posted as collateral
          </a>{" "}
          as a next step. In October,{" "}
          <a href="https://www.redstone.finance/research/next-phase-rwa-stellar-2026/">
            RedStone
          </a>{" "}
          counted about 0.1% in use as lending collateral: $4.2 million of $3.56
          billion.
        </p>
        <p>
          The same report describes why. If the issuer freezes the shares a pool
          holds, its lenders are left with an unsecured loan. If the issuer takes
          them back, nothing is behind the loan. RedStone sells price
          feeds and a liquidation service. It has not reviewed our project.
        </p>
        <p>
          On 21 December 2026, RWA.xyz counted 86 real-world assets on Stellar.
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
              <td>About $5.07 billion</td>
              <td>24 Dec 2026</td>
              <td>
                <a href="https://app.rwa.xyz/networks/stellar">RWA.xyz</a>
              </td>
            </tr>
            <tr>
              <th scope="row">Total value locked in Blend v2</th>
              <td>About $90.9M</td>
              <td>24 Dec 2026</td>
              <td>
                <a href={blend}>DefiLlama</a>
              </td>
            </tr>
            <tr>
              <th scope="row">Borrowed on Blend v2</th>
              <td>About $12.6M</td>
              <td>24 Dec 2026</td>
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
      </section>
      <section id="authorization">
        <h2>Who can hold the collateral?</h2>
        <p>
          Of the seven issuers in the table below, two require approval before a
          new holder can receive tokens, six can revoke access and five can take
          shares back. These are{" "}
          <a href="https://developers.stellar.org/docs/tokens/control-asset-access">
            separate issuer controls
          </a>{" "}
          on a Stellar asset. Matrixdock&apos;s XAUm on Stellar is a token
          contract instead, so it has none of them, but its functions include{" "}
          <code>add_to_blocked_list</code> and <code>forced_transfer</code>. We
          read their names, not their code. WisdomTree and Franklin Templeton
          were read on 22 December 2026, Matrixdock on 30 December 2026 and the
          other four on 19 December 2026.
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
                            <code>{`${id.slice(0, 8)}...${id.slice(-6)}`}</code>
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
          The distinction matters in a liquidation. In a local test where
          Blend accepted the shares directly, an approved Blend pool took the
          tokens. An unapproved bidder then won the collateral position and
          borrowed another 100 USDC against it. The issuer could block
          withdrawal, but the bidder already controlled the position inside
          Blend.
        </p>
      </section>
      <section id="stellar">
        <h2>Credit already exists on Stellar</h2>
        <p>
          <a href="https://api.llama.fi/protocol/templar-lending">
            Another lending protocol
          </a>{" "}
          had about $9.5M borrowed on Stellar on 19 December. Its
          markets include deJAAA and deJTRSY.{" "}
          <a href="https://stellar.org/press/centrifuge-brings-derwa-to-stellar-launching-with-usd20m-into-dejtrsy-and-dejaaa">
            The launch announcement of the platform behind those tokens
          </a>{" "}
          also names Blend. We couldn’t verify the transfer restrictions on
          those two assets.
        </p>
        <p>
          <a href="https://stellar.org/press/stellar-development-foundation-makes-strategic-investment-in-ascend-to-accelerate-compliant-rwa-infrastructure-development">
            A regulated-asset firm received $1M
          </a>{" "}
          from the Stellar Development Foundation for its work on regulated
          assets. It uses restricted credit vaults built on a token standard
          for regulated assets. Perihelion has no live deposits to compare with
          these markets.
        </p>
      </section>
      <section id="risks">
        <h2>What remains unproven</h2>
        <p>
          <a href="https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/">
            RedStone
          </a>{" "}
          also names pricing as a barrier. Even assets without approval requirements have
          little visible use on Blend. A reserve cannot correct a bad price.
          Perihelion still uses a test price source and has no production
          safeguard on prices.
        </p>
        <p>
          We have no issuer commitment, no regulated issuer integration and no
          confirmed reserve buyer. We demonstrate an issuer-controlled test
          asset and publish integration assessments for WisdomTree and Spiko.
          Issuers must approve the cover, each escrow and each redeemer, and can
          still take back assets; losses in one escrow reach the shared rate only
          once someone updates it. Buyers lock cash for one
          loan at a time. In the main market that cash earns no interest; two
          optional test markets let it earn:{" "}
          <a href="/app?market=working">working cash</a>, deposited in the pool,
          and <a href="/economics#earning-cash">yield cash</a>, a token that
          gains value. The <a href="/economics">buyer examples</a> show when
          that trade can lose money.
        </p>
        <p>
          Someone must also submit settlement, backing updates and redemption
          transactions. The contracts pay no reward for doing so. The keeper has
          run locally and closed a loan on Stellar testnet. It does not protect the pool&apos;s lenders from a stranger
          who <a href="/security#limits">defaults on purpose</a>.
        </p>
        <p>
          No issuer, buyer or lender has joined. The next step is one issuer that
          will approve the escrow and one dealer that will lock cash.
        </p>
      </section>
    </>
  );
}
