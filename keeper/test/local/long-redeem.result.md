# Tidelock long redemption result

- Mode: dry-run
- Generated: 2026-12-19T20:25:07.942Z
- Network container: `stellar-keeper-long` on port 8011 (protocol 30)
- Pool: `CC54GKWCNML52V5QNUV4V6ERT2EESTYBV47ZD5USSYNNWCUAUYUHR475`
- Cover: `CDODTCI2DP3M4HHIXYNAWDXM63DUL725EP2RKVRXN7EDS54F7PLUVSST`
- NOTE: `CBKDLZ76EQ5J64Y5WNLSCZZAL752HSNV2PCIEKZEBNFO2ZM3LDH365ZU`
- GATED: `CBB6QGGJPH3YGETGAQWW24AGPT4ZIUWH7PJXP354WN5C4GEZWUDXPG6O`
- USDC: `CD5OIONOUCISXRURMRJ5MB6QQQ6SCELXLCBFCRQZGTTYY4RIH2H6QWKY`
- Loan escrow: `CBJQEMOXWFG7WOFK4L2BDKC3ZOFCQJSKQSSZ3JFO3LHH6DTMNQ7GQSZX`
- Holder (liquidator): `GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3`
- Request amount: `175000000` NOTE stroops
- Request `min_payout`: `175000000` GATED stroops
- Pool at request: `pooled_notes=175000000`, `pooled_gated=175000000`
- Expected pro-rata payout (`floor(amount * pooled_gated / pooled_notes)`): `175000000` GATED stroops
- Request ledger: `182`
- `ready_ledger`: `17462`
- Holder GATED balance before completion: `0` stroops

## Outcome: delay check PASS

- Keeper log: `2026-12-19T20:24:55.443Z INFO decision market notes="complete_redeem skipped: holder GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3 not ready until ledger 17462 (current ledger 194, amount 175000000, min payout 175000000)"`
- Ledger at check: `200` (`ready_ledger=17462`, remaining `17262`)
- Cover `Redeem(holder)` entry still present: `true`
- Holder GATED balance before/after check: `0` / `0`
- `complete_redeem`: not sent (delay check mode stops before the ready ledger)

## Scenario and keeper transaction hashes

| Step | Tx hash |
|---|---|
| loan1 open_loan | `0fde44802309b11d59faa4fabb5a44dc5393d059d4940d97defb3cd81f5944ef` |
| loan1 authorize escrow on GATED | `1e78b2e15c8aebae791326fe56555a20ad2295787988685c7938ccbeabd132d0` |
| loan1 open | `c54301284059231814f3052a084817bc42a595ba14ee870b1182d45fdcf9b5b5` |
| liquidator supply collateral | `08c245c77cd8ccda45874da5996a0d43df1752b6e0d9373b6898dfcf3b3d6276` |
| oracle price drop | `64dcf01495437d90ecac36cbfebe16990dbed275371d5ea44a561b0b012dc30c` |
| new_auction | `9f53719cac12ebcfad859a9ccedf146c9b2cf7c335f055312e731ecb9525a41e` |
| fill_partial_auction | `ed3e632d53d2e0649b79e03c7a86404a8bd854a0f294f2338fadc9ed518027d9` |
| keeper sync_orphans | `7dfdc422ac08309cb714d4dbfc00e0f1c7008f5d20c2bc12ec34e4ef50184889` |
| keeper settle | `27656aab5be468b167c1ec97aa1e89fa269417ae9768b3843b12161d127b3b26` |
| liquidator repay debt | `0461c8dc9772525a9abb37a8f3b6fd4aa63e08c0c80638ffdd7b1f8d254b1f16` |
| authorize liquidator on GATED | `d6df9f3ab4103e8b860555badec2fdf85f5e9cfe57c928387f32b2d0d6c4c77d` |
| register_redeemer | `8ac73487f3779f69ea9f8a58282ba7c33fba9ef2bc0a86b02697c5c0083037cc` |
| liquidator withdraw NOTE | `9df672b0e8e0f01084138ea8e5bfefdbbe6f85809f0e9942bd4851c0efff4878` |
| request_redeem | `c808ba94653c7fa51694ae9c4b6abc219a8b9dcf8151e54b904a796bf53e0731` |
| complete_redeem (keeper watch) | not sent: before ready_ledger |

## Deployment transaction hashes (from setup.sh log)

| # | Tx hash |
|---|---|
| 1 | `3c0c87a6e9117ee8f9613c9e554093bc490622cec5995c7a38f5a39f05f90805` |
| 2 | `3ccd0e05ac0af4393e57c908559d0767c740d1ceaef4854411b86bfa40e0479e` |
| 3 | `7d150fe840092b5d80f3c7926ae2ee3cb4787684c0831bee3a55010f2f45e5f5` |
| 4 | `51168db42cad4f5974106c87bb8593fa55285830dca991778119d001289b1a89` |
| 5 | `b5fb8a7064e7850c1f55838c7c2aa08b41eabb02ee1aaba0e31cbb0954685e67` |
| 6 | `877dbc3432f7bf9c6e3620653ebd3e24b745287ec69ffbd8655cee47ade0db17` |
| 7 | `7cfe37013fc9100ab014559f17263a0783c2eac01fb1d383950b70308ba0f043` |
| 8 | `e3d4ec3d275db1780c323f35b490bba6e45322232902ec0050402663c272cbd8` |
| 9 | `3bda6151eb8eacf508159216e6a465790db50bc81fec9e275c2e06961242d702` |
| 10 | `f43445bd43efd97955a344c89bcdc9656adc1073a15007e301ba21327afb68e6` |
| 11 | `dece5a94a98462e770abf6514691b38403075d2209fcdbd32f547b0c4761a6b4` |
| 12 | `59a340d6531a1517d42a0aaef87d74a24d64956166ad2295f5cf90d8f501afda` |
| 13 | `31403ade2955ecdc53a16fd6682adcc55151f7db8e790f1c4079ebc5c3a79fd7` |
| 14 | `7047ccdbfe0ea9938fe719af8b05d6482fd34ba2c594bb25e0d0b0b836dbd218` |
| 15 | `8295e19e767165aba9988dad2761ec5af67ef729fe064cf08db5a470cb840ff5` |
| 16 | `4d9489d22bcf6fa817f6e03eff5eecc6549af417eab45ae5d8e4b98c468a142f` |
| 17 | `242adaa9ff17739e44d530ee5b0dbcb19930596aea59c537a8f24c7dd187852a` |
| 18 | `a57a82be7de8a12167c1a80e9c4f76a8ef85df43e8a2d630292c9f6f1be308e8` |
| 19 | `2e6a8d359cb34cc868e1eaaafe61efd5383017792e6f9a7818514a860628a0ba` |
| 20 | `4335be2887aad89c5569ecf9ac1b95e3ad50b2144f8119f2b3cd15154e3bbec6` |
| 21 | `cf42be3d256e3f0250565877ee2ad5e17ec7944f9ced943b645d3ca1051be2c0` |
| 22 | `4509452ed2d4d2bb125abec6c1e32d0303daf9b50e365c317c322f9decc9bd59` |
| 23 | `7cf9902cbc275bd09cf2a57402e518fc8464117fe91bd0017f57970d3bd04f02` |
| 24 | `8f99f577d15439eb4025340e0b6b13a0e7a6e12e745c4650959d58d0f2a7f01b` |
| 25 | `ae3e1a7b3202630542d218e9b723dd0424d68b65352326c5dd5b5604c36af38b` |
| 26 | `ad499906ef1f69d3ea32d531c8fe70ca2c571746070a2dbec7fc7c75f07ba532` |
| 27 | `53a312ecbc088a0afc9c349c0e77d65370fab60d4821b41487c188fdcb69cdcc` |
| 28 | `9abff270e5961c3fc740c899fbd2de44bd8319f45e0114ddcd7cd405d03009f8` |
| 29 | `8857948fa7114e1b10a88685dc757c9ba63cad81355bcd6910b726ecdeb70c46` |
| 30 | `80e933499ffcf61806c83a6167d08990e1e335009f572db7bc3023064d444c87` |
| 31 | `1d4f8e88f21d234c3cb113aa34a899512b2dc0599d63f3bb6aa78262ddefde2c` |
| 32 | `e7d2cf9f1a0ea9f7dac23575bc2cf780f348b2837214fbd32f4ead19db64c358` |
| 33 | `a945b35e403a99268aaddb0bce4e72a71ef166e167aeacd9fe2ef5d85ebca4fa` |
| 34 | `847202387090c8a6b185c322eea2ab45f07e6acc6727771de3eddc763b2cfebc` |
| 35 | `a3ead3c05b5a07eee84fd366dbcc646ac6ae99831581ebec9ee7aba39c96a682` |
| 36 | `74a6516ba5e91af79b1c23aded57aa16340e5266fb471aa2003adeecf3614db1` |
| 37 | `e757037875a939bc604e39ed84fbb2025ba075c0f0ea711e521cd6a8f989cf90` |
| 38 | `8f19d7b9cc352c3225de1c042ddd150ca98e1fb78a9fffe81a9c15b2d085d8d8` |
| 39 | `85dac91a37f77688ebf5695e4207267af3030859b174df09a21a2bb8d8ecd748` |
| 40 | `9fe7dc31059534dabeecc4f6e34e4f40a70ca29958c5559ad7c95a879914573e` |
| 41 | `e56891ff5bb004060861405cc9bbdae104e787a03c2ea2d1abbe4712ecd9bc2a` |
| 42 | `028796b3634af50edcdc1aaf19a2b808126a2ca63d8a25f39e1c462a3bdf9ead` |
| 43 | `44b46b3dd24bca27a53e165986f2351118b07daed50184fdf7269d31fee06b07` |
| 44 | `f826e3ee5f1e1b0cc8c48c0438558841138a02904c35db76be1033a7398caf30` |
| 45 | `b11ea025a10bb48011d01731bf2a9e8dab9a49cb93cf037a170b0e84a130f544` |
| 46 | `139cf18671ddd0a190e9a2bfbae1f8167947df20b8720e1e83bc1ee7756eb834` |
| 47 | `51aa47dc60e449cfbbb5ba974b1fe40dc2df7e736911c8fc2ff45fcb00030690` |
| 48 | `2fcb4a1661615c2c755e1babc5e0ab7ad99d6fc525a8e98f36eed16c080a9a86` |
| 49 | `1b36045821017679d29f350a0d183d096562615fc7c1f7fa463b43544d850f31` |
| 50 | `01da39b675da0a537e3f9f7cbcecf8c67b067e98be288be28c11bc5a0082f123` |
| 51 | `560d9d9069df0e96757ef9e53c91b1a68977fd2a317bc767133ca6968ff0db13` |
| 52 | `6091737bfb48a08dc812a2b5eacd038936bc2d674cbc06ddf2cb4e430c2ebee1` |
| 53 | `af326969977d58b8a7d10c169e43803e417964aff941155d7b7b87556fa5c003` |
| 54 | `24443c0ac1371d8b15aa9f41d3bd0f89aef079e82a3fdbb04c830ea7c0bba23b` |
| 55 | `ee6bb3f1f3c8bc93345fbfa53ef093f674f8f03809cc50303f6d23ee6ce7be99` |
