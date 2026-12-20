# Pilot brief: first customer, reserve-provider decision sheet, issuer assessments

**Status:** written material for the pilot proposition. It records a hypothesis and the questions to ask; it is not a term sheet, a quote, an endorsement or evidence of issuer participation. No named borrower, reserve buyer, desk, issuer approval or letter of intent exists yet. Outreach is handled separately by the owner.

## 1. The first-customer story

**Customer:** a treasury that holds permissioned money-market fund shares on Stellar and needs short-duration USDC liquidity after a primary-market processing cutoff. It expects a separate incoming payment and wants to keep its shares rather than sell them.

**How the loan works:**

1. The treasury (borrower) holds an issuer-gated fund share such as a tokenized money-market fund position. It needs USDC before the next incoming payment arrives, after the fund's primary-market processing cutoff has passed for the day.
2. A qualified inventory desk (the buyer/reserve provider) commits a finite USDC reserve to one loan before the borrower draws. The reserve is held in that loan's escrow and is not supplied to Blend.
3. The issuer authorizes the loan escrow on the fund share. The borrower deposits the shares; the cover mints restricted NOTE 1:1 against them; the escrow supplies NOTE to an unmodified Blend v2 pool and borrows USDC for the borrower.
4. The borrower repays from the incoming payment. The escrow burns the NOTE, returns the shares to the borrower and returns the full reserve to the desk.
5. If the borrower does not repay and the loan settles or is liquidated, the desk may acquire the restricted shares under the issuer's permitted conditions, up to the buyer's capped share of the settlement. Delivery to the desk can remain pending until the issuer authorizes the desk to receive the shares and backing is available.

**Why this is a defensible institutional workflow:** the financing need is short and tied to a known incoming payment; the borrower wants to retain the shares; and the reserve provider is a qualified desk that can hold or place restricted shares under issuer rules. This matches the way permissioned money-market funds describe processing cutoffs and time-based income allocation.

**Sources for the customer workflow:**

- [WisdomTree WTGXX fund FAQ](https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/#page=3): discusses collateral and lending integrations, a 3:30 p.m. ET processing cutoff, and time-based income allocation.
- [WisdomTree onchain secondary markets](https://www.wisdomtree.com/onchain/onchain-markets): an existing competing route where eligible investors can access bilateral liquidity subject to inventory and pricing.

**When Perihelion is preferable to the secondary market:** when the holder wants to retain the shares rather than sell them, when a secondary buyer is thin or unavailable at short notice, and when an issuer is willing to authorize a contract escrow while retaining control over who may receive the shares. The secondary market may still be better when immediate sale is acceptable and an eligible counterparty is available.

**What is not yet established:** no treasury has agreed to borrow, no desk has agreed to reserve, and no issuer has agreed to authorize the cover, an escrow or a redeemer. The story is a testable hypothesis; it is not a signed pipeline.

**Local gate-test evidence (not testnet):** matched local gate tests against Blend v2's pinned wasm (`gates/src/audit.rs`, `gates/src/pool_status.rs` on `audit/contracts`) support the workflow. In the matched frozen-issuer setup (`experiment_a_normal_settlement_matched_direct_and_covered`, `experiment_a_frozen_escrow_settlement_and_recovery`), a third party cannot settle the directly collateralized loan: 850.0004272 USDC debt stays `Open` with 1,000 raw GATED in Blend, while the covered loan settles to zero debt, Blend holds 0 raw GATED, the issuer's revocation keeps the 1,000 GATED shares reserved in the escrow, and the buyer recovers 149.9995728 USDC; after authorization is restored, the direct settle and claim and the covered buyer claim succeed (final buyer 149.9995728 USDC and 1,000 GATED in both). The liquidation timing controls (`experiment_b_liquidation_timing_controls`, `experiment_b_insufficient_funding_and_zero_contribution`, `experiment_b_inactive_pool_waiting_periods`) measure prompt and delayed no-fill settles at 850.0000015 and 850.0004272 USDC debt with 0 backstop change (buyers get 149.9999985 and 149.9995728 USDC plus 1,000 GATED), and a delayed settle after a 99% fill at 429.2502158 USDC debt where the buyer spends 4.2500022 USDC and gets 995.7499978 USDC plus 10 GATED, the bidder owed 420.7502115 USDC after settlement, repaid it in full, then redeemed 990 GATED, and backstop liability changes by +4,250,000,000 dTokens. On the full-reserve loan, zero and 4,271-stroop top-ups fail `TopupTooLow` (shortfall 4,272 stroops; 0.0004272 USDC) and 4,272 stroops succeeds with the buyer spending 850.0000000 USDC and getting 1,000 GATED; on ice/frozen, age 300 fails `AuctionDecaying` and age 500 succeeds with the buyer spending 850.0007111 USDC and backstop change 0. The pool is never authorized for GATED and holds 0 raw GATED at every checked stage (`experiment_c_pool_never_authorized_for_gated`), with 1,000 GATED moving borrower to escrow, escrow to cover and cover to bidder. Matched auction positions are 1,000 tokens each with 425.0002136 USDC debt and a 100 USDC extra borrow (`experiment_d_matched_auction_positions_and_approval_paths`; direct maturity boundary in `stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both`, `gates/src/gate_cd.rs`). The mixed-fill regression `funded_mixed_fill_settles_and_reconciles_cash` (`gates/src/pool_status.rs`) asserts zero and `shortfall - 1` top-ups fail `TopupTooLow`, exact caller funding succeeds, the buyer pays `buyer_cap` and receives the kept GATED, USDC nets to 0 across all participants and GATED is conserved at 1,000. These are local gate-test results; the public testnet two-loan lifecycle (26–28 Dec) remains pending.

## 2. Reserve-provider decision sheet

The reserve provider compares four choices for short-duration USDC financing. Choices 1–3 use the same 17 USDC short-duration financing need and are **illustrative arithmetic only**, not market data, a quote, a fee schedule or a promise of return. Assumptions for choices 1–3: 17 USDC loan, 20 USDC reserve, 30-day duration, an assumed 5% annual alternative return on idle USDC, the repository's mock 0.90 NOTE price where a share value is needed, and no contract fees (none in the covered-loan contracts on this branch). Choice 4 reports **measured local gate-test results** for the experimental `reserve-quote` contract on branch `audit/quotes` at its 1,000 USDC reserve / 850 USDC loan / 17 USDC premium test terms; see the note below the table. Actual desk terms must be obtained.

**Opportunity cost arithmetic:** `20 * 0.05 * 30 / 365 = 0.08219...`, shown as approximately **0.0822 USDC** over 30 days. That is approximately **0.48% of the 17 USDC loan** (`0.0822 / 17 = 0.004835...`) before pricing or delivery risk. The 5% assumption is illustrative.

| Choice | Duration and opportunity cost | Expected income | Maximum cash commitment | Early borrower settlement | Delayed or blocked delivery | Collateral impairment | Clawback loss | Capital required for the next loan | Minimum acceptable compensation |
|---|---|---|---|---|---|---|---|---|---|
| **1. Lend 17 USDC directly** | 30 days; about 0.070 USDC opportunity cost on 17 USDC at the illustrative 5% (`17 * 0.05 * 30 / 365`). | Interest set by the direct loan; no rate is set by Perihelion contracts. | 17 USDC. | Principal plus accrued interest returned if the borrower prepays per the loan terms. | No share delivery; the exposure is the borrower's credit. | No fund-share collateral unless separately negotiated; credit loss on the borrower. | Not applicable to a cash loan. | 17 USDC recycled after repayment. | A credit spread covering expected borrower default and servicing cost. |
| **2. Purchase fund inventory when an opportunity arises** | Held until resale or redemption; could be days or a fund redemption window. Opportunity cost depends on holding period. | Discount to net asset value or resale spread; not set by Perihelion. | Purchase price of the inventory; no fixed cap stated. | Not applicable; the desk already owns the shares. | Redemption or resale may be delayed; issuer transfer approval and redemption windows apply. | Market price can fall below purchase price; the desk bears the full position. | The desk holds the shares and bears any issuer clawback. | Capital stays tied up until the position is sold or redeemed. | A discount or spread that covers redemption wait, price risk and issuer restrictions. |
| **3. Reserve 20 USDC against a Perihelion loan** | Reserve is committed for the loan's life; 30-day illustrative opportunity cost about 0.0822 USDC on 20 USDC at 5%, about 0.48% of the 17 USDC loan. | No contract fee and no interest on the reserve. Only upside is restricted shares received on settlement, capped at the buyer's share. At the 0.90 mock price, 20 GATED is valued at 18 USDC: with exactly 17 USDC debt the illustrative paper margin is 1 USDC, and at 20 USDC debt it becomes −2 USDC, before risk, expenses and the borrower's choice to repay. | 20 USDC reserve per loan. One reserve backs one loan only; a second loan needs a second reserve. | On `repay`, the full 20 USDC reserve returns, or stays held in the escrow for `claim` if the transfer fails; the buyer earns nothing and bears the elapsed opportunity cost. Borrower-initiated `settle` spends reserve cash to cover the debt, leaving only the unused part for `claim`. | Shares may stay held in the escrow until the issuer authorizes the buyer; delivery can wait indefinitely. | If shares are worth less than the cash spent, the buyer loses the difference; the buyer's spending is capped at `min(reserve, reserve * kept / collateral)` after a partial liquidation. | A clawback from the escrow can leave the buyer with cash only and no shares; a clawback from the cover's pool reduces orphaned-NOTE holders pro rata. | After repayment the 20 USDC is available again; after settlement the spent part is gone and only unused reserve returns, so the next loan needs a fresh 20 USDC reserve. | At least the 0.0822 USDC illustrative opportunity cost plus a premium for delivery delay, price and clawback risk. The contracts provide no fee, so compensation must come from the settlement discount or an off-chain agreement not present in this code. |
| **4. Commit a quoted reserve (experimental `reserve-quote`, branch `audit/quotes`)** | Reserve is committed to the quote before the draw; 30-day illustrative opportunity cost 4.1095890 USDC on 1,000 USDC at 5% (`1,000 * 0.05 * 30 / 365`). | A stated premium paid by the borrower only when the draw succeeds: 17 USDC on the measured 850 USDC loan, 2.00% of the loan and 1.70% of the committed reserve. Provider cash after the tested immediate repayment and release is 1,017 USDC (1,000 reserve + 17 premium); the premium is 4.14x the illustrative 30-day opportunity cost. | 1,000 USDC reserve per quote (measured test terms). One quote backs one loan only. | Draw pays the provider 17 USDC. On the tested immediate repayment, the full 1,000 USDC reserve returns to the quote; `release` forwards that 1,000 USDC, bringing the provider's total cash to 1,017 USDC. | The premium is already paid. On settlement `release` claims through the frozen escrow and forwards the quote's cash and GATED; deferred borrower GATED and orphaned NOTE backing stay in the escrow. | As choice 3: on settlement the provider receives GATED under the escrow's entitlement rules; no guaranteed exit price. | As choice 3: a clawback can leave the provider with cash only. | After repayment the 1,000 USDC reserve is forwarded to the provider and can back a new quote; after settlement only the unused cash returns. | The premium must cover the reserve's opportunity cost and risk; the measured 17 USDC covers the illustrative 4.1095890 USDC 30-day cost 4.14x. Actual desk terms must be obtained. |

**Quoted reserve (experimental).** `contracts/reserve-quote` on branch `audit/quotes` adds a prefunded, fixed-term quote that the provider can cancel until drawn: the provider commits the reserve, and the borrower pays a stated premium only if the draw succeeds, so the full reserve stays in the loan's escrow. It is an **experimental contract**, proven by **LOCAL gate tests with mocked authorization trees** (`gates/src/quotes.rs`, 17 tests, including `draw_pays_premium_only_on_success_and_preserves_reserve` and `settle_release_claims_leftover_cash_and_collateral_for_the_provider`); no testnet or mainnet transactions were sent. **It is not part of the 26 Dec testnet deployment.** Measured gate terms: 1,000 USDC reserve, 1,000 GATED collateral, 850 USDC loan, 17 USDC premium, 833 USDC net proceeds to the borrower on draw, quoted maturity 30 days. The 1.70% is the **gross return on committed reserve for the tested repayment outcome**, measured on an immediate repayment (the test ledger advances no time); it is **not an annual or 30-day yield**, and the 5% annual opportunity cost is illustrative arithmetic. The 20/17 demo column in the quotes report is linear 1/50 scaling of the measured terms, not a separate test run.

**System-wide capital intensity:** in the repository's 20/20/17 example, the buyer commits 20 USDC and Blend supplies the 17 USDC loan, so the system ties up about 37 USDC across two funding roles for every 17 USDC delivered, or approximately **2.18 USDC of gross committed cash per USDC borrowed** (`37 / 17 = 2.176...`), excluding backstop capital. That is a real economic trade-off, not a claim that the model is capital-efficient.

**What the reserve provider should ask before committing:**

- What minimum premium, acquisition discount and exposure limit does the desk require?
- Will the issuer permit the escrow, the cover and the indirect exposure created through a seized NOTE position?
- How does the issuer treat contract custody and income accrual while shares sit in the escrow or the cover's pool?
- Can the desk hold the restricted shares if settlement occurs, and how long does issuer authorization take?
- What happens to the reserve if delivery is blocked, the issuer claws back, or the borrower repays early?

## 3. Issuer integration assessments

These assessments state what is known from public sources and what would have to be tested. They are not endorsements, approvals or partnerships. No WisdomTree or Spiko approval or partnership has been established.

### WisdomTree — recommended first assessment

**Identity:** [WisdomTree's Stellar issuer metadata](https://stellar.wisdomtree.com/.well-known/stellar.toml) identifies WTGXX using asset code **WTGX**. Keep WTGXX separate from the WTSY example in `docs/market.md`'s dated issuer flag table; the WTGXX issuer account and flags were not fetched in that check, so they are missing coverage rather than confirmed either way.

**Why it is the first assessment:** WisdomTree's [WTGXX fund FAQ](https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/#page=3) discusses collateral and lending integrations, a 3:30 p.m. ET processing cutoff and time-based income allocation. Its [onchain secondary-market service](https://www.wisdomtree.com/onchain/onchain-markets) also shows an existing competing route for eligible investors. Perihelion must explain when its approach is preferable to that route.

**Questions to evaluate:**

- Whether contract custody (the per-loan escrow and the cover's pooled custody) is acceptable to the issuer.
- How approved contracts would appear in issuer records, and what authorization process applies to the cover, each escrow and each redeemer.
- Whether NOTE's indirect economic exposure is acceptable: a liquidation bidder can hold a seized NOTE position without being authorized for the fund share, and can use NOTE as Blend collateral until redeemed.
- How income accrual and time-based income allocation are assigned while shares are in the escrow or the cover's pool.
- Whether a dealer can commit reserve inventory and receive the restricted shares after issuer approval.
- Whether the read-only transfer-agent reconciliation report (holder, custody address, time and quantity deposited, time in escrow and cover custody, authorization, pending claims, final delivery, unresolved income entitlement and indirect exposure through NOTE; see the workflow below) gives the issuer and its transfer agent the records they need, and how they would resolve the issuer-decision items it lists.

**Status:** no WisdomTree approval, pilot or partnership exists.

### How a transfer agent uses the reconciliation report

A transfer agent can run the read-only reconciliation report in `keeper/` against a covered-market deployment; the command, inputs, output formats and coverage rules are in [keeper/README.md](../keeper/README.md#reconciliation-report) and the issuer-facing workflow is in [docs/issuer-integration.md](issuer-integration.md#4-transfer-agent-reconciliation-report). It needs no keeper key, signs nothing and sends no transaction, and writes only `reconciliation.json` and `reconciliation.md` into the chosen output directory:

```bash
cd keeper
npm run reconcile -- \
  --deployment ../deployments/local.json \
  --out ../reports/reconciliation
```

The transfer agent supplies the deployment record for the market (for example `deployments/local.json`, written by `bash scripts/local/deploy.sh` on a local network, or `deployments/testnet.json`) and any holder addresses on its official record that automatic discovery could miss, passing repeatable `--holder <address>` entries, then compares each loan and holder section with that record: original holder and contract custody address, deposit quantity and time, time in escrow and shared cover custody, GATED authorization and NOTE registration, pending claims, final delivery, unresolved income or dividend questions, and indirect NOTE exposure (NOTE balance, Blend collateral and an estimated pro-rata GATED amount). Every unresolved question is listed as an issuer decision with an id. The report never infers legal ownership from contract balances; it is reconciled against the transfer agent's record, not treated as that record. Before relying on it, check both `coverage.complete` and `coverage.consistent`: missing evidence or incomplete collection (including stale mixed-ledger reads after retries, incomplete or lagging event windows and stale escrow discovery) makes coverage incomplete, recorded inconsistencies additionally make it inconsistent, and the warnings and missing-evidence list show why. This is local tooling covered by keeper unit tests and recorded local RPC fixtures; it has not been run on testnet, and no issuer or transfer agent has used it.

### Spiko — second assessment

**What Spiko publishes:** Spiko publishes [Stellar fund, permission-manager and redemption-manager contracts](https://docs.spiko.io/documentation/tokenization/addresses/). Its [transfer documentation](https://docs.spiko.io/documentation/tokenization/transfers/) requires approved addresses, and its [Stellar implementation](https://github.com/spiko-tech/stellar-contracts/blob/main/contracts/token/src/contract.rs) uses a separate permission manager rather than relying only on Stellar Asset Contract authorization. Spiko was not located as a classic Stellar issuer in the dated `docs/market.md` check; its tokens appear to be Soroban-native, so the classic issuer flag table does not cover them.

**What works today:** Perihelion's current issuer checks call Stellar Asset Contract operations (for example the authorization check in `cover.register_redeemer` and the optional issuer-controller's SAC admin handover). Those checks are designed for classic Stellar assets wrapped by a Stellar Asset Contract. They have not been tested against Spiko's token contract, permission manager or redemption manager.

**What a Spiko integration would require:**

- An explicit compatibility assessment of Spiko's token contract, permission manager and redemption manager against Perihelion's cover, escrow and issuer-controller calls.
- Potentially a dedicated adapter that queries and uses Spiko's permission manager for holder approval and registration instead of the Stellar Asset Contract `authorized`/`set_authorized` operations.
- A decision on how Spiko redemption-manager timing interacts with Perihelion's 17,280-ledger redemption delay and the cover's pooled redemption rate.
- Tests against the actual Spiko contract interfaces before any claim that the integration works.

**Status:** no Spiko approval, partnership or integration exists; current Perihelion contracts should not be described as compatible with Spiko without the adapter work and tests above.

## 4. Decisions to seek from prospective participants

When the owner authorizes outreach, record dated answers, including objections and refusals, and distinguish feedback, testnet participation, pilot interest and binding commitments:

- **Borrower:** would it use this financing, for how long, and at what cost?
- **Reserve desk:** what minimum premium, acquisition discount and exposure limit would it require?
- **Issuer or transfer agent:** would it permit the escrow, the cover and the indirect exposure created through a seized NOTE position?

An independent desk funding even one properly authorized test transaction would be stronger evidence than another internally funded demonstration. None exists yet.
