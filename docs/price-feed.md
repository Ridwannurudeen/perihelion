# Guarded price feed

`contracts/guarded-feed` is a small oracle for Blend. It has no owner, no setter, no upgrade and no `poke`. It reads published prices, refuses doubtful ones and says why.

Blend asks `decimals()` and `lastprice(asset)`. The feed always answers 14 decimals and returns the lower median of its usable sources, stamped with the oldest source timestamp used, never with the current time. It also exposes:

- `status(asset)`: 0 live, 1 no price, 2 sources disagree, 3 below band, 4 above band.
- `rule(asset)`: the fixed sources, minimum source count, maximum age, spread limit and band.
- `first_price(asset)`: the price the band is centred on.

The status numbers stay fixed because the buyer-v2 escrow reads number 3.

## Settings

| Setting | Share in the live market | Share in covered-loan tests | Cash |
|---|---|---|---|
| Sources | Chainlink USPC NAV | same | RedStone USDC, Reflector USDC, Chainlink USDC |
| Least sources | 1 | 1 | 2 |
| Oldest allowed | 24 h | 24 h | 24 h |
| Sources may differ by | 0 (one source) | 0 | 1% |
| Band | 40% down, 10% up | 20% down, 10% up | 5% each way |

The live share band must reach past the 90% closing line, a fall of about 25% from a first price near 1.0426. The covered-loan tests use the narrower 20% down band.

## How a price is made

Each source is read in a way that is allowed to fail. A missing contract, a zero or negative price, a future timestamp, a reading older than 24 hours, unusable decimals and a wrong return type do not count as readings. SEP-40 decimals are read on every call because they can change. Sources are compared with `(highest - lowest) * 10_000 <= highest * max_spread_bps`, the rule `valuation-guard` uses. The lower median is returned.

A price is refused when fewer than `min_sources` usable readings are returned. The contract counts all usable sources, not only direct ones.

### Rule for anybody deploying a market

Count the sources that answer without calling another contract. That count must be lower than `min_sources`. Otherwise a caller 98 contracts deep can make the other sources disappear, and the feed gives a price it would have refused. Here: share, 0 direct, minimum 1; cash, 1 direct (Reflector), minimum 2. Check again before using any other source, or if a source changes its code. With the copied testnet contracts every price is live up to caller depth 97 and refused from depth 98. `scripts/feed/check.sh` refuses a rule set that breaks this rule.

The band is fixed around the first price at deployment. Its edges use whole units of `first / 10_000`, so a first price whose band rounds to zero is refused at deployment. A first price outside its own band is also refused, and so are invalid rules, duplicate source contracts (even under another name) and duplicate asset rules.

Every entry point refreshes the contract's instance storage to 90 days from that call. A market left untouched for more than 90 days may need a restore before its next call.

## What a stopped feed means

When the feed returns no price, Blend refuses new draws, new liquidations and taking shares out while debt remains. A covered loan's borrower can still repay at any time, with one exception: on an on-ice, admin-frozen or frozen pool (status 2, 3, 4 or 5) while a live auction is 201 to 499 ledgers old, ordinary repay fails `AuctionDecaying` and waits until the auction is stale at 500 ledgers. On an active pool (status 0 or 1) the normal path works at every boundary.

A covered loan can still be closed by any caller when it is due, paid from the buyer's reserved cash, even while the shares are frozen. The same exception applies: on an on-ice, admin-frozen or frozen pool with a live auction 201 to 499 ledgers old, `settle` waits with `AuctionDecaying`. Up to 200 ledgers the cover fills the auction at the whole bid; from 500 ledgers it deletes the stale auction and pays the full debt. If accrued interest has pushed the debt above the buyer's reserve, the caller must top up the difference; with a top-up limit below the shortfall, `settle` fails `TopupTooLow` before pulling. Where a covered loan closes, the buyer takes the shares and bears any loss.

A plain Blend loan on the same stopped feed cannot start a new liquidation until the price returns. Its borrower can repay at any time while no auction is running. During an auction, on an active pool (status 0 or 1), a full repayment must delete the auction in the same call. On an on-ice, admin-frozen or frozen pool (status 2, 3, 4 or 5), a plain borrower's repayment is refused at every age of a live auction, with or without the delete request, until that auction is gone. A plain liquidation auction that was already running can still be filled if the filler repays in the same call, or once the bid is zero; filling and keeping the debt is refused while the price is stopped.

The benefit of the covered loan starts at the due time: before then, a covered loan with no auction running cannot be closed by a stranger while the feed is stopped. When the price is live and the loan is unhealthy, as at 0.85, a stranger can start a liquidation auction on the covered loan and settle it at once before the due time; the no-auction rule only covers a loan with no auction running.

## Local evidence

- `gates/src/feed.rs` runs the feed as compiled wasm on the pinned Blend files with the frozen cover and escrow. It covers the probe tests, band edges at the exact unit, tiny first price refusal, invalid rules, source decimals 0, 7, 8, 14, 18 and 38, negative price, wrong return type, a budget-burning source, three sources with one wrong value, 90 idle days and renewal from the last call, partial and full Blend liquidation inside the band, and the side-by-side comparison.
- `real_testnet_oracle_contracts_price_a_loan_on_blend` loads the actual Chainlink, RedStone and Reflector contract code and ledger entries copied read-only from testnet at ledger 6401232 in `gates/testdata/testnet_oracles.txt`. It prices the share at 1.04256899033360 and USDC at 0.99979348, then opens and closes a covered loan. Local test using contract code and prices copied from testnet on 23 December 2026. This is the test that uses copied contract code.
- `side_by_side_plain_blend_and_covered_loan_events` prints the result for five feed events and writes `web/src/feed/side-by-side.json`, labelled local, for the page. It uses test sources, not copied contract code. Only the first prices are copied from testnet; prices such as 0.85 and 10.4256899033360 are made up. The JSON is generated by the test, not a live feed. Every number in it is written by the test from what it measured, and every text field has at most 25 words. The 18.5% fall row fills the liquidator's auction at 202 ledgers for a profit and leaves the residual debt to Blend's backstop. The frozen row freezes the shares in both loans. The covered side records the late borrower's 191.80 USDC of lost share value at the normal price, the buyer locking 1000 USDC, spending 850.77 USDC, getting 149.23 USDC back and being down 0.77 USDC at 0.85, the auction a stranger can start and close before the due time at 0.85, the 201 to 499 ledger auction gap on iced or frozen pools, and the caller's top-up above the buyer's reserve. The plain side records the borrower's repayment rules with and without an auction on active, iced and frozen pools. The full format is in [price-panel-format.md](price-panel-format.md).
- The test share is our own test token. Test share. Its price is copied from USPC, a different fund, through one Chainlink source.
- We found no public on-chain price for WTGX or for WisdomTree's 500 fund. A feed with a similar ticker is not a price for that fund.

## Read-only check

```bash
bash scripts/feed/check.sh
bash scripts/feed/check.sh FEED_ID NOTE_ASSET USDC_ASSET
```

The script uses the public friendbot address only as the source account for read-only simulations built with `stellar contract invoke --build-only`. `--build-only` still needs the network: with no RPC it fails with "client error (Connect)". It never signs or sends a transaction, and friendbot is never called. Its own RPC calls are `simulateTransaction` and `getLatestLedger`; `scripts/feed/capture.py` also calls `getLedgerEntries`. It reads every source, prints price, age and whether the rules would accept the readings, refuses a rule set whose direct source count is not lower than `min_sources`, and with a deployed feed it also reads each rule and the first price back and compares them with the settings table. The optional deployed-feed check also prints each asset status and exits non-zero on a mismatch, a missing rule or a halted feed. Set `SHARE_BAND=covered-test` to expect the covered-loan test band instead of the live band. `--rules-json FILE` runs only the direct-source rule check offline, and the gate test `feed_check_script_refuses_rules_with_enough_direct_sources` tests accepted and refused rule sets.

## Build and verify

```bash
stellar contract build --package guarded-feed
cp "$CARGO_TARGET_DIR/wasm32v1-none/release/guarded_feed.wasm" gates/testdata/guarded_feed.wasm
cargo test -p gates feed
```

The SHA-256 of the built file `gates/testdata/guarded_feed.wasm` is `4f64cfda6048472cc13ebcbe4bc9113e28278a75d7875ac115ea124495ae20b5`. One instance ran on public testnet in the buyer-funded run on 26 December 2026: [record](../deployments/runs-standby/testnet-20261226120059-9128dc/run.json).

## Limits to keep saying

- Before the due time, a covered loan with no auction running also cannot be closed by a stranger while the feed is stopped. When the price is live and the loan is unhealthy, as at 0.85, a stranger can start an auction on the covered loan and settle it before the due time. The benefit starts at the due time.
- A price that leaves the band for good halts the market for good. Open loans still close; a new market is needed.
- The share price has one source, so agreement between sources protects only the cash price.
- One wrong cash source out of three stops all new loans and liquidations until it is fixed.
- Chainlink, RedStone and Reflector can change their own contracts.
- The last 16 USPC updates, weekends included, came about 86,355 seconds apart, 45 seconds inside the 24-hour limit. One update landed about 14 seconds after its timestamp, and another landed about 31 seconds before the old price expired. A late update halts the market until it arrives.
- A wrong price inside the band is accepted.
- A source that uses the whole transaction budget stops the call with a budget error rather than yielding a price. One shared feed serves both assets, so that one source blocks both until it is fixed or replaced in a new market.
- A guarded price is not new. Other projects limit prices too. The new part is that this loan's exit needs no price.
- There is no outside audit. This is not production ready.
