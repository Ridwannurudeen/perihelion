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

function scanFileUrl(file: string): string | null {
  try {
    const base =
      typeof __SITE_REPO_URL__ === "string" ? __SITE_REPO_URL__.trim() : "";
    if (!base) return null;
    return `${base.replace(/\/$/, "")}/blob/HEAD/scripts/market/${file}`;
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

export default function Market({
  sandbox = sandboxAvailable(),
  app = practiceAppHere,
}: {
  sandbox?: boolean;
  app?: boolean;
}) {
  const scanUrl = scanFileUrl("holder-scan-2026-12-22.json");
  const scriptUrl = scanFileUrl("holder_scan.py");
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
          , the co-founder and CEO of Templar, which lends on Stellar, says that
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
        <h3>A risk reviewer for Aave: commitments, not indications</h3>
        <p>
          <strong>They said.</strong> On 15 September 2026 LlamaRisk{" "}
          <a href="https://governance.aave.com/t/arfc-onboard-hinc-neuberger-securitize-high-income-tokenized-fund-to-aave-horizon/25500">
            reviewed a tokenized bond fund
          </a>{" "}
          for Aave Horizon. It noted that three firms had only indicated how much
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
        <h3>A project Stellar funded: slow shares cannot back loans</h3>
        <p>
          <strong>They said.</strong> The Stellar Community Fund awarded Octarine
          $129,700. Its{" "}
          <a href="https://communityfund.stellar.org/submissions/recbRpXosPJ3lhhgr">
            application
          </a>{" "}
          says lending protocols cannot accept these assets as collateral,
          because redeeming takes days or weeks and a liquidation has to be
          instant.
        </p>
        <p>
          <strong>What we do.</strong> The sale is agreed before the loan opens,
          so nobody has to find a buyer on the day.
        </p>
        <p>
          <strong>Where we fall short.</strong> Octarine plans auctions among
          several buyers. As we read it, the same cash could then back many
          loans. Ours locks one buyer&apos;s cash for one loan.
        </p>
      </section>
      <section id="assets">
        <h2>Which real assets need this?</h2>
        <p>
          We checked six real assets on Stellar. Pick one. We asked no issuer,
          and none has joined.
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
            shares back, the buyer loses about {PAID_EXAMPLE.loan} USDC, as much
            as about 200 such fees. A dealer that does not want the shares should
            simply lend.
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
          The simplest first integration is WisdomTree&apos;s WTGX, because its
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
        <h2>How it differs</h2>
        <p>
          Locking a buyer&apos;s cash for one loan before it opens is an old
          idea. In a search on 25 and 27 December 2026 that was not exhaustive, we
          found no other project on any chain where cash that a buyer locked for
          one loan before it opened still goes to the lender after the fund
          company freezes the pledged shares or takes them back; in the closest
          ones we read that lock a buyer&apos;s cash ahead, a freeze of the
          account that holds the shares stops the payment and a take-back is the
          lender&apos;s loss or is not handled. That covers on-chain projects; in ordinary finance, a
          cash-backed guarantee has long done this.
        </p>
        <p>
          On Blend, three things come together: the lender is a Blend pool with
          unchanged code, the issuer never has to approve that pool, and taking
          back one loan&apos;s shares leaves the other loans alone. The same
          search found no other Blend market, or Blend fork, that does all three.
          We read other projects&apos; documents, not all of their code. The
          price is capital: at least one USDC stays locked for every USDC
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
          The closest projects we found, nearest first. All but Standby
          (kunal-drall) have run on Stellar testnet:
        </p>
        <ul>
          <li>
            <a href="https://github.com/Hilda26/stayput">Stayput</a> is the
            closest: its buyer pays only for shares the borrower&apos;s account
            can still hand over, so a freeze makes its lender wait and a
            take-back can cost its lender money. Ours pays the lender from the
            locked cash in both cases, once the loan is due or in liquidation,
            and it is our buyer who waits or loses.
          </li>
          <li>
            <a href="https://github.com/Axlnd3r/ExitFloor">Outro</a> also locks
            buyers&apos; cash first on unchanged Blend, for a whole pool. One
            set of approvals serves many loans, where ours needs one for each.
            Its pool holds the shares, so the issuer must approve the pool. We
            found no handling of a take-back in its repository.
          </li>
          <li>
            <a href="https://github.com/barisyzici/standby">
              Standby (barisyzici)
            </a>{" "}
            locks buyers&apos; cash for a whole Blend pool and never values the
            pool&apos;s collateral above that cash. For a gated fund the issuer
            must approve its contract, and we found no handling of a freeze or a take-back.
          </li>
          <li>
            <a href="https://github.com/kunal-drall/Standby">
              Standby (kunal-drall)
            </a>
            , a different project built for another chain, locks buyers&apos; cash for each loan too. When
            the issuer pauses its shares, that loan cannot be settled until the
            pause is lifted.
          </li>
          <li>
            <a href="https://github.com/jemaa3/covenant">Covenant</a> stops the
            issuer from freezing a pool it protects, and makes it repay the
            lender before it can take shares back. The issuer has to set up its
            pool or its Blend adapter, and no
            buyer&apos;s cash is locked ahead.
          </li>
          <li>
            <a href="https://github.com/Khalid-000-ME/RWA-Guard">RWA Guard</a>{" "}
            freezes a Blend pool within seconds of an issuer freeze or
            take-back. That stops new loans. Its README leaves recovering the
            missing money to the issuer and the pool operator.
          </li>
          <li>
            <a href="https://github.com/EternalZaeron/overdose">Overdose</a> and{" "}
            <a href="https://github.com/Ballast667/ballast-contracts">
              Ballast
            </a>{" "}
            make liquidations on Blend work with a liquidator the issuer has
            approved.
          </li>
          <li>
            <a href="https://github.com/0xdopewilly/curb">Curb</a> buys fund
            shares at the fund&apos;s own price, less a small fee, and since 26
            December also from liquidations on Blend&apos;s unchanged code. It
            reserves no cash for a particular loan.
          </li>
          <li>
            <a href="https://github.com/Marvy247/Apstar">Apstar</a> is a desk for
            fixed-term loans against tokenized Treasuries. After a default its
            lender receives shares, or a claim on them until the issuer approves
            it, not a buyer&apos;s cash.
          </li>
          <li>
            <a href="https://github.com/noutbook2000/ratchet">Ratchet</a> covers
            losses in a vault, not in a loan. Its backers can lock vault shares
            that go on earning.
          </li>
        </ul>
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
            publishes a vault adapter for restricted assets on Stellar.
          </li>
          <li>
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
          had about $9.5M borrowed on Stellar on 19 December. Its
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
          loan at a time and earn no interest. The <a href="/economics">buyer
          examples</a> show when that trade can lose money.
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
