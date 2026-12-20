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
          still claw back assets; losses from an unsynchronized escrow enter the
          shared rate only after sync. Buyers lock cash for one loan at a time
          and earn no interest. The <a href="/economics">buyer examples</a> show
          when that trade can lose money. In matched local gate tests against
          Blend v2’s pinned wasm (not testnet), a third party cannot settle the
          directly collateralized loan while the escrow is frozen: the settle
          fails and 850.0004272 USDC debt stays with 1,000 raw GATED in Blend.
          The covered loan settles to zero debt while the issuer’s revocation
          keeps the 1,000 GATED shares reserved in the escrow, and the buyer
          recovers 149.9995728 USDC; once authorization is restored, the direct
          settle and claim and the covered buyer claim succeed, ending with
          149.9995728 USDC and 1,000 GATED for the buyer in both. Those are
          local <code>gates/src/audit.rs</code> results{" "}
          <code>experiment_a_normal_settlement_matched_direct_and_covered</code>{" "}
          and <code>experiment_a_frozen_escrow_settlement_and_recovery</code>.
          The public testnet two-loan lifecycle stays pending.
        </p>
        <p>
          Local gate tests also measured the liquidation timing controls: prompt
          and delayed no-fill settles leave 0 backstop change at 850.0000015
          and 850.0004272 USDC escrow debt, with buyers receiving 149.9999985
          and 149.9995728 USDC plus 1,000 GATED. A delayed settle after a 99%
          outside fill carries 429.2502158 USDC debt; the buyer spends
          4.2500022 USDC and receives 995.7499978 USDC plus 10 GATED, the
          bidder owed 420.7502115 USDC after settlement, repaid it in full,
          then redeemed 990 GATED, and backstop liability changes by
          +4,250,000,000 dTokens (debt accounting units).
          On the full-reserve loan, zero and 4,271-stroop top-ups fail{" "}
          <code>TopupTooLow</code> against the 4,272-stroop (0.0004272 USDC)
          shortfall, while 4,272 stroops succeeds; on ice or frozen, age 300
          fails <code>AuctionDecaying</code> and age 500 succeeds with the
          buyer spending 850.0007111 USDC and backstop change 0. The pool is
          never authorized for GATED and holds 0 raw GATED at every checked
          stage, with 1,000 GATED moving borrower to escrow, escrow to cover
          and cover to bidder. Matched auction positions are 1,000 tokens each
          with 425.0002136 USDC debt and a 100 USDC extra borrow; the funded
          mixed-fill test asserts zero and shortfall-1 top-ups fail{" "}
          <code>TopupTooLow</code>, exact funding succeeds, and USDC and 1,000
          GATED are conserved. See <code>gates/src/audit.rs</code>{" "}
          (<code>experiment_b_liquidation_timing_controls</code>,{" "}
          <code>experiment_b_insufficient_funding_and_zero_contribution</code>,{" "}
          <code>experiment_b_inactive_pool_waiting_periods</code>,{" "}
          <code>experiment_c_pool_never_authorized_for_gated</code>,{" "}
          <code>experiment_d_matched_auction_positions_and_approval_paths</code>
          ), <code>gates/src/gate_cd.rs</code>{" "}
          (<code>stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both</code>
          ) and <code>gates/src/pool_status.rs</code>{" "}
          (<code>funded_mixed_fill_settles_and_reconciles_cash</code>).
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
