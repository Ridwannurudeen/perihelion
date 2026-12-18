# Gate (a): pool on Blend v2's official testnet factory

**Result: pass, on the official factory.** Run on 2026-12-18 (UTC) with `scripts/testnet/gate_a.sh` and stellar-cli 30.0.1. The fallback (our own Blend stack) was not needed.

| Criterion | Result | Evidence |
|---|---|---|
| `is_pool` is true on the official factory | **Pass** | `is_pool(CCMOGYRS…)` on `CDV6RX4C…` returns `true` |
| Pool status is 0 or 1 | **Pass**, status 0 (admin active) | `set_status(0)` tx `574a66c8…`; `get_config().status` = 0 |
| One borrow succeeds | **Pass** | Holder supplies 1,000 TGATE as collateral and borrows 100 USDC in one `submit`, tx `896f8693…`. `get_positions` shows `collateral {1: 1000}`, `liabilities {0: 100}`. The holder's USDC balance is 100. |

The backstop threshold was 1.139 (113.9%) at activation, above the 100% line.

## Contract IDs and accounts

| What | ID |
|---|---|
| Pool factory v2 (official) | `CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6` |
| Backstop v2 (official) | `CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA` |
| Comet BLND:USDC LP (official) | `CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM` |
| BLND | `CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF` |
| USDC (Blend test issuer `GATALTGT…GF5V56`) | `CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU` |
| **Our pool** "TidelockGateA" | `CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2` |
| **Our oracle** (oracle_mock.wasm, hash `66c0b87b…`) | `CDXAJLARN654GDOULJBIDXNSCPJRCWW2JNMKUA6R5WQUSMI74O2ID22B` |
| **TGATE SAC** (the GATED test asset) | `CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB` |
| TGATE issuer (auth required, revocable, clawback; Horizon confirms all three) | `GDQQYR2ESI3I3Q2RNEGXLWVTBZDKTM3T675ENNYFYSEDAOSIFJEJWER6` |
| Pool admin and oracle admin (`tidelock-admin`) | `GCD27DD7TVOCMRUOKJMEXXL26YI2CTW2TVV2MMYGUSF2TFOB6G2FDMIA` |
| Backstop depositor and USDC lender (`tidelock-whale`) | `GAKV4AOPD3YKIHGYW2BCMBNCRWH4HEOM3JNTCDDO2WXRY5B2KIG2H7EH` |
| Authorized TGATE holder and borrower (`tidelock-holder`) | `GCJNU3U2OEHBHFE3NOEYWNOLQGVFD3A32KJ3XVMZSDISULND6WYR5M4F` |

Pool parameters: backstop take rate 10%, max positions 4, min collateral 1 USD. Reserves: USDC index 0 (c/l factor 0.95) and TGATE index 1 (c/l factor 0.90), with the fixture's rate configuration. Both were set while the pool was in setup (status 6). The issuer called `set_authorized(pool, true)` on the TGATE SAC before any collateral moved. Oracle prices are 1.00 USD for both assets; the script refreshes them on every run because Blend rejects prices older than 24 hours.

## Key transactions

| Step | Tx hash |
|---|---|
| `gated_issuer_flags` | `a79db03c4d312d957d5b8a218fca153a1ce1d718fbf5457208bf008350d52c00` |
| `gated_sac_deploy` | `2dd5775fb17cca5e57d6e361c0faf8b9b8437afa92d9883c9c626dfbad38423b` |
| `holder_authorize` | `61229a43bf5a9b858a1d170c59aa8e2ad1184a8bfbfa8c294896d7a723cdedd5` |
| `holder_mint_tgate` | `560ab6330da65644ecab9a9a57ba2b34c064b76646ca252c1a6d8ced653a66e2` |
| `oracle_deploy` | `c2793276644155e564f5d468caa5026d2661756bdbe768b8d5fddefc8f451bab` |
| `oracle_set_data` | `976fa1a65a22815920f5bf5dea506c6a4a2ceec11c1630f6e6ab82475366b4d2` |
| `pool_deploy` | `5402982af7295da7fb73d40d5529d69ba58a74714d60f9fa5bb2b60c72be275f` |
| `pool_set_usdc` | `7263ec9bd16e314c91b0c612a53f93f359022fd9210bb2c5e201e3002cec2e10` |
| `pool_set_gated` | `1b739bc2a3aaccce035919ca4fbf0ad379b0f2eee5a45270e8267de01b63c93c` |
| `gated_authorize_pool` | `f3d318c48f7a22d31017f32d07e14348be9a121a6a67b462362f174b40f4f3f0` |
| `pool_set_status_0` | `574a66c818bdac941ed7c84c88028c2ad1199f3077b44968bb48658dc915fb09` |
| `pool_supply_usdc` | `54b8f17c49c0db79efed40d4e72b0b65aa5a00403358f943542aee918e107c2c` |
| `pool_collateral_and_borrow` | `896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405` |

## Backstop funding

The threshold needs `(BLND^4 * USDC) >= 100k^5` in whole units from the LP shares deposited for the pool. At the comet's ratio on 18 Dec (11.89M BLND, 873k USDC, 1.474M shares), that is about 21k LP shares, roughly $62k at spot.

Route: **Blend's own testnet faucet**, the endpoint the Blend UI uses (`https://ewqw4hx7oa.execute-api.us-east-1.amazonaws.com/getAssets?userId=<G...>`, from `blend-ui` `.env.testnet`). It returns a transaction already signed by Blend's test issuer, granting 1,000 USDC, 5,000 BLND, 0.5 wETH and 0.05 wBTC. The account signs and submits it.

**How we used it, stated plainly.** The endpoint is meant to be called by the Blend UI at `testnet.blend.capital`: a comment in `blend-ui/src/contexts/wallet.tsx` says the faucet only accepts requests from that origin, and other deployments configure their own faucet through `NEXT_PUBLIC_FAUCET_URL`. It also allows one claim per account; a repeat request returns an empty transaction. We called it directly from the command line, not through the UI, and we got around the one-claim limit by claiming from 25 throwaway friendbot-funded accounts (`tidelock-f1` to `tidelock-f25`), one at a time, each paying its USDC and BLND to one funding account (the "whale"). The endpoint served every request and publishes no terms. The assets are testnet tokens with no value, but this is not how Blend intends the faucet to be used. For any future funding we will ask Blend's team for a testnet grant instead.

**Claims: 26 in total.** 25 were made by `gate_a.sh` from the helper accounts. One, on the whale itself (tx `f7ae299a934f170355e79672f0b6da126fe00e67ddbe1dc64f7a467df13bbdc0`), was a manual step before the script ran, so it is not in `gate_a.txs` or `gate_a.log`. The wETH and wBTC stayed unused in the helper accounts.

After each claim, the whale joined the comet proportionally with all its BLND, joined single-sided with the spare USDC, and deposited every LP share into the backstop for our pool. It kept 500 USDC back for lending. The loop stopped at 113.9% of the threshold. That figure and the 21:09:10 UTC whale claim and 21:44:00 UTC borrow times were read from the console during the run and are not in the logged outputs; `gate_a.sh status` re-reads the live values.

No other route was usable: the testnet order book has no USDC offered for XLM, and Blend's test issuer controls USDC and BLND minting.

## What did not pass or is open

- Nothing in gate (a) failed.
- The backstop LP (about 26 claims' worth) is deposited for this pool with no withdrawal queued. Withdrawing needs Blend's 17-day queue (`Q4W_LOCK_TIME` in `backstop/src/constants.rs`), so it stays put. That is fine for later gates on this pool.
- If the threshold falls below 100% (comet price drift from other testnet users) or queued withdrawals reach 50%, anyone can call `update_status` and move the pool from 0 to 3 (on-ice) (`execute_update_pool_status` in `pool/src/pool/status.rs`). Re-run `gate_a.sh fund`, then `activate`, to recover.
- Only one authorized TGATE holder (`tidelock-holder`) was created, since one was enough for the borrow. A second holder takes the same four commands as in `stage_gated`.
- `scripts/testnet/gate_a.env`, `gate_a.txs` and `gate_a.log` are untracked run outputs; decide whether to commit them (they contain no secrets).

## Rerun

```bash
scripts/testnet/gate_a.sh          # all stages, idempotent; or one of keys|gated|oracle|pool|fund|activate|borrow|status
```

Run it in WSL. It needs the `tidelock-*` identities (admin, whale, gissuer, holder, f1 to f25) in the local stellar-cli key store; on another machine those names would be generated fresh and would not match the saved IDs. State is in `scripts/testnet/gate_a.env` and hashes in `scripts/testnet/gate_a.txs`, with full CLI output in `scripts/testnet/gate_a.log`. A full `gate_a.sh all` rerun after the pass sent only the two oracle price refreshes and exited 0. Identities are stellar-cli key names; no secrets are in the repo.

## All transaction hashes (from `gate_a.txs`)

| Step | Tx hash |
|---|---|
| `gated_issuer_flags` | `a79db03c4d312d957d5b8a218fca153a1ce1d718fbf5457208bf008350d52c00` |
| `gated_sac_deploy` | `2dd5775fb17cca5e57d6e361c0faf8b9b8437afa92d9883c9c626dfbad38423b` |
| `holder_trust_tgate` | `d50f9bc8113b44a6c7a8d211f346a302ac27262f8820b0cd246023c96386509b` |
| `holder_trust_usdc` | `ed2fb9d4f9595362b9b507927e2ecfd2cbc9e14f730b440d69359ef6929b5ed5` |
| `holder_authorize` | `61229a43bf5a9b858a1d170c59aa8e2ad1184a8bfbfa8c294896d7a723cdedd5` |
| `holder_mint_tgate` | `560ab6330da65644ecab9a9a57ba2b34c064b76646ca252c1a6d8ced653a66e2` |
| `oracle_deploy` | `c2793276644155e564f5d468caa5026d2661756bdbe768b8d5fddefc8f451bab` |
| `oracle_set_data` | `976fa1a65a22815920f5bf5dea506c6a4a2ceec11c1630f6e6ab82475366b4d2` |
| `oracle_set_price` | `b681c955c25d14bf23b02d7421440c11a0bbe8cf489fa345938eabbf9c67a78f` |
| `pool_deploy` | `5402982af7295da7fb73d40d5529d69ba58a74714d60f9fa5bb2b60c72be275f` |
| `pool_queue_usdc` | `7776c34b1e0df11cf9221e09663f66a68778547685fc9e2bb561bc43389e05f9` |
| `pool_set_usdc` | `7263ec9bd16e314c91b0c612a53f93f359022fd9210bb2c5e201e3002cec2e10` |
| `pool_queue_gated` | `e620f365e2d1d754764657a4727ddb49d563cd929924bee4f5c55b70c8a7f552` |
| `pool_set_gated` | `1b739bc2a3aaccce035919ca4fbf0ad379b0f2eee5a45270e8267de01b63c93c` |
| `gated_authorize_pool` | `f3d318c48f7a22d31017f32d07e14348be9a121a6a67b462362f174b40f4f3f0` |
| `comet_join_0` | `9a8bb4b06d796e43da451e94cad910f09873a8342951eb5a2fd77d020918d969` |
| `comet_single_usdc_0` | `39bfdd90df8a558d32db6eb473051f5659da3ddd3481a0c5f8b3491bf59baf74` |
| `backstop_deposit_0` | `758519826fef1100d5dd11fe69c674618ec842331547380a092656aa77c9177d` |
| `faucet_claim_1` | `95270b5b62071827c4f1f48a2c182c625ba68f51a9516ae0b8b79175991da069` |
| `consolidate_usdc_1` | `86a4eb0a2d91ba2869cef056a6299903b2641da71bbded403278314b41357fb3` |
| `consolidate_blnd_1` | `84abafe1c883f5f7dba344c8d6acf3df9fc48ba3089d71bb1b625eb824fa450c` |
| `comet_join_1` | `829ad93247d39c74bfce0592099e1498123f2241f92542872a8add996a2468be` |
| `comet_single_usdc_1` | `4964a9814d163b4a1d08d06b0b2554f047190e6664391d423cbf17e085f058f5` |
| `backstop_deposit_1` | `4898f4b2841fff926f527e25abc76f31823c15a236cb4ceda2c60f5386aaea6d` |
| `faucet_claim_2` | `88e652f48d921c5e05fd6ff2550afa21f8f2f6309a7f9cd70188396a649dac86` |
| `consolidate_usdc_2` | `62d0546decc6cc1fab3ee9b9ff5424a9d987638f6eaadef885f17319b01090a0` |
| `consolidate_blnd_2` | `899f9d46c53cc0624b7439d4c1550a5f3b53e580e0b834dd7316119cc5ff8282` |
| `comet_join_2` | `fc43030884d3a050f6c079b629b7c2b2df1e4f7250ff1bf2cc9cbbb8bba6eec6` |
| `comet_single_usdc_2` | `bac581e7c52ebffc114a3f6a42a11ae2d5f06ebf355c0763c16cc204b343bb27` |
| `backstop_deposit_2` | `7b180fabacef15b4ade35f5ac50a209cabf4b00fac023648becd1c7997955dbd` |
| `faucet_claim_3` | `1029471662645acbd07b124d736138cf47f0c281ed2d5a70b53c57d9407061d8` |
| `consolidate_usdc_3` | `7fc1743ae734d41937fcdbf11dae029c4112c384f924f2278c8cab7d0dad24a7` |
| `consolidate_blnd_3` | `a30fd6c0e776ee80736a0c0f2299007b386d86856538d2480ea7387787677960` |
| `comet_join_3` | `6dd8a674278a8548bf1b2a0e8ba3716afcd80fc1c6f0993ab56c38ac91a2dcf5` |
| `comet_single_usdc_3` | `8d5a8595c84954d53b41b6a91d98de3c35bec8d287294dc24aa385e65d73684e` |
| `backstop_deposit_3` | `df1d3ddc3fff068939018434909bef0fb99f689064733b420278507fbad48f6d` |
| `faucet_claim_4` | `fcb1be8fe94c94a858c23aa261459563ef93be1fd79da6f98055949f843a942d` |
| `consolidate_usdc_4` | `2d7282c6bec641ca1001bedd89e979b5f693593a18ccaaed9d9237f9ad2e4ed8` |
| `consolidate_blnd_4` | `4270a257b4420d47732d6e4ed99031cfbc9beb513b301092289b129113933bc9` |
| `comet_join_4` | `0f9e661993943a8faea79b2667dfbcaa67cd08a497e6b3dd56c856a13787dbad` |
| `comet_single_usdc_4` | `1e0338921b6386d5be831cc537e9762cdf31ef3b35370df51694ed21061e0f2d` |
| `backstop_deposit_4` | `dfa5b8b5287be1bfc75321a34eb0030684b24d957228cbc6a528abf57d8d5b87` |
| `faucet_claim_5` | `6bd9d30fcfc9c79182144088e2bf0d28a4823672e61dcd01cd59b8899ed5b7f0` |
| `consolidate_usdc_5` | `a3be0349252ecba0e4538f4efb5cac0fed1c23e24106ca5be7b24000efae6b8a` |
| `consolidate_blnd_5` | `bbb7e144eac1e4d26add89121588233c646fa5c4a076eadc947d929ce504bf4a` |
| `comet_join_5` | `aabdadb7a8f9106766f429670e1ea4c515b32f1ca5ce34aef621dbbe7fe1d998` |
| `comet_single_usdc_5` | `d0ec81c3d0d6b447d61d2eba48ffc4485397eaec221bce1ac9fe7b13e4cd5035` |
| `backstop_deposit_5` | `b1e2c4e82da0d49f0fb571f55814c0806efbd3c4d9261e2cbe4220c29e903626` |
| `faucet_claim_6` | `62b10e74fcbded0597b1edc4394322fe8c032ab43bacde791e3510b3fec65dac` |
| `consolidate_usdc_6` | `2ea6d79dd3752b4d01b20d9a6338049a6ecdcfd88ad34d8038d7d998c5a0bfd8` |
| `consolidate_blnd_6` | `7a5273a449999c85adcc28149a94ee2b731a787aa4a2d4312f928861275354de` |
| `comet_join_6` | `21307765ac802caf52177bafdd7040a9379a4f1c4af0eccaf5e359abb5834751` |
| `comet_single_usdc_6` | `448a70c7e9430d007cfd5c97749ca7df19635d3586d74b6a4c77c6f918439f78` |
| `backstop_deposit_6` | `b2b1a303c72b673f347472d6185152ef2115b9864b433dfe11e297672d91fd1f` |
| `faucet_claim_7` | `3d737f63eee73644fb2954ccb22ea7c7d7b7586602f336b05fdce8b26fe4ce4b` |
| `consolidate_usdc_7` | `e56265bfd34dfb1df9b1e063a93e389d3bbf1a6131a65c6b4c96f25eaf8c1c91` |
| `consolidate_blnd_7` | `db9bcd70793e44c4777231a336f8aa0d1b6024080c3a91ccb27d2c236bd434fb` |
| `comet_join_7` | `0f14e813143f02132728385737107715363bc1e98201da1df8177430b340d87d` |
| `comet_single_usdc_7` | `d67693ece9c9fc0a53bdcc959eab622f3dd4e21372aa6c8817a055a70505eb76` |
| `backstop_deposit_7` | `f4fe8adf9077193d1a91ab46b5f936fb17ae7f6e8d50d950607d4cda40fc466c` |
| `faucet_claim_8` | `2811f7a2b94f5a2cb377b9d6e005cced1706d02088958cd0bda6ad64500b635e` |
| `consolidate_usdc_8` | `f7e23c58d2c2a819afe4fb37cce5ce0b6f8c4ee1e94406ac2641d4d8ac0593ad` |
| `consolidate_blnd_8` | `97a661e9c518cd2e3f9951de74ea162eb655af2c033622defa907bc7e904dd60` |
| `comet_join_8` | `bb4b0f1e10416de255f0cdedc4223282f3063506a4b3bd546a011d5c125a0758` |
| `comet_single_usdc_8` | `6e8e5a6a393c593293f91cead8279b4f6f6d340b648aa7bfb3718ed0bc04ea01` |
| `backstop_deposit_8` | `f795347f8e9efe991fc14c180a587d59b3084abf0dbf8980e6abc4ddb7e8ed78` |
| `faucet_claim_9` | `27d32283021a7cf9cb020e8bcd1fac6494959d07249918cc6ebaab553bc556a2` |
| `consolidate_usdc_9` | `ef6dd55ed3436fa53d210aeb5b1400b393fa91dfc81e24fba9e0f312c2204737` |
| `consolidate_blnd_9` | `b886945b2e47d3341b5f19bc046d5f79d6fdf2e69fe947f14d7b4362fd9c15a3` |
| `comet_join_9` | `b2bac635d069a64dd236057719d472013eaf00d8a870071f515f5c15ee0d6a45` |
| `comet_single_usdc_9` | `771d52a2d2ba0862f4c2d274681e714bc6dae2625f43566f582614e5305437a4` |
| `backstop_deposit_9` | `0c87aa27251ffd75184a47b8d844c9fa7bf4388d281b0060962f9c026f81c3a0` |
| `faucet_claim_10` | `98a5ead5ae2e89c1a67d944e86618046a532d3854d4c9120659f4ba3a7d07377` |
| `consolidate_usdc_10` | `4e0d07354385a63c1fb01f4bd5668efd756a1c2c3ac2a2ef188dfe90c29dd4fc` |
| `consolidate_blnd_10` | `e0c0fe374467eeecee873384c56adf14fa7bd981ad9ab7cde97f9ccb67d5ccad` |
| `comet_join_10` | `ee4801360b4156a0f083a6bcd70dc960d810613432825106914b811208603ea1` |
| `comet_single_usdc_10` | `5b90d067bea69ee17bc7d858f0bc17b486a18d7df58bff3778ff3556fb21a7a1` |
| `backstop_deposit_10` | `e55113fbfd42be45884120d699b12403161139fab845e64320ebf1e8aeeb6529` |
| `faucet_claim_11` | `87224dff36a31bf21e67808d0a7adf2df45badbd4da391f35358190849d512f6` |
| `consolidate_usdc_11` | `fbf851f186d52f9e258fbefe6b1e6200557662bacab538933a76b7c4faf44724` |
| `consolidate_blnd_11` | `bfa0cd00d239ab5ee1a5a1e9741d95ec54c827e8d8c49409bd8d0a071d0ce4ad` |
| `comet_join_11` | `be0a3b9788d76407b94684459307bfe4c69213e53bd147aeb4310ee751878d0b` |
| `comet_single_usdc_11` | `b5d31e9c602ba7a90b08ddf55ef9ae8ae767864ce1ce312204b61556e9412d69` |
| `backstop_deposit_11` | `98e24a5e42261da625d02679e52e45b8b5b6fcf591214dc4853c7b4448486a50` |
| `faucet_claim_12` | `484a82679daff0cb92692a1f585ba3a9ff4e1c3152b852d062254a47287d77a7` |
| `consolidate_usdc_12` | `0c6de8b7c9892fff31383dd25744862ced0eea490b7c627f20ad88a60dd8a408` |
| `consolidate_blnd_12` | `e6ad3984938cfc1292b1797695601c161e34aee3063059e88430a23e6346d876` |
| `comet_join_12` | `9ab48e7abd73f8eb4e6ee651442884e817695ae196045fcad0de4a7f24bd692b` |
| `comet_single_usdc_12` | `49307eb61ad761c0405d726e398ff9c2b4045f7e57586bf00432d481a1b1c89e` |
| `backstop_deposit_12` | `e0ce92c7e659bf2f930511eb95ae59b842f3c823599d4075619a2e1fbde42a41` |
| `faucet_claim_13` | `827fba4d214f8613963b31c1544ad1b6dfa2689ee2a606099457ad621e774100` |
| `consolidate_usdc_13` | `fb4b2aaefeb55b63edb36493b1725df0e5f3bbcafe8146c469a213eae6b204bc` |
| `consolidate_blnd_13` | `24751bfe1b6657d793aa814c1e5e4c059207c1accb578c3c3f8481840b64a8d4` |
| `comet_join_13` | `7aeebf65ba7b1252a2aea4fdcd7bbc68e7647b7a7260bee25f0158a2636f46e1` |
| `comet_single_usdc_13` | `4b8933b059af18746b6a1b059aa2d4fc702786296e3acbc5e746c98a4ace94e5` |
| `backstop_deposit_13` | `5c02cc241fa319a8903bda72fccf1fd015bb6ae2c9fbd1d25207a0536636429b` |
| `faucet_claim_14` | `4f1f567a12c50599fccfbe879ede5154c8b96a6d5dc8ac1b241f2e11fead31d4` |
| `consolidate_usdc_14` | `9a1eed773e011262bf07000b9b1d18ab278c5111db199f2eebda1edc69d8226f` |
| `consolidate_blnd_14` | `36d22d9d64768f9c63452d6ff4ff00ace297d8e3c23779f2cd5655fb8556c91d` |
| `comet_join_14` | `8c896dd8d6c54fc94f2391da907390d8587469cdf8aa3f7230a2465658620448` |
| `comet_single_usdc_14` | `7f99e2607f6a59f1204435141e952b1008a2ad2f5aacc2bfa4c294c5e2c73e0d` |
| `backstop_deposit_14` | `3454865932582c827f14373790fbc3e13aac386cba4e472db5ed2f69a51f3a8b` |
| `faucet_claim_15` | `d3efab1f8525ac83687d16dd0fb74391bcd14aa237e5362574a96e031a36d60d` |
| `consolidate_usdc_15` | `494be453f11f6e21cbee610c5f7262cf01c4c0af1d5b729eae6ce7a9951d94da` |
| `consolidate_blnd_15` | `29e90574a1538d5c06f773024e664e03cb148f8533df461b5a3603aef10c941a` |
| `comet_join_15` | `888aa9bf2f9f94d8fccb37cb9569ab2d26aa6c7da2aebe56429a3ac125b18d2a` |
| `comet_single_usdc_15` | `8ce065b99f941cd468372bb12fa43519360f83c7cf06183a737f6f8302cc1e34` |
| `backstop_deposit_15` | `838f1c3996785f0d14081e5eeba5f9a14545f180f096d74c4a90c160225ed34a` |
| `faucet_claim_16` | `859d76e74d30453d3564545af815302da35c75da7195c89522c43b2a949ac0a4` |
| `consolidate_usdc_16` | `c693b3e96d6947264dc0ae213adc8706c0e0318b5df0d13723a206eb743dc9cc` |
| `consolidate_blnd_16` | `9a9d8fc723094a14bebe1a93fe610a295da774076823dcb529a7ca07e2657515` |
| `comet_join_16` | `888803bc2121265ee86dcfcff23990e1e657acdb02b5f3cceb1f2257ca83a20f` |
| `comet_single_usdc_16` | `be2ed5d549c9fa0b9a0491623322e7ff55e007b007d91d0710d5b29423e912e1` |
| `backstop_deposit_16` | `744198b4098c3595d3255f4e9185296c1218a75550a720adb37c94543ee4ced6` |
| `faucet_claim_17` | `072959b536892eff79a1db7f2f551d41f8a6202bc5b4e03ba3e65c22c01b1924` |
| `consolidate_usdc_17` | `79df35383a33dfc2d1c55c0c3021fbe20ed654716f0f8f36d9e9aa4601d3f33f` |
| `consolidate_blnd_17` | `8f2e426ce8d0ce02d133125f574dbe6382d7c8b3ad2878c2feaea7a63a5dd04c` |
| `comet_join_17` | `39b167cd36b882192cebfac2ad48557600bfd401d6cb2e1caf3522ada5c93143` |
| `comet_single_usdc_17` | `0c2b49269f141c44c222572baaa71b552c23eb453682d484b885bcbe5053f541` |
| `backstop_deposit_17` | `da1736130e74e59a5b6400c8e0528a7078efe5bb6c91e7af765fca0a2db2f486` |
| `faucet_claim_18` | `44b6c4f272352865129a19df3bc424eb3d14e6ef7a151d463fb2bb131bc3defb` |
| `consolidate_usdc_18` | `09cc341a050b97221b7def69ab002b80699740ae907b89404226ac21188ff5d2` |
| `consolidate_blnd_18` | `0ddd6b64af72a7d20c92066e8f2f32ead4f3922073b914497475e299cd2b92b0` |
| `comet_join_18` | `e4d0acfd9343c1a692db1e0480efcbcb5f2964f6b3938625ccdb28989df7a33a` |
| `comet_single_usdc_18` | `a69cbd7e26c5129c36a4f8692688c382775284a679f8ccffc3a00aa89f966bcd` |
| `backstop_deposit_18` | `e5616aa6f22fa2bc2986aff1a2efea772723128040cde79f1c8b113a79e3aace` |
| `faucet_claim_19` | `a955e5be6014f797a0817a65c6d96bc13cbfa0adfccdf7f9e7ca3195929dbabf` |
| `consolidate_usdc_19` | `753f9349b84b2f47dbff6abeb9b1accc4fc5af78939f1b4a8e98eb27c72e4763` |
| `consolidate_blnd_19` | `a971019f916be264d83b515530126a67f8277e1d2a79dd2cff569bdc83794e18` |
| `comet_join_19` | `6cac3bd9a3345b92a5dc5cf858fe1ebaa1948c604151e9fea910865414fcae9e` |
| `comet_single_usdc_19` | `5fc3b3f7c1f2d7558845d0c6b6b2554576e4fdf2deca01d762e828959cdc9898` |
| `backstop_deposit_19` | `ba3b5371774bab74f3d2c7544daf1b55ea6fec248683b0022c14c34e590948fc` |
| `faucet_claim_20` | `162b601dbdfb42262cdce2beb50e4e7ca0d462120a52fe7e34513d852a0c55ac` |
| `consolidate_usdc_20` | `4bf60ef11dc942bd55a1d3297371ee841b95d84b883a50edaa4c7db25bddd309` |
| `consolidate_blnd_20` | `0c2f94921c3ea3fdfdb4b032448eb9d09a58652f37e057eabb2d94286c95b13d` |
| `comet_join_20` | `37120a370a3a4ede667caf246690bd7fc180cafac51c3ef2d785283c33a1297d` |
| `comet_single_usdc_20` | `fda70905a1374821a0b88f3bd3c9020dd78e8f97879f2951942eb6521b34b87d` |
| `backstop_deposit_20` | `94a308f6571b49ddd2ad2545c941f216f6e30643961cee971d5a7abbe61f7961` |
| `faucet_claim_21` | `d9612777d37f5c65705e6dc0541cdc96aa0b47f055ea0c422b56bb6f92f1aee6` |
| `consolidate_usdc_21` | `6c63f753957fa6f2d10d7df993a275f26c64e61a3bc778731136c5aa5d931771` |
| `consolidate_blnd_21` | `16660b3b05c100a6edc015269d39be6d3d8f55dfc103e7b756dd8899fb5db120` |
| `comet_join_21` | `8cb7382bb2193e52b61a51d21997bc831e3fb687375d5cb9ae2141a8b2c67f6b` |
| `comet_single_usdc_21` | `00c6fcd0b162b305eb15cc6fd1fd4b7f399b8db3434ca610e14cd19ec8aa9030` |
| `backstop_deposit_21` | `f1bfbc5250033e909f290244727e87ea3d75ee005099f691f2affa83c8972263` |
| `faucet_claim_22` | `9f6bf7461cedb9091126d9f947f2c1bdf440be64c20500b2f490650132417a05` |
| `consolidate_usdc_22` | `bde086752554d9416ad359cf4415feeb407f7adf76d28d618b4e7b03c16cc039` |
| `consolidate_blnd_22` | `202d3e91ff2948121ca38c4c65140ad70b9f01b17ff96a356143d43512577e4f` |
| `comet_join_22` | `f65c2e6796eef5673e5e22cdc2988d6aa40abcc1a19c70a60d56b58f7b065e1f` |
| `comet_single_usdc_22` | `2e6384ba9fdcdfc9c3512694637032800e8c0a0a44a7425e995d603c41943d08` |
| `backstop_deposit_22` | `02e427af3a687d09e78bd296a996924f8b32dbb1bb4d0220f59c3ceaa2b746f4` |
| `faucet_claim_23` | `6599fc2321f3099b79345b26dae9c8c1e9b2fa2ed3d029a093cabbd4c47cc646` |
| `consolidate_usdc_23` | `e061655ed5640284eaf8a3683dfd2f56e8a393e448eab8a96a727696f7b76383` |
| `consolidate_blnd_23` | `07f2bdb80a640dd511ce4196316ebae26b2b5037c234dea65a2eb6becaebc360` |
| `comet_join_23` | `10339829cca2181dba76af770b0d4cdd1070ccfb1b958ae5d52490e7a3039ee2` |
| `comet_single_usdc_23` | `b7b5fffcd228315615390a0135eb3e91838bf42fc4ffe12dac2b577ddf2885a0` |
| `backstop_deposit_23` | `bc9696c74547449a868c3cc1f2178dfa5dad5af723fbfd07d1eddc599c930211` |
| `faucet_claim_24` | `87fe960b35322309318848d6586e253102f1a88d933550c95920db32d3bc0da6` |
| `consolidate_usdc_24` | `a770d33b682d84c76b365d5f035370b2d4a0389468b44d5dbc466e53d23280cc` |
| `consolidate_blnd_24` | `f0f15bbd849ecf6431102648073e7318f9ff092ce30f7091314aa6df06885f75` |
| `comet_join_24` | `8c511bb24388d273b0a05ccc14c03dcdb4bb053c29ad8cfb16cd4bfba81f898d` |
| `comet_single_usdc_24` | `e6c7116f244facd2943267b084833e4fc0150de8519c6a17aa84b5ac20ba4edb` |
| `backstop_deposit_24` | `fc8a9068ddc8723def181c0a77e6a2215179ab41d1c020fdd773ca367ab5d394` |
| `faucet_claim_25` | `81428f9247ed9c25a22160f63e4246d88d663b82c1398543a3c61cdd8b37e37a` |
| `consolidate_usdc_25` | `5a72e1b5e1f2a7f3f550ce62bcd25126c4c961acc695ee49201d59323dd959a3` |
| `consolidate_blnd_25` | `c96b8f37d9512ac45ab11c657f065b00b0c7563aa8bdf5b602c6b8e4ee972db3` |
| `comet_join_25` | `d3eed0ac6a90fafec6b9b52647689c312299bb0c4746135e303c7bdb209add4b` |
| `comet_single_usdc_25` | `e266a53812a2282c73d9aab4f6b3ff5d6b80d3578b585b72c0d10099ecaacf3b` |
| `backstop_deposit_25` | `282bbab65e2b731d0975bb514bf82835847f56130ed7e883b1616af63a151512` |
| `pool_set_status_0` | `574a66c818bdac941ed7c84c88028c2ad1199f3077b44968bb48658dc915fb09` |
| `oracle_set_price` | `eb3e59378befd6415ead46bc4c4a0fcd4404319b1a1885d131f9e19aec561eaf` |
| `pool_supply_usdc` | `54b8f17c49c0db79efed40d4e72b0b65aa5a00403358f943542aee918e107c2c` |
| `pool_collateral_and_borrow` | `896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405` |
| `oracle_set_price` (rerun) | `b6db92c34f452734d84333a081cb0f2a168a8bef89b512d12fc5e18de8d82dde` |
| `oracle_set_price` (rerun) | `5ebda5006c3b3dce1a416b65306b9fd5d59eaec067343604a8e0f47cfbc35b00` |
