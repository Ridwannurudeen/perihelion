const blend = "https://api.llama.fi/protocol/blend-pools-v2";

export default function Market() {
  return (
    <>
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
              <th scope="col">Source</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Distributed asset value on Stellar</th>
              <td>$4.92B</td>
              <td>
                <a href="https://app.rwa.xyz/networks/stellar">RWA.xyz</a>
              </td>
            </tr>
            <tr>
              <th scope="row">Total value locked in Blend v2</th>
              <td>$97.23M</td>
              <td>
                <a href={blend}>DefiLlama</a>
              </td>
            </tr>
            <tr>
              <th scope="row">Borrowed on Blend v2</th>
              <td>$12.03M</td>
              <td>
                <a href={blend}>DefiLlama</a>
              </td>
            </tr>
            <tr>
              <th scope="row">CETES and TESOURO combined</th>
              <td>About $8,800</td>
              <td>
                <a href={blend}>DefiLlama</a>
              </td>
            </tr>
          </tbody>
        </table>
        <p>
          The last row adds about $8,200 in CETES and $551 in TESOURO. DefiLlama
          can miss unpriced assets. We found no evidence of a Blend pool
          accepting an asset that requires issuer approval, but we haven’t
          checked every reserve. Network issuance alone tells us little about
          demand for loans.
        </p>
        <p>
          <a href="https://www.redstone.finance/research/next-phase-rwa-stellar-2026/">
            RedStone’s 16 October 2026 research
          </a>{" "}
          reports $3.56B of distributed RWA on Stellar, $4.2M posted as lending
          collateral and 0.118% utilization, with 83% of RWA value lacking an
          on-chain trading market. Templar’s co-founder identified approved
          liquidation participants and dependable redemption as obstacles to
          lending against restricted fund tokens.
        </p>
      </section>
      <section id="authorization">
        <h2>Who can hold the collateral?</h2>
        <p>
          Of seven issuers we checked on Stellar that day, two required approval
          before a new holder could receive tokens. They were{" "}
          <a href="https://horizon.stellar.org/accounts/GBHNGLLIE3KWGKCHIKMHJ5HVZHYIK7WTBE4QF5PLAKL4CJGSEU7HZIW5">
            Franklin Templeton for BENJI
          </a>{" "}
          and{" "}
          <a href="https://horizon.stellar.org/accounts/GB3ZUC7FGDEEBXY3BDEJWMPNGBFA66YRI4QQT6PBO3ZT6F33S7RL36VF">
            WisdomTree for WTSY
          </a>
          . Six could revoke access and five enabled clawback. These are{" "}
          <a href="https://developers.stellar.org/docs/tokens/control-asset-access">
            separate issuer controls
          </a>
          .
        </p>
        <p>
          The distinction matters in a liquidation. In a local test with GATED
          listed directly, an approved Blend pool took the tokens. An unapproved
          bidder then won the collateral position and borrowed another 100 USDC
          against it. The issuer could block withdrawal, but the bidder already
          controlled the position inside Blend.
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
            <a href="https://www.templarfi.org/blog/precept">
              Templar Precept
            </a>{" "}
            already offers configurable lending markets and professional
            liquidators; compliance hooks and restricted liquidation appear in
            its 2027 roadmap.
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
        </ul>
        <p>
          None of these is a verified deployed equivalent combining open
          auction participation, restricted custody, precommitted cash,
          independent settlement and delayed delivery on unmodified Blend. We
          make no worldwide or Stellar-wide first claim.
        </p>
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
          assets. It uses permissioned credit vaults built around ERC-3643.
          Perihelion has no live deposits to compare with these markets.
        </p>
      </section>
      <section id="approach">
        <h2>A buyer before the auction</h2>
        <p>
          Perihelion asks a buyer to commit USDC to a specific loan before the
          borrower draws funds. That is reserve cash for conditional settlement
          and recovery, not a guaranteed exit price. The borrower can repay at
          any time; anyone else can call <code>settle</code> only after
          maturity or while a liquidation auction is live, subject to funding
          and pool state. On an on-ice or frozen pool, ordinary exits with a
          live auction wait during elapsed ledgers 201–499. The caller must
          cover any shortfall above the usable reserve and has no on-chain
          right to reimbursement.
        </p>
        <p>
          GATED stays in escrow. Blend sees only NOTE, a restricted receipt.
          Anyone can fill the auction on unmodified Blend v2. To withdraw NOTE
          and redeem for a share of pooled GATED, a holder needs issuer approval
          and registration. A liquidation fill does not eliminate debt: it
          moves matching debt to the bidder and can move residual debt to
          Blend’s backstop. See{" "}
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
          Perihelion still uses a mock oracle and has no production price guard.
        </p>
        <p>
          We have no issuer commitment, no regulated issuer integration and no
          confirmed reserve buyer. We demonstrate an issuer-controlled test
          asset and publish integration assessments for WisdomTree and Spiko.
          Issuers must approve the cover, each escrow and each redeemer, and can
          still take back assets; losses from an unsynchronized escrow enter the
          shared rate only after sync. Buyers lock cash for one loan at a time
          and earn no interest. The <a href="/economics">buyer examples</a> show
          when that trade can lose money.
        </p>
        <p>
          In a local test we froze the shares behind two loans. The borrower
          could still repay the covered loan, even with the escrow deauthorized
          on the shares. The difference was what someone else could do once the
          loan was due: in our version of a direct loan (the team&apos;s own
          escrow, not a plain Blend position), an outsider could not close it
          while the freeze lasted. In the covered loan, an outsider could,
          using the buyer&apos;s cash.{" "}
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
