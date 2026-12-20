# Perihelion long redemption result

- Mode: success
- Generated: 2026-12-20T01:05:39.300Z
- Network container: `stellar-keeper-long` on port 8011 (protocol 30)
- Pool: `CC2HPBZLULUADO2NKCUTBVAC3DFJXZEKURXMX6AZ5XUHNHBJN764S6FS`
- Cover: `CB6QYGO4YZATLDJR3DLGHSNSBLQALMDKAWYXQKDGVPYMI7AGRTF5HEAB`
- NOTE: `CABKNPT2WZUVFD3CUXN37CC6FVCOPVFNKNFWHFB6K3DFOXAWCIGVOUSU`
- GATED: `CBB6QGGJPH3YGETGAQWW24AGPT4ZIUWH7PJXP354WN5C4GEZWUDXPG6O`
- USDC: `CD5OIONOUCISXRURMRJ5MB6QQQ6SCELXLCBFCRQZGTTYY4RIH2H6QWKY`
- Loan escrow: `CBYUF46C2CBKZYEE5PZBDUMZ3FDJ4MXPUR7JCAYRE7ZCYTTZZCHUYMCQ`
- Holder (liquidator): `GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3`
- Request amount: `175000000` NOTE stroops
- Request `min_payout`: `175000000` GATED stroops
- Pool at request: `pooled_notes=175000000`, `pooled_gated=175000000`
- Expected pro-rata payout (`floor(amount * pooled_gated / pooled_notes)`): `175000000` GATED stroops
- Request ledger: `187`
- `ready_ledger`: `17467`
- Holder GATED balance before completion: `0` stroops

## Outcome: complete_redeem mined PASS

- `complete_redeem` tx hash: `4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a`
- Receipt status: `SUCCESS`
- Ledger at completion: `17481` (`ready_ledger=17467`, request ledger `187`)
- Cover `Redeem(holder)` entry removed: `true`
- Holder GATED balance before: `0` stroops
- Holder GATED balance after: `175000000` stroops
- Payout received (after - before): `175000000` stroops
- Expected pro-rata payout: `175000000` stroops
- Payout matches expected pro-rata amount: `true`
- Keeper log: `2026-12-20T01:05:20.220Z INFO result action=complete_redeem holder=GCOA5VYUV5XQXEPWCFS44IPD255NF2JCCXKN64ASOEHS77BA5QOV7SA3 tx=4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a ledger=17481 status=SUCCESS`

## Scenario and keeper transaction hashes

| Step | Tx hash |
|---|---|
| loan1 open_loan | `267caacd8ef849baf388f313460eae9510d67ffaccdc212a0ba59f474a21352c` |
| loan1 authorize escrow on GATED | `f9b7ecd693ee42132d81a4e112b09499b9fc714a941645163a66622a89e82497` |
| loan1 open | `b7e42c36ec590a1467cfeb157ebc49a89f35de4df980595d1dc3ec342a57a0ec` |
| liquidator supply collateral | `c5e833bc6b27d16a731ad535937d7c241b140265e3167601ddf8ad70e572afc8` |
| oracle price drop | `d14beee5cace78e501e9e0c3ed6a26f38145ec5ef553aa39e9a271a80b0fe9b7` |
| new_auction | `69ace6d129ee7e0b320cd9e33cdc9ac6295271f1a6c90011270972e92ab6fa82` |
| fill_partial_auction | `9a03ecfd7fd8a5aa1c4051519a4951a6ee12536a06f9dcaa44916f189ac7c161` |
| keeper sync_orphans | `0e5c12d337077635e4075c6bd97fe70d5208747d0afc5be99a54bf6d21219676` |
| keeper settle | `f23f23720f60b2fba652ce2af1c0b5422cbfb89c0eb51007ee34756d5cecaea8` |
| liquidator repay debt | `2779ef5c0da175b18c0b54ea35055089765eb6f3021b123f39ccd2587a6acedd` |
| authorize liquidator on GATED | `c20612f5dfb4565abb2e125ebba4b21fb041d4d9fbc487eacd7ed5a2e440971a` |
| register_redeemer | `504431ae8482c2fe89479fe0fadd69b2bb492518253ee94d92288d37d6dc99ed` |
| liquidator withdraw NOTE | `94800a5094128ea25eddfefde03f154fda28ad7ee11fead5b375e2d0f1c17bae` |
| request_redeem | `d2537f510aded15dfbb100e0f7b20d33f6e72db52b345463b01e44a94f32a20f` |
| complete_redeem (keeper watch) | `4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a` |

## Deployment transaction hashes (from setup.sh log)

| # | Tx hash |
|---|---|
| 1 | `3a12959a5311f2973e4cc3824fb9e15af1e20e5b6b93308e8537e9a18e6adde4` |
| 2 | `835b9e329bf563a2efe0926e113cda2488ae6d8f3b231abc630d5e68aa460afd` |
| 3 | `eaaba0d8b194f053ba5bc26c6af343d06269b18a67eee61acf16658e1c04e31b` |
| 4 | `7b921c60b27ed125173f5208253d9b1c03846c8fdf5c50415779925c0da66ad3` |
| 5 | `a185fc1a4acaad03ad525e044ffb764dd621984e09743def8c15d0489584733c` |
| 6 | `662eadc385b23c4c868607b95705b9eb36781302e8eca6853900e1934176bde4` |
| 7 | `2af914ed524ad6933c4b7c89a54f8320248aacf6e2993956b38a2966c78e7f7a` |
| 8 | `83d49dec81ed1903fa1cd4b5afaedb8183eab9131c91ba7d46580a1f380626a0` |
| 9 | `3bda6151eb8eacf508159216e6a465790db50bc81fec9e275c2e06961242d702` |
| 10 | `f43445bd43efd97955a344c89bcdc9656adc1073a15007e301ba21327afb68e6` |
| 11 | `4d6731858f71141708787cb910cb87b513b90b50d3a7e6ff3ec87e51b88e8d84` |
| 12 | `62e0cf49e2ee90b5dce0848c33951f442b8d0922cdf00e8a11b897da0938f976` |
| 13 | `12b404dbca5a65e248f6fd8cec4fe3ac7cd3675972218a1ed053a7a56d358094` |
| 14 | `82770dbc7b86b287bd80e8d37cfbf948f42f589145f942d972a877c14716bcbd` |
| 15 | `341e24c2c3b6f58e61e1d6e5260f6ccbfa5983ca7271f27302b434089c64d1de` |
| 16 | `7b594f6b06d205db48e4ecc1c4666883ef401f9d00611272164467b0885d051c` |
| 17 | `7ec5afa09ec8dc24790998cfd850502f5b4e747e4b57f8f40692ee9a9cc7b747` |
| 18 | `fde67b5b7e560e6a96ccc1f1d94974c8468f4b7f77e0ce9bd62264eb9f21ed6a` |
| 19 | `f6934d3bfc8296f635da8758c94fb4f44dce5b6994b8f6079a9b99824dc0e3f6` |
| 20 | `8538e8a7773183859b40e1fa45ea52287797081ea13d0af5134398709f6d851a` |
| 21 | `1c63ed0d5aee69bad0d75adf813168c6a70888084977146701be35b9e1ea41c2` |
| 22 | `1478fe579da2de498dd6974b0e3b2cd3adee0e2da36faf4de0c5009ee3ab81b6` |
| 23 | `4dddef98d565f4dfb28656816904897f6a6fc03fea50ee096fe76d6ced734946` |
| 24 | `4f9c7c86b431453b8c9231ed676be4c062feb2e576a82774f56ae4844a357a06` |
| 25 | `8ee725f261711083518354ae614b2cbf7e48998f3a60b4853d7be6e754af4186` |
| 26 | `ed1729f4ed7eab21a2672c05cbad0331f4e1e20b1eeeb52f50e179e00039522b` |
| 27 | `c717791c8a8abb81d4ac2c3836b9925ac8e5a80524a5d74e5bb8bd29be431db5` |
| 28 | `74f346ff52b83e4d4b51c85e83703f43b7f6895c048eb1db99f0fd96ed1f566e` |
| 29 | `87ed3b0c23a1bfab5e3715c3c61f6404198610d1d3d0c918ca61d8a7e0ad8f67` |
| 30 | `108ab5d6e0c5a9bb52e1044cf96042bc87e6b2ed792fd40eeaf6a1c65d939f48` |
| 31 | `7e5de9e37d37add6180498b4101a0d35f0a96bac73398b538a813c0636988bcb` |
| 32 | `a0a0fad6ee6174e09e80740403a4cea02a4bf007f3d282e72d1da5c6a31adc96` |
| 33 | `c00dfe4bba01fbd5bf6455626e10dc1a94e3f5e766c4623c41503418a2a07d19` |
| 34 | `da6dde6826a26a4ba93c254eb37f2da91730bac4e316fbe0bd504eb3b8eda079` |
| 35 | `d1cebc6e3a4437d3cce2099de7a828fce15d26efb39e095949b0c1caaa0741a6` |
| 36 | `737556655f74d6c40c630c9a9319cef641760a04df5acac640a3c0406b5c50d8` |
| 37 | `47aeb2a45b80a883a98cd73ab05c58ee229b35e1550bebfdd759378c9d8de873` |
| 38 | `caf6607b81fcb8c313a30ef4b02d288b9b03dcf6e586c574b68faf1ee40d357d` |
| 39 | `f6dad866dd9c980d98bb99a8b5bbb54cca4a18c016dd5aa4d831dd8a61cfdcfe` |
| 40 | `ab8ed1aa8eb305eb075e01fb26b930adc50030a5a43ba859cb13a36e0638115e` |
| 41 | `2b6113ba6167ba6d2cab2cdc77b83078b608ed30f5074025a779d3fedf4057a3` |
| 42 | `b2cc8a51550ad2083267c366b381d19ac49d6c5c7bcf28d11096ba075195c438` |
| 43 | `82ef24e80969c290c8321a85f90354b5e22e8f840566e22b94e727b0277a1f90` |
| 44 | `d65a9f29423fc6fbaf19ad2179646a554232b4af831bf48a9e18e05989093580` |
| 45 | `32335891eb1ea3a8f775fd42cadaf0e4f2bbff02902cf7198ce5fe80939e4863` |
| 46 | `38c182268144e76fa49e52e3605428694f06201bf39b336c49aeeb473f852174` |
| 47 | `1659064d0ae160eed3fc670a1f524372c67956800da6527947935fc166049419` |
| 48 | `633104e6ee6c1869e75c8b6a06802178d704a718feb0f9c6229658a10e0a57d7` |
| 49 | `f0add362372b7dd7b76a48d1b3b822af03c326da3a4833ad773c0aca7b26f6a8` |
| 50 | `af89423c3e19745a9476a33d474ba84897da15c32f58c03abde768786b294e55` |
| 51 | `e2b3e3677439dfc317202c5561b37ecd75dd4c4141e3cbd3f15002029e5b2d47` |
| 52 | `3d532694f97c0a0d6240f52a395482bebd3ae4362b195abab5c355fd991102e5` |
| 53 | `94088cf04eb9a74941b2327d89e674943a2cfb09b8bdcb6748c3e606068e4b45` |
| 54 | `36881e8f626318359bd6ae410b44df1b754184ccc58fd1fa87a17364572283f0` |
| 55 | `b268e685ad9d902e2ed84a01cf03aacc8df122d712a12b4118b8765b5865412d` |
