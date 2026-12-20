# Market fit and positioning

All market sources below were accessed or queried on **2026-12-19** unless a publication date is given. Confidence labels: **P** = primary (API, on-chain, official site), **S** = secondary (news or third party repeating a primary), **V** = vendor or interested party. Derived arithmetic is labelled. "Not found" means searched and no source located; it is not proof of absence. A "search snippet only" item is marked and is not treated as a confirmed fact.

Code references are to this checkout.

## 1. The gap, in numbers

### Stellar RWA value against Blend

| Figure | Value | Date | Confidence | Source |
|---|---|---|---|---|
| RWA "distributed asset value" on Stellar | $4.92B (-0.67% over 30d) | live, 2026-12-19 | P | [rwa.xyz Stellar](https://app.rwa.xyz/networks/stellar) |
| RWA "represented" asset value | $77.41M | live, 2026-12-19 | P | same |
| RWA count / holders | 86 / 24,106 (-8.42% over 30d) | live, 2026-12-19 | P | same |
| Whole-network RWA, all chains | $41.57B distributed | live, 2026-12-19 | P | [rwa.xyz](https://app.rwa.xyz/) |
| Blend Pools V2 TVL | $97,225,499 | live, 2026-12-19 | P | [DefiLlama `blend-pools-v2`](https://api.llama.fi/protocol/blend-pools-v2) |
| Borrowed (`Stellar-borrowed`, reported separately) | $12,031,892 | live, 2026-12-19 | P | same |
| Blend token value breakdown (`tokensInUsd`) | XLM $83.6M; USDC $13.57M; EURC $50.3K; CETES $8.2K; TESOURO $551; PYUSD $270 | live, 2026-12-19 | P | same |
| Blend pools accepting RWAs | "just above $2M" TVL (RWAs not named) | Aug 2026 | V | [RedStone blog](https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/); repeated by [crypto.news](https://crypto.news/stellars-3b-rwa-market-faces-a-2m-defi-gap/) |
| Stellar DeFi value | $259.13M (RedStone blog); The Defiant attributes $213M to RedStone (unreconciled); DefiLlama ~$238M (search snippet only) | Aug 2026 | V / S | [RedStone blog](https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/); [The Defiant](https://thedefiant.io/news/defi/stellar-rwa-3-billion-defi-tvl-gap-redstone-report); [DefiLlama research](https://defillama.com/research/spotlight/infrastructure-behind-stellar-rwa-boom) (search snippet only, page returned 403) |
| Gap | RWA ~14x DeFi using RedStone's figures | Aug 2026 | S (derived from vendor figures) | The Defiant link above |

### RedStone's October 2026 research and the obstacle issuers name

[RedStone's 16 October 2026 research](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) reports figures on a different observation date and with potentially different definitions from the rwa.xyz live figure above. Keep them separate:

| Measure | Amount | Source |
|---|---:|---|
| Distributed real-world assets on Stellar | $3.56B | [RedStone research](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) |
| Posted as lending collateral | $4.2M | same |
| Calculated lending utilization | **0.118%** | same |
| RWA value without an on-chain trading market | **83%** | same |

The hackathon's later material describes more than $5 billion in tokenized assets; that is another observation and definition, not the same measure as either figure above.

Most importantly, **Templar's own co-founder identified approved liquidation participants and dependable redemption as obstacles to lending against restricted fund tokens** (RedStone research, 16 October 2026). That validates the problem Perihelion addresses and corrects an earlier version of this document that treated pricing as the only obstacle. Pricing remains an acknowledged barrier too: RedStone reports 47 feeds on Stellar, 18 SEP-40 compliant, and names pricing as a barrier to RWA collateral ([RedStone blog](https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/); repeated by [crypto.news](https://crypto.news/stellars-3b-rwa-market-faces-a-2m-defi-gap/)). Perihelion must address both the liquidation/delivery problem and pricing; on this branch it has no production price guard.

Derived from the DefiLlama row: XLM is about 86% of priced Blend token value, and the only RWA tokens visible in Blend TVL are Etherfuse CETES and TESOURO at about $8.8K combined (derived). The [DefiLlama adapter](https://raw.githubusercontent.com/DefiLlama/DefiLlama-Adapters/main/projects/blend-pools-v2/index.js) sums balances of every pool deployed by the Blend v2/v2.1 factories, so it covers all factory pools; tokens DefiLlama cannot price would be omitted. Separately, the [DefiLlama yields listing](https://yields.llama.fi/pools) shows only "Fixed Pool" and "YieldBlox Pool" for this project (about $11.7M of the $97M), so it is a partial pool list, not a full one.

**Figures that conflict (disclose all of them):**

- **Stellar RWA size.** rwa.xyz reports $4.92B live today. A [Cointelegraph article](https://cointelegraph.com/news/stellar-tokenized-rwa-market-nears-4b-after-fourfold-2026-growth) dated 2026-08-29 cites the SDF-run Dune dashboard (`dune.com/stellar/rwas`) at $3.996B on 29 August 2026, up about 360% from $868.8M at end-2025. A search snippet cites $5.01B on 3 November 2026 (page not fetched). These are different measures and dates; this document quotes rwa.xyz with its live date.
- **Stellar DeFi TVL.** Three figures appear for August 2026: $259.13M (RedStone), $213M (The Defiant's attribution to RedStone), and ~$238M (DefiLlama, search snippet only). No source reconciles them.
- **Blend TVL over time.** About $12.1M in May 2025 (DefiLlama API), more than $80M in early 2026 (Stellar blog citing DefiLlama), $127M in August 2026 (RedStone's figure, not DefiLlama), and $97,225,499 live today.
- **BENJI on Stellar.** rwa.xyz shows $1.2B across 4 assets; Franklin's [Stellar case study](https://stellar.org/case-studies/franklin-templeton) says $605M on Stellar as of 2026-10-06 (and $654M undated, $2B all chains); Cointelegraph reported $546M on 2026-08-27; RedStone reported $460M. The likely difference is asset set and date, but no source reconciles them.

### Which large issuers gate holders

Live Horizon account flags were queried on 2026-12-19 for each issuer account; issuer identity was matched to that issuer's own `https://<home_domain>/.well-known/stellar.toml`, excluding look-alike assets from other accounts. Flag semantics: [Stellar docs, control asset access](https://developers.stellar.org/docs/tokens/control-asset-access).

| Issuer (home_domain) | Asset | `auth_required` | `auth_revocable` | `clawback` |
|---|---|---|---|---|
| Franklin Templeton (franklintempleton.com) `GBHNGLLI...7HZIW5` | BENJI | **YES** | **YES** | **YES** |
| WisdomTree (stellar.wisdomtree.com) `GB3ZUC7F...7RL36VF` | WTSY | **YES** | **YES** | **YES** |
| Ondo (ondo.finance) `GAJMPX5N...TADAZ6` | USDY | no | YES | YES |
| Etherfuse (etherfuse.com) `GCRYUGD5...4LATMYWC` | CETES, USTRY, TESOURO | no | YES | YES |
| Paxos (token-metadata.paxos.com) `GDQE7IXJ...ZTU2V5` | PYUSD | no | YES | YES |
| Circle (circle.com) `GA5ZSEJY...K4KZVN` / `GDHU6WRG...4ITNPP2` | USDC / EURC | no | YES | no |
| Matrixdock (xaum.stellarmaster.com) `GC2JDS2F...OZ272IXAUM` | XAUm | no | no | no |

Source for flags: `https://horizon.stellar.org/accounts/<issuer>`, 2026-12-19, P. The two auth-required issuer accounts are Franklin BENJI `GBHNGLLIE3KWGKCHIKMHJ5HVZHYIK7WTBE4QF5PLAKL4CJGSEU7HZIW5` and WisdomTree WTSY `GB3ZUC7FGDEEBXY3BDEJWMPNGBFA66YRI4QQT6PBO3ZT6F33S7RL36VF`; each was checked against that issuer's own stellar.toml file. Look-alike BENJI and USDY assets from other accounts were excluded. WisdomTree's [Stellar issuer metadata](https://stellar.wisdomtree.com/.well-known/stellar.toml) also identifies WTGXX using asset code **WTGX**; keep it separate from the WTSY example here. The WTGXX issuer account and flags were not fetched in this dated check, so they are missing coverage, not a confirmed flag row. Spiko, Realiz, Tradable, VuMe and Centrifuge deRWA were not located as classic issuers; they may be Soroban-native tokens (unverified, not found).

The dated machine-readable appendix with issuer identifiers, flags, reserve membership, recorded valuations, missing coverage and calculation method is [docs/market-evidence.json](market-evidence.json).

Derived summary: of 7 issuers (8 accounts, Circle has two), **2 of 7 are auth-required (Franklin, WisdomTree), 6 of 7 are revocable, and 5 of 7 have clawback enabled**. Only auth-required tokens strictly block an unauthorized Blend pool from holding them. Revocable-only tokens can sit in a pool, but the issuer can freeze or claw back the pool's trustline.

- **Franklin BENJI:** Franklin says the controls were required at token level and that unauthorized wallets cannot receive BENJI ([case study](https://stellar.org/case-studies/franklin-templeton)). [stellar.expert](https://api.stellar.expert/explorer/public/asset?search=BENJI) live API: 2,604 trustlines, 1,413 authorized, 1,019 funded.
- **WisdomTree WTSY:** live stellar.expert API: 31,194 trustlines, 320 authorized, 64 funded. That is a small authorized holder base despite the large trustline count.

Largest issuers on the rwa.xyz league table (live 2026-12-19; value labels as shown; the page does not say whether the table is distributed or represented value; [rwa.xyz Stellar](https://app.rwa.xyz/networks/stellar)):

| Platform | Assets | Value |
|---|---|---|
| Spiko | 9 | $2.4B |
| Franklin Templeton BENJI | 4 | $1.2B |
| Ondo | 1 (USDY) | $542.0M |
| Realiz | 1 | $500.0M |
| Circle | 2 | $404.8M |

WisdomTree, Etherfuse and Centrifuge are not in the top five shown. Other Stellar issuers as of August 2026 (S, Cointelegraph): Tradable $548M, with plans for up to $1B of private credit ([Stellar press release](https://stellar.org/press/tradable-agrees-to-bring-up-to-usd1-billion-in-tokenized-private-credit-assets-to-stellar), undated, mentions "interoperable and composable" but no DeFi or collateral use); Etherfuse CETES/TESOURO/USTRY non-US sovereign debt on Stellar about $490M as of 2026-08-20, which includes Etherfuse; Centrifuge deJTRSY ~$7.6M and deJAAA ~$7.6M on Stellar (14 and 37 trustlines) per the RedStone blog (V).

### What this means for Blend collateral and liquidation

**Not found:** a live Blend pool accepting an auth-required RWA today. The basis is the aggregate token composition across all factory pools from DefiLlama (no BENJI or WTSY in the priced list) and the absence of any named RWA pool in RedStone or crypto.news; it is not a per-pool reserve check, and Blend's app pool list was not obtained. The only RWA tokens visible in Blend TVL are Etherfuse CETES/TESOURO at about $8.8K combined, and those issuer flags are not auth-required. [Blend's docs](https://docs.blend.capital/pool-creators/general) say nothing on RWA, trustlines, authorization or liquidation of permissioned assets: pool creators pick assets, oracle and backstop take rate, and new markets need no DAO approval, only a backstop deposit threshold. [Centrifuge's Stellar launch release](https://stellar.org/press/centrifuge-brings-derwa-to-stellar-launching-with-usd20m-into-dejtrsy-and-dejaaa) lists "Blend: lending and borrowing using deRWAs" as a day-one partner; it does not say whether the deRWAs are permissioned.

On this branch, gate (b) (`before_unapproved_filler_wins_and_token_stays_in_pool`, `gates/src/gate_b.rs`) shows what a stock Blend v2 pool listing GATED directly does: an approved holder supplies 1,000 GATED and borrows 850 USDC; at price 0.90 a stranger with no authorization fills the liquidation auction, holds the GATED collateral position and borrows 100 USDC against it. Issuer authorization blocks withdrawal, not the position, and the pool's GATED balance is unchanged. Also, with auth required, the Blend pool contract cannot receive GATED at all until the issuer calls `set_authorized(pool, true)`; otherwise the Stellar Asset Contract returns error 11 ([docs/GATES.md](GATES.md)). An issuer listing GATED directly would therefore have to authorize the pool contract, and the issuer's clawback would still sit over collateral held by that pool. Perihelion avoids putting GATED in the pool at all (section 2).

## 2. How the rest of the market solves it

### Pre-approved liquidators elsewhere

| Protocol | Size / evidence | Permissioned collateral and liquidation | Source |
|---|---|---|---|
| Aave Horizon RWA | DefiLlama TVL $225.2M (field `Ethereum`), `Ethereum-borrowed` $117.7M, live 2026-12-19; largest TVL tokens JAAA $78.7M, MGLOBAL $49.7M, HINC $10.1M, USTB $7.4M, MWIN $6.5M, USCC $1.8M | Only issuer-allowlisted users supply; non-transferable aTokens; **liquidators must be allowlisted**; Chainlink NAV bounds protect against bad prices; issuers can migrate positions or block new borrowing | [DefiLlama `aave-horizon-rwa`](https://api.llama.fi/protocol/aave-horizon-rwa); [Aave Horizon docs](https://aave.com/docs/aave-v3/horizon) |
| Euler V2 + Securitize (VBILL, STAC) | Euler V2 $169.5M total (all assets, not RWA-only), live 2026-12-19; no RWA-only TVL given | Collateral-only ERC-4626 vault + EVC; cross-owner moves only via liquidation and the recipient must pass Securitize checks; **liquidation through one approved third-party liquidator whitelisted by KPK/Securitize**; published 2026-06-01 | [Euler blog](https://euler.finance/blog/building-lending-markets-for-permissioned-assets-with-securitize); [DefiLlama `euler-v2`](https://api.llama.fi/protocol/euler-v2) |
| RedStone Settle | Vendor post dated 2026-04-28; no live TVL claimed | **Auction among KYC-verified solvers whitelisted per RWA token**; atomic T+0 close; the solver absorbs the redemption wait. RedStone states transfer restrictions shrink the pool of possible liquidators, some redemption windows are 60 to 180 days, and "lenders can't safely accept RWA collateral at meaningful loan-to-value ratios" | [RedStone Settle post](https://www.redstone.finance/blog/redstone-settle-bringing-instant-settlement-to-real-world-assets-liquidations/) (V) |

The Block's research adds that RWA tokens vary in liquidity, redemption mechanics and issuer structure, and thin secondary markets could sell below NAV ([The Block research](https://www.theblock.co/research/tokenization/rwas-as-collateral-the-new-primitive-411461)).

**The common pattern across Horizon, Euler/Securitize and Settle is one or more pre-approved liquidators per token.** None of those fits an unmodified Blend v2 pool, where anyone can fill a liquidation auction. That is Perihelion's gap. No verified deployed pool on Stellar was found combining all five pieces on unmodified Blend; see the competitive landscape above and the honest novelty statement below.

### Perihelion's answer, taken from the code

Perihelion keeps Blend v2 unmodified and moves the permission boundary to a restricted receipt token, NOTE. Four pieces do the work.

**1. The buyer's USDC reserve is committed before the loan opens.** `cover.open_loan(borrower, buyer, reserve, maturity)` requires both buyer and borrower authorization, rejects `buyer == borrower` and `reserve <= 0`, and deploys a per-loan `covered-escrow` (`contracts/cover/src/lib.rs:284-361`). The escrow constructor pulls `reserve` USDC from the buyer into the escrow (`contracts/covered-escrow/src/lib.rs:349-381`). The reserve is not supplied to Blend and is not lent to anyone except through loan settlement. Before `open`, only the buyer can call `cancel`, which returns the reserve and marks the escrow `Settled` so it can never open (`contracts/covered-escrow/src/lib.rs:432-442`). `open` rejects `borrow_amount > reserve` with `ReserveBelowLoan` (`contracts/covered-escrow/src/lib.rs:391-393`), and the reserve backs one loan only (`second_loan_needs_its_own_reserve`).

**2. NOTE is the only collateral Blend sees, on an unmodified Blend v2 pool.** The escrow imports Blend's pinned `blend-wasm/pool.wasm` directly (`contracts/covered-escrow/src/lib.rs:52-55`; hashes in `blend-wasm/SHA256SUMS`, pool hash `a41fc53d...ec1350e`). In `open`, the borrower sends GATED to the escrow, the cover mints the same amount of NOTE to the escrow (`mint_for` refuses to mint more than the GATED the escrow actually holds, `contracts/cover/src/lib.rs:364-380`), and the escrow supplies NOTE (request type 2) and borrows USDC (request type 4) in one Blend `submit` (`contracts/covered-escrow/src/lib.rs:386-428`). GATED never enters the pool; it stays in the per-loan escrow or the cover's shared redemption pool. NOTE `l_factor` must be zero in both `cover.open_loan` (`contracts/cover/src/lib.rs:314-316`) and `escrow.open` (`contracts/covered-escrow/src/lib.rs:395-398`), and the pool admin must be the configured governor (`contracts/cover/src/lib.rs:307-313`). NOTE only allows transfers between the pool and a holder registered by the cover (`check_transfer`, `contracts/note/src/lib.rs:171-176`); only the cover (the minter) can mint or register a holder (`contracts/note/src/lib.rs:294-319`).

**3. Liquidators who receive NOTE redeem it through the cover's shared pool.** An outsider can fill a Blend liquidation auction and receives the seized NOTE position plus matching USDC debt. Because the outsider is not a registered NOTE holder, it cannot withdraw NOTE from the pool (`NotAllowed`; gate (e) `note_is_accepted_as_blend_reserve`, `gates/src/gate_e.rs`; `outsider_fill_cannot_take_note_or_gated`, `gates/src/attacks.rs`). Anyone may call `escrow.sync_orphans()` while the loan is `Open` or `Settled` (`contracts/covered-escrow/src/lib.rs:447-454`; `repay` and `settle` do the same). The escrow computes its orphaned NOTE as cover outstanding minus the NOTE it still holds as Blend collateral (rounded up), tries to transfer up to that amount of escrow GATED, excluding any held for the borrower. If the backing can move or is zero, it calls `cover.pool_orphans` (`contracts/covered-escrow/src/lib.rs:331-344`). The cover recomputes the orphan count from Blend's position itself and adds the orphans to `pooled_notes` and the moved GATED to `pooled_gated` (`contracts/cover/src/lib.rs:206-223`, `414-433`). A failed positive transfer leaves orphans outstanding and GATED reserved in the escrow. Explicit sync returns `SyncBlocked` (9), while settlement can still close (`settle_succeeds_with_escrow_deauthorized`, `settle_succeeds_with_cover_deauthorized`).

**4. Only registered, issuer-authorized redeemers can take GATED out of the shared pool.** `cover.register_redeemer(holder)` requires the holder's authorization and checks that the issuer has authorized the holder on GATED (`StellarAssetClient::authorized(&holder)`), then registers the holder with NOTE (`contracts/cover/src/lib.rs:506-516`; `unauthorized_outsider_cannot_register_or_withdraw_note`). The holder withdraws NOTE from the pool, then calls `cover.request_redeem(holder, amount, min_payout)` (holder auth; burns `amount` NOTE immediately; caps pending requests at the unrequested pool; sets a 17,280-ledger, about one-day, delay; `contracts/cover/src/lib.rs:519-558`). After the delay anyone may call `cover.complete_redeem(holder)`, which pays the holder `amount * pooled_gated / pooled_notes`, rounded down, where `pooled_gated` is capped by the GATED the cover actually holds (`contracts/cover/src/lib.rs:227-235`, `592-629`). A payout below `min_payout` or equal to zero reverts and the request stays pending. The holder can call `cancel_redeem(holder)` to recover their NOTE and release the pending reservation (`contracts/cover/src/lib.rs:564-586`). A new request starts a new delay. If the issuer deauthorizes the holder before completion, the GATED transfer to the holder fails; the holder must be authorized on GATED to receive the payout.

**Issuer control.** The issuer keeps the GATED Stellar Asset Contract flags (auth required, revocable, clawback) and can authorize or deauthorize the cover, any escrow or any holder, and can claw back GATED from an escrow or the cover's pooled balance. The issuer controller is in this checkout. Its recorded testnet run used a stand-in cover (see [docs/submission.md](submission.md)). On this branch the issuer's on-chain control is the Stellar Asset Contract flags plus the authorization checks in `cover` (`open_loan` at `contracts/cover/src/lib.rs:301-305` and `register_redeemer` at `506-516`). `repay` and `settle` tolerate a blocked orphan-backing transfer. Explicit `sync_orphans` returns `SyncBlocked` (9) while a positive transfer is blocked. If a deauthorized escrow cannot return the borrower's excess GATED on repayment, it holds that amount for the borrower's `withdraw_gated()` call. A clawback on one loan does not touch other borrowers or buyers, and orphaned-NOTE holders share a pool clawback loss pro rata (`clawback_on_one_loan_is_isolated`, `cover_clawback_loss_is_shared_pro_rata`).

**Precisely what is permissionless and what still needs issuer authorization:**

| Action | Who can call / what is needed | Code or test |
|---|---|---|
| Fill a Blend liquidation auction after Blend's auction delay | Anyone; no issuer authorization needed to fill and hold the NOTE position and debt | Blend behavior, gate (b) and gate (e) tests |
| `escrow.sync_orphans()` | Anyone, while loan is `Open` or `Settled`; `repay` and `settle` also call it | `contracts/covered-escrow/src/lib.rs:447-454`, `331-344`; `sync_orphans_is_idempotent` |
| `escrow.settle(caller, max_topup)` | Borrower at any time; anyone else only while a liquidation auction is live or after maturity; caller signs and pays any required top-up | `contracts/covered-escrow/src/lib.rs:577-733`; `stranger_cannot_force_healthy_exit` |
| `cover.complete_redeem(holder)` | Anyone after the 17,280-ledger delay; always pays the holder; no auth entries | `contracts/cover/src/lib.rs:592-629`; `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder` |
| `cover.open_loan` | Buyer and borrower both authorize; **issuer must have authorized the cover on GATED once**; pool admin must be the governor and NOTE `l_factor` must be zero | `contracts/cover/src/lib.rs:284-316`; `open_loan_rejects_unauthorized_cover`, `open_loan_requires_governor_admin` |
| `escrow.open` | Borrower authorizes and deposits GATED; **issuer must have authorized this loan's escrow on GATED** for the escrow to receive GATED | `contracts/covered-escrow/src/lib.rs:386-428`; [SECURITY.md](../SECURITY.md) issuer powers |
| `register_redeemer` then withdraw NOTE and `request_redeem` | Holder authorizes; **issuer must have authorized the holder on GATED** at registration, and the holder must be authorized at payout to receive GATED | `contracts/cover/src/lib.rs:506-558`; `unauthorized_outsider_cannot_register_or_withdraw_note`, `redeem_stranger_cannot_burn_holders_note` |
| `escrow.cancel()` / `escrow.claim()` | Buyer only (`cancel` only while `Funded`; `claim` after `Settled`) | `contracts/covered-escrow/src/lib.rs:432-442`, `742-772` |
| `escrow.repay(max_amount)` | Borrower only, while `Open` | `contracts/covered-escrow/src/lib.rs:463-546` |
| Revoke / deauthorize / clawback | Issuer only, through GATED's Stellar Asset Contract flags | [SECURITY.md](../SECURITY.md) issuer powers; `revoked_buyer_cannot_block_settlement`, `settle_succeeds_with_escrow_deauthorized` |

In short: **filling a liquidation is permissionless, closing the loan is permissionless in distress or after maturity, and pooling orphans is permissionless; taking GATED out of the pool is not.** The issuer must authorize the cover once, each loan escrow once, and each redeemer once on GATED. The governor also constrains changes to listed NOTE and cash reserves and bounds `min_collateral` and `max_positions`. The owner can change `backstop_take_rate` and set emissions config (`contracts/pool-governor/src/lib.rs:157-216`).

## 3. Competitors on Stellar, stated honestly

### Ascend

- **Known:** Ascend (PSG Digital) offers ERC-3643 permissioned credit vaults and describes itself as the first compliant credit market infrastructure for onchain regulated RWA collateral. The Stellar Development Foundation made a $1M strategic investment; press coverage dates it to May 2026 while the SDF page itself is undated ([SDF press release](https://stellar.org/press/stellar-development-foundation-makes-strategic-investment-in-ascend-to-accelerate-compliant-rwa-infrastructure-development)). SDF also joined the ERC-3643 Association to bring ERC-3643 to non-EVM chains such as Stellar ([SDF page, undated](https://stellar.org/press/stellar-development-foundation-joins-erc3643-association)).
- **Unconfirmed:** a search-snippet-only report (page not fetched) says Ascend Markets and M1X Global ran an onchain repo on Stellar, 72 hourly rolls, 16 to 19 October 2026. Treat that as unverified.
- **How Perihelion differs:** Ascend is a separate permissioned vault stack built around ERC-3643. Perihelion does not build a vault or lending market of its own; it layers a restricted receipt token, per-loan escrow and buyer-pre-funded exit on an unmodified Blend v2 pool. Its permission boundary is issuer authorization on GATED at the cover, escrow and redeemer level, not ERC-3643 identity checks inside a vault. Perihelion's covered market is not deployed on testnet yet; Ascend has SDF funding and press coverage.

### Templar Lending

- **Known:** Templar Lending is live on Stellar. DefiLlama reports $19.8M total, $10.8M on Stellar, and $9.47M borrowed on Stellar (live 2026-12-19, [DefiLlama `templar-lending`](https://api.llama.fi/protocol/templar-lending)); tokens include DEJAAA at $4.2M. Templar says it lists deJAAA, deJTRSY, CETES and USTRY with RedStone feeds ([RedStone blog](https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/)).
- **Unconfirmed / not found:** whether deJAAA and deJTRSY on Stellar are transfer-restricted was not found. An earlier snippet claim that Templar's markets use "freely transferable" RWAs and an April 1, 2026 launch date could not be confirmed and is dropped. Templar's co-founder identified approved liquidation participants and dependable redemption as obstacles to lending against restricted fund tokens ([RedStone research, 16 October 2026](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)); pricing is also named as a barrier in other RedStone material.
- **How Perihelion differs:** Templar already has live Stellar RWA lending and borrowed balances; Perihelion has no live TVL. Perihelion does not run its own pool, it uses Blend v2. Perihelion replaces raw RWA collateral with restricted NOTE, requires no issuer authorization to fill a liquidation, and commits buyer reserve cash toward conditional settlement (not a guaranteed exit price) instead of relying on secondary-market liquidity. Templar lists assets that can sit in its markets with RedStone feeds; for revocable-only or open-trustline assets, Perihelion's extra issuer-gating step is a cost with little benefit for the borrower. Templar Precept's 2027 roadmap also names compliance hooks and restricted liquidation, which reduces the distance between the two approaches.

### The wider competitive landscape

The following products already exist or have published plans. None is a verified deployed equivalent combining open auction participation, restricted underlying custody, precommitted cash, independent settlement and delayed delivery on unmodified Blend, but they narrow the originality claim and must be named honestly.

| Existing product | What already exists | Where Perihelion can differentiate |
|---|---|---|
| [Templar Precept](https://www.templarfi.org/blog/precept) | Live configurable lending markets and professional liquidators; compliance hooks and restricted liquidation appear in its 2027 roadmap. | Preserve an open Blend auction while controlling eventual underlying delivery. |
| [Ascend](https://stellar.org/blog/foundation-news/meridian-2026-institutional-briefing) | Institutional repo on Stellar mainnet, including reported hourly rolling transactions. | Integrate with an existing general-purpose lending protocol through reusable contracts. |
| [RedStone Settle](https://www.redstone.finance/instant-settlement/) | Qualified liquidity providers and immediate exits for assets with delayed redemption. | Commit cash to an individual loan before distress and show how the position closes under issuer restrictions. |
| [Symbiotic Liquid Lane](https://resources.symbiotic.fi/closing-the-liquidation-gap-in-onchain-rwa-lending-with-redstone) | Productive committed capital for liquidation obligations. | Show a simpler, directly inspectable reserve with exact cash availability and explicit economic cost. |
| [Euler and Securitize](https://www.euler.finance/blog/building-lending-markets-for-permissioned-assets-with-securitize) | Restricted collateral wrappers and approved liquidation counterparties. | Let an unapproved bidder acquire a Blend position while keeping the underlying shares behind issuer approval. |
| [Keyring Unwind](https://docs.keyring.network/unwind/liquidations/auctions) | Auctions producing deferred claims against redemption proceeds. | Show a Blend position carrying collateral and debt, followed by controlled delivery of the actual underlying asset. |
| [Leontief](https://github.com/monalika-walia/Leontief) | Published Stellar restricted-asset adapter and lending prototype. | Show complete execution against unmodified Blend, including funded settlement and pooled redemption. |
| [Blend V3 proposals](https://github.com/blend-capital/blend-contracts-v2/discussions/55) | Proposed permissioned hooks and additional regulated-asset support. | Deliver a working example on the existing Blend v2 stack. |
| [Alula](https://docs.alula.finance/tech-docs/upcoming-capabilities) | Planned permissioned and quote-based RWA liquidation. | Demonstrate the actual transaction sequence and failure recovery today. |
| [Pontoro](https://stellar.org/press/tokenization-gave-private-assets-rails-pontoro-is-building-the-liquidity-layer) | Pooled private-asset liquidity with inventory-sensitive pricing. | Show loan-specific cash commitments and separate issuer-controlled delivery. |

The other products in the supplied digest, including Splyce, XOXNO, Legasi and Kinetic, reinforce the breadth of lending activity. Available evidence does not establish that they implement Perihelion's full mechanism or that they are competing in Full Orbit.

**Honest novelty statement:** we found no verified deployed equivalent combining all five pieces on unmodified Blend. That does not justify claiming worldwide or Stellar-wide first status. The surviving central idea is the combination of open auction participation, restricted underlying custody, precommitted cash, independent settlement and delayed delivery.

### Other context

- **Centrifuge:** its Stellar launch release names Blend as a day-one deRWA partner ([release, undated](https://stellar.org/press/centrifuge-brings-derwa-to-stellar-launching-with-usd20m-into-dejtrsy-and-dejaaa)); it does not say whether the deRWAs are permissioned. Centrifuge's own Stellar deJTRSY and deJAAA are about $7.6M each per the RedStone blog (V). Centrifuge's TVL elsewhere is unverified here: DefiLlama shows 0 in the RWA category, while a Coinpaprika education page (~$1.635B, August 2026) and a TechFlow article (fund sizes down 40% to $931M in Q3) are search-snippet only, pages not fetched.
- **Morpho / Maple:** Morpho Blue shows $8.65B total live on DefiLlama ([API](https://api.llama.fi/protocol/morpho-blue)); RWA deposits of $2.145B and RWA loans of $894M (2026-10-28) come from a [KuCoin flash](https://www.kucoin.com/news/flash/morpho-s-rwa-markets-reach-2b-deposits-894m-loans-as-tokenized-credit-grows) republishing a Morpho dashboard, not independently opened. Maple shows $1.61B TVL live ([API](https://api.llama.fi/protocol/maple)), Ethereum borrowed $598.6M; its permissioned-RWA liquidation approach was not researched and not found.
- **Securitize sToken:** DefiLlama tracks 0 TVL; VBILL $61M AUM and ~30 wallets are from The Block via search snippet (2026-05-28, page not fetched). Liquidation through a KPK/Securitize-approved liquidator is from the Euler post; a claim that investors are "pre-verified at deposit" comes from a 4pillars snippet only.

## 4. Counter-evidence, and our answer

### The counter-evidence

- **Demand on Blend itself is unproven.** RWA-accepting Blend pools hold just above $2M (RedStone blog, V, Aug 2026) against $4.92B of Stellar RWA today (rwa.xyz live 2026-12-19); Dune reported $4.0B on 2026-08-29 (Cointelegraph citing Dune) and a search snippet cites $5.01B on 2026-11-03 (not fetched). Even open-trustline RWAs barely appear: DefiLlama shows Etherfuse CETES and TESOURO in Blend at under $9K combined (derived), and those issuers are not auth-required.
- **Pricing and permissioned liquidation are both named barriers.** Templar's co-founder identified approved liquidation participants and dependable redemption as obstacles to lending against restricted fund tokens ([RedStone research, 16 October 2026](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)). RedStone also reports 47 feeds on Stellar, 18 SEP-40 compliant, and names pricing as a barrier to RWA collateral ([RedStone blog](https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/); repeated by [crypto.news](https://crypto.news/stellars-3b-rwa-market-faces-a-2m-defi-gap/)). Perihelion addresses liquidation participation and delivery, but it must show a production price guard too; on this branch it does not have one.
- **Existing Stellar paths to RWA credit.** Ascend (SDF-funded, permissioned collateral stack), Templar Lending (live, $10.8M Stellar TVL, $9.47M Stellar borrowed per DefiLlama live 2026-12-19), and the wider competitive landscape above already serve or target this market.
- **Issuer adoption is unproven.** No issuer is on record authorizing a contract or pool address for an auth-required token. Franklin and WisdomTree were not found stating that they want Stellar DeFi collateral. WTSY has only 320 authorized trustlines out of 31,194 (live stellar.expert API). Auth-required BENJI has 1,413 authorized out of 2,604 trustlines. We demonstrate an issuer-controlled test asset and publish [integration assessments](pilot.md) for WisdomTree and Spiko; no regulated issuer integration exists.
- **Oracle risk is a known Blend failure mode.** A February 2026 oracle compromise hit the YieldBlox pool; Blend and DeFindex teams returned 100% of lost funds ([Stellar blog](https://stellar.org/blog/ecosystem/what-the-defi-is-happening-on-stellar)).

### Our answer

**The buyer's reserve commits cash toward conditional settlement before the loan opens.** The buyer transfers the full USDC reserve into the per-loan escrow at `open_loan` and can only withdraw it by `cancel` before `open`. After `open`, `settle` uses the reserve (plus a caller top-up if the reserve is short) to repay Blend in one call, with or without a live auction (`open_then_settle_with_live_auction_buyer_claims_gated`, `repay_clears_live_auction_and_returns_gated`, `full_liquidation_fill_still_settles`, `decayed_bid_partial_fill_settles_through_bad_debt`). Settlement is available to the borrower at any time, and to anyone else only after maturity or while a liquidation auction is live, subject to funding and pool state; on an on-ice or frozen pool, ordinary exits with a live auction wait during elapsed ledgers 201-499 (`AuctionDecaying`) before clearing at 500+ or a whole-bid cover fill up to block 200. When `kept` is below the original collateral and debt exceeds `buyer_cap = min(reserve, reserve * kept / collateral_amount)`, the buyer's cost is capped at that share; the caller funds any excess above `usable`. `kept` is the remaining NOTE collateral converted to underlying and rounded up. If collateral remains and the auction lot covers all of it, the cover fills the rest from its own Blend position and Blend moves residual debt to the backstop (`contracts/covered-escrow/src/lib.rs:216-226`, `592-670`). See [buyer economics](ECONOMICS.md). In other words, the exit buyer is contracted in advance: settlement does not need to find a secondary buyer for GATED on short notice, which is the thin-market failure mode The Block and RedStone describe. That is committed reserve cash, not a guarantee of an exit price, a return, or delivery: delivery can remain pending until the issuer authorizes the recipient and backing is available.

### What remains a risk (do not overclaim)

- **No production price guard.** Perihelion prices nothing itself. Blend decides health and auction start from its configured oracle; local tests use Blend's mock oracle and set prices by hand to 1.00, 0.90 or 0.85, and the testnet oracle contract runs the same mock wasm and prices both assets at 1.00 ([README.md](../README.md), "What is mocked"). The reserve commitment solves exit liquidity, not mark accuracy. A production market still needs a real oracle and price guard, and the pricing objection stands until it has one.
- **Capital and buyer economics.** One reserve backs one loan and is locked until repayment or settlement. Repaying returns the reserve with no yield to the buyer; the buyer's only upside is the GATED received on settlement, and the contracts charge no fee. No named buyer, desk or LOI for this role has been located.
- **Liquidation still needs callers.** `settle`, `sync_orphans` and `complete_redeem` are permissionless, but someone has to send them; no fee or reimbursement pays a stranger or keeper ([SECURITY.md](../SECURITY.md) keeper responsibilities). The keeper in `keeper/` has a recorded local run and awaits testnet deployment. It simulates `sync_orphans` and skips sending on `SyncBlocked`. When authorization blocks a positive transfer, orphans wait in the escrow until sync succeeds.
- **Issuer dependence and clawback.** The issuer must authorize the cover once, each escrow per loan and each redeemer. It keeps clawback over GATED in escrows and in the pooled balance; a clawback from the cover's pooled GATED lowers the shared rate immediately, while a loss from an escrow enters the shared rate only after that loan's orphans are successfully synced, and borrowers and buyers stay isolated per loan. The cover holds pooled GATED in one market-wide custody balance. An issuer that does not want a permissioned integration will not use Perihelion. We demonstrate an issuer-controlled test asset and have integration assessments, not a regulated issuer integration.
- **Testnet deployment is in progress.** NOTE is deployed on testnet (tx `4af80239b0d1a2ffe4f158061f9d1ea8c601303a79ad8d09183a974e20edab4b`) as the earlier `7ced86fc` build. Its Blend reserve was queued on 2026-12-19 (tx `e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec`, ledger 6332884) and unlocks at `2026-12-26T13:47:55Z`. The reserve awaits application, and the cover, per-loan covered escrow and pool governor still need deployment; their expected addresses in `deployments/testnet.json` are deterministic precomputed addresses, not deployed contracts. The covered-loan flow has local evidence and awaits a recorded testnet run. The matched direct-versus-covered issuer-freeze experiment and liquidation-timing controls are pending. [Recorded testnet transactions](../scripts/testnet/gate_a.txs), [deployment status](submission.md#live-on-testnet-recorded-tx-only), [integration guide](integration.md).

## 5. First users and the path to them

The recommended first-customer story (a treasury holding permissioned money-market fund shares needing short-duration USDC after a primary-market processing cutoff), the reserve-provider decision sheet with illustrative numbers, and the WisdomTree and Spiko integration assessments are in [docs/pilot.md](pilot.md). They are a hypothesis and written assessment, not a signed pipeline or issuer partnership.

| Segment | Evidence they want it | Evidence against / gaps |
|---|---|---|
| RWA issuers with auth-required tokens (Franklin BENJI, WisdomTree WTSY) | Franklin says unauthorized wallets cannot receive BENJI and chose token-level controls; BENJI on Stellar was $605M at 2026-10-06 per Franklin's case study. An auth-required asset cannot simply be listed on a stock pool without the issuer authorizing that pool. WisdomTree's WTGXX FAQ discusses collateral and lending integrations, a 3:30 p.m. ET processing cutoff and time-based income allocation. | No statement found from Franklin or WisdomTree seeking Stellar DeFi collateral. No issuer on record authorizing a contract or pool address for an auth-required token. WTSY has only 320 authorized trustlines out of 31,194 (live stellar.expert). A "collateral program" mention appears in the sources but is undefined. No WisdomTree or Spiko approval or partnership exists; see [pilot.md](pilot.md). |
| Issuers already active in DeFi (Centrifuge, Etherfuse, Ondo) | Centrifuge and Anemoy say reliable standardized pricing is what lets protocols use RWAs as collateral (Quensel, RedStone blog). Templar already lists deJAAA, deJTRSY, CETES and USTRY with RedStone feeds. | They chose wrapper or open-trustline routes. Revocable-only tokens do not need Perihelion to enter a Blend pool; CETES/TESOURO already sit in Blend without it. |
| USDC lenders on Blend | USDC held by Blend pools is $13.57M; total borrowed across all tokens is $12.03M (DefiLlama live 2026-12-19); Aave Horizon has $117.7M borrowed against RWAs elsewhere, showing the asset class can support borrowing. | No evidence found that Blend USDC lenders are asking for RWA-backed yield. DefiLlama's partial yields listing shows Blend's Fixed Pool with $11.57M USDC and a USDC base APY of 0.00096 (as returned; treat with caution), and the pool composition is 86% XLM by value (derived). A Perihelion market needs a Blend pool listing NOTE as a reserve with `l_factor` zero. |
| Reserve buyers such as market makers, or the issuer itself | The pattern exists elsewhere: Aave Horizon allowlisted liquidators, Euler/KPK/Securitize's approved liquidator, and RedStone Settle solvers earn a spread while absorbing the redemption wait. An issuer could buy its own holders' liquidations to keep GATED inside its perimeter. | Nothing found on Stellar: no named buyer, market maker, desk or LOI located. A buyer takes GATED price and clawback risk, and the single-loan reserve locks capital. |
| Retail borrowers | Not found in the sources. | No evidence of retail demand for borrowing against gated fund shares. |

**Plainly: there is no named buyer, market maker or LOI yet, and no issuer on record authorizing a contract or pool address for an auth-required token.** The first-user case is a hypothesis supported by adjacent evidence (large gated asset base, off-Stellar RWA borrowing, permissioned-liquidation patterns), not a signed pipeline. We demonstrate an issuer-controlled test asset and publish integration assessments; we do not claim a regulated issuer integration.

### Concrete next steps

The Makefile, operator scripts, web app, keeper and issuer controller are integrated, along with the governor hardening (F9–F11) and the on-ice/frozen auction fix (F12). [Repository layout](../README.md#repository-layout), [security findings](../SECURITY.md), [integration guide](integration.md). The matched direct-versus-covered issuer-freeze experiment, the liquidation-timing controls and the mixed-fill regression are pending; do not claim their results until they are measured.

1. **Land the covered market on testnet.** Apply the queued NOTE reserve and deploy the remaining market on 26 Dec after the `2026-12-26T13:47:55Z` unlock. Record the testnet flow with `make demo` on 27 Dec and capture redemption completion with `make demo-complete` on 28 Dec. [Testnet runbook](testnet/runbook-dec26.md).
2. **Verify the operators on testnet.** Deploy and verify the keeper, wire the issuer controller to the deployed cover and seek an external audit.
3. **Add a production oracle and price guard.** Pick a real Stellar price source (RedStone already publishes 47 feeds on Stellar, 18 SEP-40 compliant) and bound prices or LTV the way Horizon uses Chainlink NAV bounds. Until this exists, the pricing objection stands.
4. **Add title-mode SDEX liability checks.** See the [README known limits](../README.md#known-limits).
5. **Run pilot conversations with the two named segments.** Approach auth-required issuers (Franklin, WisdomTree) with one concrete pilot: issuer authorizes the cover and an escrow, a holder borrows USDC, a reserve buyer commits the exit reserve. In parallel approach market makers or the issuer's own treasury as reserve buyers. No conversation, term sheet or LOI is claimed yet. See [docs/pilot.md](pilot.md).

## Source list

Market data:
- rwa.xyz Stellar: https://app.rwa.xyz/networks/stellar (live 2026-12-19); whole network: https://app.rwa.xyz/
- DefiLlama Blend Pools V2: https://api.llama.fi/protocol/blend-pools-v2 and adapter https://raw.githubusercontent.com/DefiLlama/DefiLlama-Adapters/main/projects/blend-pools-v2/index.js
- DefiLlama yields listing: https://yields.llama.fi/pools (partial pool list)
- DefiLlama Aave Horizon RWA: https://api.llama.fi/protocol/aave-horizon-rwa; Euler V2: https://api.llama.fi/protocol/euler-v2; Templar Lending: https://api.llama.fi/protocol/templar-lending; Morpho Blue: https://api.llama.fi/protocol/morpho-blue; Maple: https://api.llama.fi/protocol/maple
- Stellar Horizon account flags: https://horizon.stellar.org/accounts/<issuer> (2026-12-19); asset lookup https://api.stellar.expert/explorer/public/asset?search=<code>; flag semantics https://developers.stellar.org/docs/tokens/control-asset-access

Press, issuer and protocol sources:
- Cointelegraph, 2026-08-29: https://cointelegraph.com/news/stellar-tokenized-rwa-market-nears-4b-after-fourfold-2026-growth
- RedStone blog, Aug 2026: https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/
- RedStone research, 2026-10-16: https://www.redstone.finance/research/next-phase-rwa-stellar-2026/
- WisdomTree Stellar issuer metadata: https://stellar.wisdomtree.com/.well-known/stellar.toml
- WisdomTree WTGXX fund FAQ: https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/#page=3
- WisdomTree onchain secondary markets: https://www.wisdomtree.com/onchain/onchain-markets
- Spiko Stellar contract addresses: https://docs.spiko.io/documentation/tokenization/addresses/
- Spiko transfer documentation: https://docs.spiko.io/documentation/tokenization/transfers/
- Spiko Stellar token implementation: https://github.com/spiko-tech/stellar-contracts/blob/main/contracts/token/src/contract.rs
- Templar Precept: https://www.templarfi.org/blog/precept
- Symbiotic Liquid Lane: https://resources.symbiotic.fi/closing-the-liquidation-gap-in-onchain-rwa-lending-with-redstone
- Keyring Unwind: https://docs.keyring.network/unwind/liquidations/auctions
- Leontief: https://github.com/monalika-walia/Leontief
- Blend V3 proposals: https://github.com/blend-capital/blend-contracts-v2/discussions/55
- Alula: https://docs.alula.finance/tech-docs/upcoming-capabilities
- Pontoro: https://stellar.org/press/tokenization-gave-private-assets-rails-pontoro-is-building-the-liquidity-layer
- SDF 2026 strategy: https://stellar.org/foundation/strategy
- SDF DeFi security standards: https://stellar.org/blog/ecosystem/stellar-defi-security-standards-and-best-practices
- The Defiant: https://thedefiant.io/news/defi/stellar-rwa-3-billion-defi-tvl-gap-redstone-report
- crypto.news: https://crypto.news/stellars-3b-rwa-market-faces-a-2m-defi-gap/
- Stellar blog on DeFi: https://stellar.org/blog/ecosystem/what-the-defi-is-happening-on-stellar
- Franklin Templeton case study: https://stellar.org/case-studies/franklin-templeton
- Tradable press release: https://stellar.org/press/tradable-agrees-to-bring-up-to-usd1-billion-in-tokenized-private-credit-assets-to-stellar
- Centrifuge deRWA release: https://stellar.org/press/centrifuge-brings-derwa-to-stellar-launching-with-usd20m-into-dejtrsy-and-dejaaa
- Blend docs: https://docs.blend.capital/ and https://docs.blend.capital/pool-creators/general
- Aave Horizon docs: https://aave.com/docs/aave-v3/horizon; launch blog: https://aave.com/blog/horizon-launch
- Euler/Securitize post, 2026-06-01: https://euler.finance/blog/building-lending-markets-for-permissioned-assets-with-securitize
- RedStone Settle post, 2026-04-28: https://www.redstone.finance/blog/redstone-settle-bringing-instant-settlement-to-real-world-assets-liquidations/
- The Block research: https://www.theblock.co/research/tokenization/rwas-as-collateral-the-new-primitive-411461
- SDF Ascend investment: https://stellar.org/press/stellar-development-foundation-makes-strategic-investment-in-ascend-to-accelerate-compliant-rwa-infrastructure-development
- SDF ERC-3643 Association: https://stellar.org/press/stellar-development-foundation-joins-erc3643-association
- Morpho RWA figures, 2026-10-28 (secondary): https://www.kucoin.com/news/flash/morpho-s-rwa-markets-reach-2b-deposits-894m-loans-as-tokenized-credit-grows

Hackathon context:
- Stellar Hacks: Full Orbit (DoraHacks): https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail. The page returned HTTP 405 on 2026-12-19; details used above (organizer idea prompt "borrow against / exit tokenized RWAs") come from the owner's saved brief dated 2026-12-11 and were not re-verified today.
