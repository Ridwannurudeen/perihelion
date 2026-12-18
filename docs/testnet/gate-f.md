# Gate (f), testnet: title-mode fault attribution on classic accounts with trustlines

**Result: pass.** Each of the five cases and the retry is one real, successful `desk.deliver` transaction on testnet, and each returned the verdict expected. A `deliver` on an escrow the desk did not open was rejected. Run on 2026-12-18 (UTC), ledgers 6322177 to 6322228, with `scripts/testnet/gate_f.sh` and stellar-cli 30.0.1.

## The rule

The desk is a contract, `contracts/title-desk`. It deploys every title-escrow itself and is each one's `desk`, and `deliver(escrow)` is the only way to classify a failed delivery:

1. `deliver` rejects with UnknownEscrow (9101) any escrow that `open_escrow` did not deploy. `open_escrow` deploys only the title-escrow wasm fixed at the desk's construction. It rejects with NotStellarAsset (9102) any asset whose executable is not a Stellar Asset Contract.
2. Each escrow fixes its recipient at construction, and `pull` takes no argument. `deliver` takes only the escrow, so the shares can only go to that loan's recipient.
3. In one invocation, `deliver` calls `escrow.pull()`. If the pull succeeds, the verdict is **Delivered**.
4. If the pull fails with a contract error in the SAC allowlist {6, 9, 10, 11, 13}, `deliver` calls `escrow.probe()` in the same invocation. ProbeOk (9001) means **BorrowerSide**. An allowlisted SAC error means **UnderwriterSide**. Anything else means **Inconclusive**.
5. Any other pull failure is **Inconclusive** and never blames a side. That covers the escrow's own errors (for example #9003 AlreadyPulled on a retry), host errors such as auth, and contract codes outside the allowlist.

`deliver` returns `Delivery { verdict, pull, probe }` with the outcomes it saw, and it does not fail on a failed pull. So every verdict, including failed deliveries, is a successful transaction with a hash. Pull and probe run in the same invocation, so no one can place or cancel an offer, move shares, or change an allowance between them.

An error counts as raised by the SAC on its code alone. That is sound only because of rule 1: the escrow is the known title-escrow wasm, whose own errors are 9001 to 9004 and which never raises 1 to 13, and its asset is a genuine SAC. The host reports every recoverable non-contract error to the caller as Context InvalidAction, and budget or footprint errors abort `deliver` itself, so `Outcome::Host` carries no code.

## Open requirements

The code does not enforce these yet. The loan flow must, before title mode is used:

- **`balance(U) ≥ N` is not proof of collateral.** In case 1 the SAC reports U's full N while a resting SDEX sell offer locks all of it. No check may treat the SAC balance as deliverable shares.
- **U must not be the asset's issuer.** In case 4 the pull mints new supply, and the probe can never fault the issuer. Neither the desk nor the escrow rejects U = issuer today.

## Setup

| What | ID |
|---|---|
| TPROBE issuer `tidelock-pissuer` (auth required, revocable, clawback, all set before any trustline) | `GC4GH7OFK6YHRVY7CVE74QPGIKPDP7JB6P22H5OFZZAOUQ77I6CGNPJ6` |
| TPROBE SAC | `CD2QASF7HE76GV55SNYS2VJH5S4HKXT2SGGERAJWUEK5I6MA2BHADOMR` |
| TCASH SAC (the escrows' cash asset, not used by any case) | `CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU` |
| title-desk contract, admin `tidelock-desk` (`GCIDICGQ7STMXYFRRLKDEEPFHXHLSCNZRR6G2DPF37VFRPUMJHTMGUZ6`) | `CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ` |
| title-desk wasm hash (built from the uncommitted working tree on top of d2d6e70) | `7ecdc6fdf086081f2a03aa410362b02109f1d25ae6d029fb2232fe55bb80c0f7` |
| title-escrow wasm hash, fixed in the desk (same tree; equal to `contracts/title-desk/testdata/title_escrow.wasm`) | `c4e8da4c22d7e5d997576cc462d5ab9fa6b2dafcda73713830cdc6e5bf6b6aea` |

Each case has its own escrow, deployed by `desk.open_escrow` with that case's B as recipient, and its own underwriter U. N = 1,000 TPROBE (10,000,000,000 stroops). Before a case runs, the script makes sure U holds N and that `allowance(U, escrow)` is N and live, and re-approves if it is not. Before and after every delivery, it logs U's and B's trustlines (from Horizon) and the SAC's `balance(U)`, `allowance(U, escrow)` and `authorized(B)`.

| Account | Role | ID |
|---|---|---|
| `tidelock-u1` | U, case 1 | `GCXEH6OTI7FRCVR2NMJ45HSQWQO555Q3YX54ZPLL5OXI24CMYPPL5VWM` |
| `tidelock-u2` | U, case 2 | `GDJILLVLARUPOLF7AHSTZEJF35LHOCEXETPLMZLH6R25UMFSUYZSRNHI` |
| `tidelock-u3` | U, case 3 | `GD3XS5NU5BK4ICUUV5Q3UTHMX3CK4HHJR4JPWIV7HXXDU5W5REAGTLTR` |
| `tidelock-u5` | U, case 5 | `GDSMBBDGF7ADI5QSYNRDCHK4EZRO5VDO4IXRGVNCWQ67NE5PDSRAGAQT` |
| `tidelock-bok` | B, cases 1, 4, 5 (authorized, default limit) | `GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU` |
| `tidelock-blim` | B, case 2 (authorized, limit 500 TPROBE) | `GB7EDQHCMYZ2UTKU7MM5YOWAMP2FWRBXHO4FXXSRNKY6JTYTNC3EC3PZ` |
| `tidelock-bnone` | B, case 3 (no TPROBE trustline) | `GBH2EIJHRJIHZXUOZY55ZAGBQBMJOYLAA7XSWZMNWDOLTDJNUWVHRTQE` |

## Results

All six `deliver` transactions are `successful` on Horizon. Each verdict and code below is the return value in the transaction's result meta, and every case went through the script.

| # | Case | Escrow | Expected | Real `deliver` result | Tx (ledger) |
|---|---|---|---|---|---|
| 5 | control happy path | `CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX` | Delivered | **Delivered**, pull Ok, probe NotRun. U went from 1,000 to 0 and B from 4,000 to 5,000 TPROBE | `9ae8a584d1c5f59057b5f8d51dd4625e6116a1f19ef4100b1af1745788530272` (6322177) |
| 1 | sell-offer forgery | `CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO` | UnderwriterSide | **UnderwriterSide**, pull Contract #10, probe Contract #10 | `b564e7d96140c07684042ed736f40058f74a7e0ac4033752b7dde038394a26ec` (6322189) |
| 2 | B's trustline limit below N | `CADU7A3NYPLRTGPX7ZNLSENGG6SGXASQGCRWTGRSQ5XUG2SIE3QUIWZW` | BorrowerSide | **BorrowerSide**, pull Contract #10, probe Contract #9001 | `42628804c5125272dd979bc0040ce8db42ad541c92d3523af929dabba30b00ab` (6322200) |
| 3 | B has no trustline | `CB2JWLSAUJZXQ77QKDRNZBPHPY5C7WWOTK2IIG2HRVVRZPU74DJPWLRY` | BorrowerSide | **BorrowerSide**, pull Contract #13, probe Contract #9001 | `e29aa7c6c71b2258178f4d77d901144ed6a9b9f179c2a42b52e82148757631ec` (6322211) |
| 4 | U = TPROBE issuer | `CCNEDNIOKBUJ44PH4HHO7O4X6XHRI5T3BDMAN3AYFQRLVEHUK5RGWT2Z` | record only | **Delivered (it mints)**, pull Ok, probe NotRun. B went from 5,000 to 6,000 TPROBE, and balance(issuer) reads i64::MAX | `d5e564820de86ef942595d578a7d11a012e2759a789748b25b72b87012c98570` (6322222) |
| 5 retry | `deliver` again on case 5's escrow | same as case 5 | Inconclusive | **Inconclusive**, pull Contract #9003 (AlreadyPulled), probe NotRun | `1f760fdad833b6bfc836d9f040b37bf7f74307b2aea6ec318659504fce4c9809` (6322226) |
| stray | escrow not opened by the desk | `CDGF5GTEXME76IUQWGS2XWVBKQRATV36QDXLIJVZ5QTE52T2R7NOQ2IF` | rejected | **rejected with Error(Contract, #9101)** UnknownEscrow, in simulation at ledger 6322228, so there is no tx hash | none |

In cases 1, 2 and 3, the state logged right after the delivery matches the state before it, so the failed deliveries moved nothing. The stray escrow is a genuine title-escrow from the same wasm. It was deployed directly with the desk account (not the desk contract) as its desk, tx `c9dedc988e3c093132db16dce3c0909758aa6c66f462b0d396f2b6c60ced461b`, and the desk refused it before calling it. The setup hashes (wasm uploads, desk deploy, five `open_escrow` calls, top-ups, approves) are in `scripts/testnet/gate_f.txs`.

### Case details

- **Case 1, sell-offer forgery.** U1's resting SDEX offer sells N TPROBE for XLM at 1000:1 (tx `41e3ed8785109018c94145871b1750e0a3282226ca072d59551c9f1510ffb04d`). Before the delivery, Horizon showed U1 with balance 1000.0000000 and selling liabilities 1000.0000000, while the SAC reported `balance(U1)` = N and `allowance(U1, escrow)` = N. The pull and the probe's self-transfer both fail with SAC #10, so the fault lands on the underwriter.
- **Case 2, trustline limit.** B is authorized with a limit of 500 TPROBE. The pull fails with the same SAC #10 as case 1, and only the probe tells the two apart. The pull's code alone never identifies the side.
- **Case 3, missing trustline.** The pull fails with SAC #13. The `authorized(B)` read also failed with Error(Contract, #13) before and after the case (logged).
- **Case 4, U = issuer.** The issuer approved the escrow through the SAC like any account, and the pull minted N new TPROBE to B.
- **Retry.** A second `deliver` on a delivered escrow returns Inconclusive with #9003, and it does not blame the underwriter.

## Findings

1. **Simulation under-counts write bytes for failed deliveries.** The host writes back, at full size, every read-write footprint entry still in its storage map. Simulation, however, drops entries that were first loaded inside a call that rolled back. A failing delivery's allowance entry is loaded inside the rolled-back pull, so simulation under-counts its write bytes. In an earlier run, a failing `deliver` sent exactly as simulated failed with "operation byte-write resources exceeds amount specified" (296 against 0). The script therefore builds the transaction, simulates it, and adds a flat margin of 4,096 write bytes and 1,000,000 stroops of resource fee before it signs and sends. A production desk needs the same headroom on every `deliver`.
2. **The desk must deploy its escrows.** The escrow's constructor calls `desk.require_auth()`, and the deploying contract is not treated as the constructor's invoker. `open_escrow` therefore authorizes that one constructor call with `authorize_as_current_contract`, then deploys and records the escrow. It is admin-only like `deliver`.

## Tests

`cargo test -p title-desk` (13 tests) runs against the real title-escrow wasm from `testdata/`. It covers:

- every verdict;
- the Inconclusive paths: a host error, a code outside the allowlist, and a probe that falls through;
- the retry;
- rejection of an unregistered escrow and of a non-SAC asset;
- `open_escrow` and `deliver` under the admin's auth only, with a wrong signer refused.

`cargo test -p title-escrow` (14 tests) keeps its full coverage with the stored recipient.

## Rerunning

`scripts/testnet/gate_f.sh [all|keys|asset|accounts|deploy|cases|report]`. Each stage is idempotent, and each result is saved once in `gate_f.env`, only after a successful transaction whose return value parses. Any failure stops the script, gets logged, and saves nothing for that case: Horizon, RPC, any build, simulate, sign or send step, or a parse. `report` reprints the saved results without touching the chain.

- **Cases 1, 2, 3:** delete the case's `DCASEn` lines from `gate_f.env`; its escrow is untouched.
- **Cases 4, 5:** they consumed their escrows, so also delete their `DESK_ESCROWn` line, and the case gets a fresh escrow (salts are random).
- **Stray check:** delete its `STRAY` lines.

Before every case, `cases` tops U up to N and renews the allowance if it is short or expired.

## History

Two earlier versions of this gate are superseded by the run above, and their transactions stay in `gate_f.txs` with a prefix:

- **`run1_`:** pull and probe ran as separate simulations from a plain G-account desk.
- **`run2_`:** a first title-desk took a caller-chosen escrow and recipient. It includes `desk_v0`, a build without the constructor authorization.

`gate_f.log` was restarted for this run and holds this run only.
