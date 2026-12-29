# Replaying the real mainnet take-backs

**What this is.** Between 29 November 2025 and 29 December 2026 there were 14 `clawback` operations on Stellar mainnet for tokenized fund and bond assets we could find: 13 on WisdomTree's WTGX and 1 on the tokenized SPX bond. None of those shares was pledged in a lending pool, so nobody actually lost anything. This page takes each take-back as it happened (same asset, same amount, same date), assumes those shares had been pledged in two different designs, and runs the real contract code to see what a lender would have lost in each.

One command reproduces everything offline:

```bash
bash replay/run.sh
```

It prints the table below, rewrites [`docs/replay.json`](replay.json) (the file a website can read) and runs the tests in `replay/tests/`, including the USDY mainnet fork test ([docs/asset-no-approval.md](asset-no-approval.md)). The workflow is `.github/workflows/replay.yml`.

## 1. The record on mainnet

Source: Stellar mainnet Horizon account operations and transactions, read-only, on 29 December 2026. The full transaction links and hashes are in [`replay/events.json`](../replay/events.json) and every row is in [`docs/replay.json`](replay.json).

| # | Asset | Date (UTC) | Shares | From | Transaction | What it most likely was |
|--:|---|---|--:|---|---|---|
| 1 | SPX | 2026-04-02T13:22:16Z | 50.0000000 | `GDDUZLIS...` | `3d9c5d5afd4e` | Clawback from one holder, then the same 50 SPX paid by the issuer to another holder (`GB3HM57E...`) in the same transaction. The shares were not retired, so most likely a transfer or correction between holders routed through the issuer, not a redemption. |
| 2 | WTGX | 2026-06-05T19:35:14Z | 11.0000000 | `GCXVIWOE...` | `ef3828e950a4` | Ordinary redemption processed by clawback (first of two on this holder account). |
| 3 | WTGX | 2026-06-08T19:36:08Z | 505736.9000000 | `GCXVIWOE...` | `bbc76edb7c97` | Ordinary redemption processed by clawback. The holder had received a 499,990 WTGX purchase from the issuer in January 2026 and monthly issuer payments, then was clawed back most of the holding in the two June operations. |
| 4 | WTGX | 2026-08-28T19:36:01Z | 5.0000000 | `GBMGZFAH...` | `105c58b31ec7` | Ordinary redemption processed by clawback; one of 11 from the same operational holder account. |
| 5 | WTGX | 2026-08-31T19:35:30Z | 15100.0000000 | `GBMGZFAH...` | `8649c7e86a80` | Ordinary redemption processed by clawback. |
| 6 | WTGX | 2026-09-01T19:36:00Z | 100000.0000000 | `GBMGZFAH...` | `0e98d6ae92c4` | Ordinary redemption processed by clawback. |
| 7 | WTGX | 2026-10-05T19:36:02Z | 51000.0000000 | `GBMGZFAH...` | `858ff6b1cfb0` | Ordinary redemption processed by clawback. |
| 8 | WTGX | 2026-10-21T19:35:53Z | 70000.0000000 | `GBMGZFAH...` | `2161e52e45a1` | Ordinary redemption processed by clawback. |
| 9 | WTGX | 2026-11-06T20:35:42Z | 12000.0000000 | `GBMGZFAH...` | `9f9fd4a01099` | Ordinary redemption processed by clawback. |
| 10 | WTGX | 2026-11-16T20:36:17Z | 40000.0000000 | `GBMGZFAH...` | `30e5ef2c08b9` | Ordinary redemption processed by clawback. |
| 11 | WTGX | 2026-11-18T20:35:23Z | 50000.0000000 | `GBMGZFAH...` | `796676a23fac` | Ordinary redemption processed by clawback. |
| 12 | WTGX | 2026-12-07T20:36:26Z | 60000.0000000 | `GBMGZFAH...` | `20c5893cdab7` | Ordinary redemption processed by clawback. |
| 13 | WTGX | 2026-12-10T20:35:35Z | 40300.0000000 | `GBMGZFAH...` | `c4b65a5c85c2` | Ordinary redemption processed by clawback. |
| 14 | WTGX | 2026-12-17T20:35:21Z | 60227.0000000 | `GBMGZFAH...` | `ce8fa0c1ca6d` | Ordinary redemption processed by clawback. |

**How the list was checked.** Horizon's public `/operations` endpoint ignored the `type=clawback` filter in our tests, so we paged each issuer account's operations directly and selected `type == "clawback"` in the window (29 Nov 2025 to 29 Dec 2026). The counts were: WTGX issuer account 10,256 operations and 13 clawbacks; WTSY 519 and 0; CRDT 574 and 0; Franklin Templeton BENJI 393,078 and 0 (scanned in ledger chunks with every chunk completed); Ondo USDY 67 and 0; Etherfuse CETES 1,830 and 0; Nyala SPX 190 and 1; Figure YLDS 187 and 0; USDM1 issuers `GBF272NE...` 26 and `GDQDI5YU...` 14, 0; Circle USDC control 5,783 and 0 (its clawback flag is off).

Fourteen take-backs of tokenized fund and bond assets were found in the window: 13 are WTGX (a tokenized fund) and 1 is SPX (a tokenized bond, not a fund). Counted strictly as funds there are 13. All 13 WTGX transactions are a single clawback operation from a holder back to the issuer, with no freeze, deauthorization or payment in the transaction. Eleven come from `GBMGZFAH...`, an operational account that repeatedly receives WTGX from the issuer and returns it by clawback; the two June ones come from `GCXVIWOE...`, a holder account that bought 499,990 WTGX from the issuer in January 2026 and received monthly issuer payments. They look like ordinary redemptions that the issuer processes with its clawback power (cash settled off-chain), not penalties or forced takings. The one SPX clawback moved 50 SPX from one holder to another in the same transaction, so it looks like a holder-to-holder transfer or correction.

This list covers classic Stellar `clawback` operations. Soroban-native token contracts with their own permission managers (for example Spiko's) do not use classic clawback operations and were not enumerated.

## 2. The replay

Every row below was produced by running the actual contracts, not by hand: Blend v2's pinned wasm on the plain side, and Perihelion's unchanged `cover`, `covered-escrow`, `note`, `pool-governor` plus Blend v2 on our side. For each event the same hypothetical loan is opened at the event's timestamp with the event's exact share amount:

- **Collateral:** the shares clawed back, valued at **1.00 USD per share**. That is the fixed price rule the app uses; the contracts read no price.
- **Loan:** **85%** of that value borrowed as USDC (for 1,000 shares: 850 USDC).
- **Reserve (ours only):** **100%** of that value locked as USDC by the buyer (1,000 USDC).
- **Term:** 30 days from the event timestamp, opened and taken back immediately, nobody repays.
- **Interest:** Blend's configured rates for 30 days, with the pool seeded with twice the loan (minimum 100,000 USDC) from one USDC lender.
- **Plain Blend side:** the shares are supplied raw to a plain Blend pool (USDC and shares listed; shares at 90% collateral factor), 85% is borrowed, the issuer claws the shares back from the **pool contract**, and 30 days later the lender tries to withdraw its claim. The lender's loss is its claim minus the pool's cash (the part with nothing behind it). Blend refuses the full withdrawal with `Error(Contract, #1207)` (InvalidUtilRate), as expected with an unrepaid loan.
- **Our side:** the shares sit in the loan's own escrow; the issuer claws them back from that **escrow**; 30 days later a stranger calls `settle`, which repays Blend from the buyer's reserve, then the buyer calls `claim`. The buyer gets the leftover cash and no shares; the pool's USDC lender withdraws its full claim.

### Results (USDC)

| # | Asset | Date (UTC) | Shares | Plain Blend lender loss | Ours: pooled lender loss | Ours: reserve buyer loss |
|--:|---|---|--:|--:|--:|--:|
| 1 | SPX | 2026-04-02T13:22:16Z | 50.0000000 | 42.5315222 | 0.00 | 42.5350246 |
| 2 | WTGX | 2026-06-05T19:35:14Z | 11.0000000 | 9.3569206 | 0.00 | 9.3576895 |
| 3 | WTGX | 2026-06-08T19:36:08Z | 505736.9000000 | 431188.0818459 | 0.00 | 431333.8281622 |
| 4 | WTGX | 2026-08-28T19:36:01Z | 5.0000000 | 4.2531448 | 0.00 | 4.2534942 |
| 5 | WTGX | 2026-08-31T19:35:30Z | 15100.0000000 | 12852.1107492 | 0.00 | 12854.0119435 |
| 6 | WTGX | 2026-09-01T19:36:00Z | 100000.0000000 | 85259.367439 | 0.00 | 85288.1860434 |
| 7 | WTGX | 2026-10-05T19:36:02Z | 51000.0000000 | 43468.9496048 | 0.00 | 43482.1662275 |
| 8 | WTGX | 2026-10-21T19:35:53Z | 70000.0000000 | 59681.5572073 | 0.00 | 59701.7302304 |
| 9 | WTGX | 2026-11-06T20:35:42Z | 12000.0000000 | 10212.3553217 | 0.00 | 10213.7281352 |
| 10 | WTGX | 2026-11-16T20:36:17Z | 40000.0000000 | 34078.5961937 | 0.00 | 34087.3291041 |
| 11 | WTGX | 2026-11-18T20:35:23Z | 50000.0000000 | 42614.9469333 | 0.00 | 42627.7188147 |
| 12 | WTGX | 2026-12-07T20:36:26Z | 60000.0000000 | 51155.6204634 | 0.00 | 51172.9116261 |
| 13 | WTGX | 2026-12-10T20:35:35Z | 40300.0000000 | 34334.5895754 | 0.00 | 34343.4328615 |
| 14 | WTGX | 2026-12-17T20:35:21Z | 60227.0000000 | 51349.1592275 | 0.00 | 51366.5158084 |
| | **Total** | | | **856251.4761488** | **0.00** | **856527.7051653** |

### What the numbers say

- **Plain Blend lender loss** is 85% of the shares' value plus 30 days' interest (0.074% to 0.305% of the loan across the 14 rows, after Blend's reserve cut; rows 3, 6, 8, 12 and 14 pay 0.305% and row 4 pays 0.074%): the debt that has no collateral behind it after the shares are taken from the pool. The shares are gone from the pool (`poolSharesAfterTakeBackStroops` is 0) while the borrower's recorded collateral stays, so the debt is unrecoverable.
- **Our pooled lender loss is 0.00 on every row.** The escrow settles at maturity from the buyer's locked reserve; Blend's USDC lender is repaid in full and withdraws its whole claim (the replay test asserts claim equals withdrawn on every row).
- **Our reserve buyer loss** is the USDC the escrow used to repay Blend. It is slightly larger than the plain lender's shortfall because Blend pays its reserve cut on the interest; the principal is identical. In [`docs/replay.json`](replay.json) the gap is 0.0082% of the plain shortfall on rows 1, 2 and 4, 0.0338% on rows 3, 6, 8, 12 and 14 (431,333.8281622 against 431,188.0818459 on row 3), and 0.0323% on the 14-row total (856,527.7051653 against 856,251.4761488). The buyer gets no shares back (`reserveBuyerGatedReturnedStroops` is 0 on every row).
- **The whole pool is not better off in total dollars.** If you count the reserve buyer as the party lending cash against the shares, plain Blend does just as well on the dollar loss: about 431,188 USDC (plain) versus 431,334 USDC (ours) on the largest event, and the same 85%-of-value principal on every row. What differs is who loses and who else is exposed. In plain Blend the pooled USDC lender loses it, and because the pool holds every borrower's shares in one balance, a take-back from the pool is not tied to one borrower: in the repository's existing test `take_back_from_a_raw_share_pool_falls_on_whoever_withdraws_last`, whoever withdraws last gets nothing even after repaying in full. In ours only the loan's own escrow is hit; other loans keep their shares, the pooled lender is repaid, and the loss lands on the buyer who locked the reserve. Where the borrower repays, or no loan is outstanding when the shares are taken back, both designs lose nothing; this replay tests the unpaid case only.

### Assumptions and limits

- The shares are valued at 1.00 USD each for every row, including SPX, because that is the app's fixed price rule and the contracts read no price. This is a stress test, not a market valuation of SPX or WTGX.
- The loan is opened at the event timestamp and the shares are taken back immediately; a take-back later in a term would accrue more interest and is not replayed. The borrower never repays.
- Plain Blend's loss assumes no backstop bailout and a single USDC lender in the pool. The pool is the repository's standard test pool with the pinned Blend v2 wasm.
- Interest and the reserve cut come from Blend's own state after the 30-day time jump; they are read from contract storage, not calculated by hand. The tests assert the plain lender loss equals claim minus pool cash and the reserve buyer loss equals the repaid Blend debt.
- Signatures are mocked in the unit-test environment, as in the repository's other tests. Contract code and Blend wasm are real.
- All 14 recorded take-backs look like ordinary redemptions (WTGX) or a transfer/correction (SPX), and none of the shares was actually pledged in a pool. The losses above are hypothetical.

## 3. Files

- `replay/events.json` - the verified mainnet list (asset, amount, date, transaction, sender, likely meaning).
- `replay/run.sh` - one command: prints the table, writes `docs/replay.json`, runs the tests.
- `replay/src/takebacks.rs` - the replay itself; `replay/src/fixture.rs` - the standard market and plain Blend pool; `replay/src/bin/replay_takebacks.rs` - table and JSON writer.
- `replay/tests/replay_takebacks.rs` - checks the list and replays every row.
- `docs/replay.json` - machine-readable output (all amounts are decimal strings in stroops, 7 decimals; `usdc()`-formatted totals are also given).
