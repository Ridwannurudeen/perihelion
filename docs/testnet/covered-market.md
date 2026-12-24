# The covered market on public testnet

This market has been live on public Stellar testnet since 23 December 2026. **No covered loan has run on it yet.** Everything here is a test: the shares, the USDC and the BLND are tokens we issue, the price is a mock we set, and every account is ours.

It is our own deployment of Blend v2, made from the pinned files in `blend-wasm/`. The pool, factory and backstop files are the ones Blend v2.1 runs on mainnet; the Comet file is version 1, and mainnet uses 1.1. It is not Blend's official testnet deployment. The pool lists two assets, USDC and NOTE, and its price feed has 14 decimals. The older pool in [gate-a.md](gate-a.md) is separate and cannot run a covered loan.

The addresses, hashes and transactions below are copied from the state and transaction files written by `scripts/testnet/gate_a.sh` with `MARKET=fresh`, run from revision `e858973`. The setup transactions landed between 13:55 and 14:47 UTC on 23 December 2026, in ledgers 6402089 to 6402717. All of them succeeded.

## Our contracts

| Contract | Address | Code hash (SHA-256) |
|---|---|---|
| Cover | [`CAZAUOG3MUKJX6I2QKYRN3DLPGGYH44HLBVFORLE3374QRUZQCOA7D5S`](https://stellar.expert/explorer/testnet/contract/CAZAUOG3MUKJX6I2QKYRN3DLPGGYH44HLBVFORLE3374QRUZQCOA7D5S) | `6ccae64a1bc691ff754cdaed85d195e4ba03d3766c1fab8e95b889e52f4f070a` |
| NOTE | [`CAU25Q5VOBEYAYQITOMAFPQYTX6JNJSN2G3IYZ2V43TDQ473YNIPPLQB`](https://stellar.expert/explorer/testnet/contract/CAU25Q5VOBEYAYQITOMAFPQYTX6JNJSN2G3IYZ2V43TDQ473YNIPPLQB) | `c073b625803815d661c07ef46998d4dc61bf4b05a6190e9038a07f4374690b1a` |
| Pool governor | [`CC43OPK4SJYAMDNDU7T55NPEEXO5JUTF3ROND2XC2PQQ6LPLC2MD54TD`](https://stellar.expert/explorer/testnet/contract/CC43OPK4SJYAMDNDU7T55NPEEXO5JUTF3ROND2XC2PQQ6LPLC2MD54TD) | `88d451a5cd82364e8f7da18cb96fcee01dd96c2c71894074cd8fe0df64c1d697` |
| Issuer controller, admin of the test shares | [`CBEJCDQVC7FQVZ63WU5ROE56KG2E7ZS7Y257K4UXCGQO3LBSCD2YW5SA`](https://stellar.expert/explorer/testnet/contract/CBEJCDQVC7FQVZ63WU5ROE56KG2E7ZS7Y257K4UXCGQO3LBSCD2YW5SA) | `6366db103cae721ee8dba3311449142913cffc18cff396f95cfe67ee12c2e522` |
| Covered escrow, one deployed per loan | none yet | `8d3640f299c4ef66f49e006d04283a21dd164a728e1513cd92318899f9977bd8` |

These are the code hashes in `deployments/release.json`, so the live contracts are built from the current contract source.

## Blend and the test assets

| What | Address |
|---|---|
| Blend v2 pool | [`CDVSLKISHJWSBZKEPQKSHKDLJK2XLSY5QADSTGU4KUH2Y53ZPKFYMOIM`](https://stellar.expert/explorer/testnet/contract/CDVSLKISHJWSBZKEPQKSHKDLJK2XLSY5QADSTGU4KUH2Y53ZPKFYMOIM) |
| Pool factory | [`CC5YG76JZSOG4J64OUWGDMSFZCZD6PTHYJGHTXWDV7QM2NU7HUJJUAU6`](https://stellar.expert/explorer/testnet/contract/CC5YG76JZSOG4J64OUWGDMSFZCZD6PTHYJGHTXWDV7QM2NU7HUJJUAU6) |
| Backstop | [`CC4AQL72G35X5ZRWGG2Z5RC3BXRQIIJAWY2BMOWXWJGGFZ6VV5LT2ADD`](https://stellar.expert/explorer/testnet/contract/CC4AQL72G35X5ZRWGG2Z5RC3BXRQIIJAWY2BMOWXWJGGFZ6VV5LT2ADD) |
| Comet BLND:USDC pool | [`CASF6XZPUJKEO5L3EMRSY5TXKDRG7X6QZUBIMW7MINOUAHG5SSXNVFTZ`](https://stellar.expert/explorer/testnet/contract/CASF6XZPUJKEO5L3EMRSY5TXKDRG7X6QZUBIMW7MINOUAHG5SSXNVFTZ) |
| Emitter | [`CCFUH6S7GC7XBZPXXQAILESFNM3V5TOLNOTTHQ6EGNCOJRBN6NQIL4DP`](https://stellar.expert/explorer/testnet/contract/CCFUH6S7GC7XBZPXXQAILESFNM3V5TOLNOTTHQ6EGNCOJRBN6NQIL4DP) |
| Price feed (mock, 14 decimals) | [`CBMMXIDYONFECGNQT2UQSXD6E77GZM34MUHGHZJCZCOX37GT66EVZVVW`](https://stellar.expert/explorer/testnet/contract/CBMMXIDYONFECGNQT2UQSXD6E77GZM34MUHGHZJCZCOX37GT66EVZVVW) |
| Test shares (GATED) | [`CB4LNCDG27R7LPY3KG5O6I4BCKBEJGVUY2U7IVRXDLF5NSE5JYY356EY`](https://stellar.expert/explorer/testnet/contract/CB4LNCDG27R7LPY3KG5O6I4BCKBEJGVUY2U7IVRXDLF5NSE5JYY356EY) |
| Test USDC | [`CAW4H4N7V3JC45B26DEBABRNAWIUCG3OXKZK4FTXIOJ7WHXON2PNAWC6`](https://stellar.expert/explorer/testnet/contract/CAW4H4N7V3JC45B26DEBABRNAWIUCG3OXKZK4FTXIOJ7WHXON2PNAWC6) |
| Test BLND | [`CCJ3W7CY7BMTX2O2PGPZ7QSCHVDXLOX2R3ARU5SOAAIHIEEQZBM2HZNN`](https://stellar.expert/explorer/testnet/contract/CCJ3W7CY7BMTX2O2PGPZ7QSCHVDXLOX2R3ARU5SOAAIHIEEQZBM2HZNN) |

The pool's code hash is `a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e`, the same as `blend-wasm/pool.wasm`.

## Setup transactions

In the order the script recorded them. NOTE was queued as a Blend reserve at `2026-12-23T14:03:23Z` and applied at `2026-12-23T14:03:43Z`.

| Step | Transaction |
|---|---|
| `usdc_sac_deploy` | [`60a58225a951737e6cc4bec3bbe0043a82814f4e4dcd4b5046f6b258e360bf74`](https://stellar.expert/explorer/testnet/tx/60a58225a951737e6cc4bec3bbe0043a82814f4e4dcd4b5046f6b258e360bf74) |
| `blnd_sac_deploy` | [`eff70490e8448ca2567f5f37f7ba25bea945c11834cb8f52da542cdec4a90daa`](https://stellar.expert/explorer/testnet/tx/eff70490e8448ca2567f5f37f7ba25bea945c11834cb8f52da542cdec4a90daa) |
| `whale_trust_usdc` | [`40170ced47cd870c737dea85388228ffa45ee7796702c764758b7bdb7919a64c`](https://stellar.expert/explorer/testnet/tx/40170ced47cd870c737dea85388228ffa45ee7796702c764758b7bdb7919a64c) |
| `whale_trust_blnd` | [`c487278819241762b7ec174547a4e9ba775beec00f2e95cb6607a2b7cb7d1331`](https://stellar.expert/explorer/testnet/tx/c487278819241762b7ec174547a4e9ba775beec00f2e95cb6607a2b7cb7d1331) |
| `whale_blnd_mint` | [`deb55117576c6e63b39d75364438c0b2194198c9378c50023d550f65ace7e0fa`](https://stellar.expert/explorer/testnet/tx/deb55117576c6e63b39d75364438c0b2194198c9378c50023d550f65ace7e0fa) |
| `whale_usdc_mint` | [`d83ec8c3585a58363e57d82d3203082c373c2b2dd016a8ef8a23f457c6ec3b68`](https://stellar.expert/explorer/testnet/tx/d83ec8c3585a58363e57d82d3203082c373c2b2dd016a8ef8a23f457c6ec3b68) |
| `comet_deploy` | [`3d6c2a91313a4b69fdc288641eddbe5c9b04a75089898103e4f575fe464cebeb`](https://stellar.expert/explorer/testnet/tx/3d6c2a91313a4b69fdc288641eddbe5c9b04a75089898103e4f575fe464cebeb) |
| `comet_init` | [`9aae6658100d5f026906b429eadeb543a44e51152038c4a2663f6e0e43f5473c`](https://stellar.expert/explorer/testnet/tx/9aae6658100d5f026906b429eadeb543a44e51152038c4a2663f6e0e43f5473c) |
| `emitter_deploy` | [`77628df3589e9648a5b84f6485fa5c2f6cfaf8d93fa65a71efffc33b0e40acb4`](https://stellar.expert/explorer/testnet/tx/77628df3589e9648a5b84f6485fa5c2f6cfaf8d93fa65a71efffc33b0e40acb4) |
| `blnd_set_admin` | [`59340cc9a018f077a511f510ab45914a178c0d590f9bc2aa8110c1350d81ab94`](https://stellar.expert/explorer/testnet/tx/59340cc9a018f077a511f510ab45914a178c0d590f9bc2aa8110c1350d81ab94) |
| `emitter_initialize` | [`3b9a40cfd3045c8c99cf883cfc9d6d5600f5862a0e34f12fe35397535c27643f`](https://stellar.expert/explorer/testnet/tx/3b9a40cfd3045c8c99cf883cfc9d6d5600f5862a0e34f12fe35397535c27643f) |
| `backstop_deploy` | [`5f51646a2e7ec05f57283ecfb2de23f89cc8c88bc848f4f4dcf19ef9d2efc199`](https://stellar.expert/explorer/testnet/tx/5f51646a2e7ec05f57283ecfb2de23f89cc8c88bc848f4f4dcf19ef9d2efc199) |
| `factory_deploy` | [`4c2e703fb1ad007d858a8e0217108d0c97b34af0381efe203c5a5865831a1816`](https://stellar.expert/explorer/testnet/tx/4c2e703fb1ad007d858a8e0217108d0c97b34af0381efe203c5a5865831a1816) |
| `gated_issuer_flags` | [`c10322ab3de759c88259191260c49c33a34e47c03905d288895b24642bdd3ab4`](https://stellar.expert/explorer/testnet/tx/c10322ab3de759c88259191260c49c33a34e47c03905d288895b24642bdd3ab4) |
| `gated_sac_deploy` | [`8ca6e15fcb11a6d1a268a31180bbe5aa8bc829091998ae6a91009c062aeb59ed`](https://stellar.expert/explorer/testnet/tx/8ca6e15fcb11a6d1a268a31180bbe5aa8bc829091998ae6a91009c062aeb59ed) |
| `holder_trust_tgate` | [`dbbf06db9dac23e5d63faf3dfa4d66711918b7217843e6dabf7a4fcb48136c19`](https://stellar.expert/explorer/testnet/tx/dbbf06db9dac23e5d63faf3dfa4d66711918b7217843e6dabf7a4fcb48136c19) |
| `holder_trust_usdc` | [`9defb8d6177cfd21752359888b6c8f4f942a3a1d6086f14d0c68750a0d6384dc`](https://stellar.expert/explorer/testnet/tx/9defb8d6177cfd21752359888b6c8f4f942a3a1d6086f14d0c68750a0d6384dc) |
| `holder_authorize` | [`3ea20bedb77f25603f3593c104f988b647150f50c18641595b5293256dba56d8`](https://stellar.expert/explorer/testnet/tx/3ea20bedb77f25603f3593c104f988b647150f50c18641595b5293256dba56d8) |
| `holder_mint_tgate` | [`9ee9f5fb864f61c7a5819a7e015fc68eb040401d121b7b073eed281b8cb90fe9`](https://stellar.expert/explorer/testnet/tx/9ee9f5fb864f61c7a5819a7e015fc68eb040401d121b7b073eed281b8cb90fe9) |
| `controller_upload` | [`cd61525fc5cf988cda95ac541fb9fea48db0187534131f0abdaebfbeda7a326a`](https://stellar.expert/explorer/testnet/tx/cd61525fc5cf988cda95ac541fb9fea48db0187534131f0abdaebfbeda7a326a) |
| `controller_deploy` | [`016baeb2d931e9272f1d55a2ae940387ee181f6045c73eaf497a15e9a147f8e4`](https://stellar.expert/explorer/testnet/tx/016baeb2d931e9272f1d55a2ae940387ee181f6045c73eaf497a15e9a147f8e4) |
| `gated_set_admin` | [`1dce5242af086583ab87edcb922faed3eeb88ce4c98f3cd048c95b5fa9345843`](https://stellar.expert/explorer/testnet/tx/1dce5242af086583ab87edcb922faed3eeb88ce4c98f3cd048c95b5fa9345843) |
| `oracle_deploy` | [`5e5829b721d3fc90a415e407f5e0ca309c8314566530b0d397e9f85f222c286b`](https://stellar.expert/explorer/testnet/tx/5e5829b721d3fc90a415e407f5e0ca309c8314566530b0d397e9f85f222c286b) |
| `oracle_set_data` | [`9ed6bc3ebc74c5241c4109c0ace9489a345fa397efa947ff0f30a7549e0dd5a5`](https://stellar.expert/explorer/testnet/tx/9ed6bc3ebc74c5241c4109c0ace9489a345fa397efa947ff0f30a7549e0dd5a5) |
| `oracle_set_price` | [`256fe263ce0b4d033a998eeb4e2023fa05d4a9fddcf46dd6b93a2f3e66216e44`](https://stellar.expert/explorer/testnet/tx/256fe263ce0b4d033a998eeb4e2023fa05d4a9fddcf46dd6b93a2f3e66216e44) |
| `pool_deploy` | [`ee4da3be846a00d6f11f4a3e584ce63e7e64585c5e1dc0ac2b4f50dcf557464e`](https://stellar.expert/explorer/testnet/tx/ee4da3be846a00d6f11f4a3e584ce63e7e64585c5e1dc0ac2b4f50dcf557464e) |
| `pool_queue_usdc` | [`9976617df9208d69927b458341c2e857700a4f12982d98d15c05a6439d5fc2bc`](https://stellar.expert/explorer/testnet/tx/9976617df9208d69927b458341c2e857700a4f12982d98d15c05a6439d5fc2bc) |
| `pool_set_usdc` | [`aaecfd41b66c5cbc7427c87c63e7f319327333357c62e5619a6ddef1c9caac99`](https://stellar.expert/explorer/testnet/tx/aaecfd41b66c5cbc7427c87c63e7f319327333357c62e5619a6ddef1c9caac99) |
| `pool_queue_note` | [`c8abd3ea7497ce4a9d8e5daa170b81b3cca36e17d00ec472321e96aae9e5dcf1`](https://stellar.expert/explorer/testnet/tx/c8abd3ea7497ce4a9d8e5daa170b81b3cca36e17d00ec472321e96aae9e5dcf1) |
| `pool_set_note` | [`d64997802e98b610f61dfdda51dd4abbdc39d5f7cfe4936bbeffd8005e20c558`](https://stellar.expert/explorer/testnet/tx/d64997802e98b610f61dfdda51dd4abbdc39d5f7cfe4936bbeffd8005e20c558) |
| `note_upload` | [`853ee648fcb228004e340dae3b5c8d10e071b713244f00c180d0782e874e37e2`](https://stellar.expert/explorer/testnet/tx/853ee648fcb228004e340dae3b5c8d10e071b713244f00c180d0782e874e37e2) |
| `note_deploy` | [`d6894029f32b0a01b1e9ef5cb61d0989db7b6f928f330309034b755c2b88d049`](https://stellar.expert/explorer/testnet/tx/d6894029f32b0a01b1e9ef5cb61d0989db7b6f928f330309034b755c2b88d049) |
| `local_comet_join` | [`da36e320795654b78ec0bb08190866a10ef09d5ca2f07694924d3fe7e0021a9f`](https://stellar.expert/explorer/testnet/tx/da36e320795654b78ec0bb08190866a10ef09d5ca2f07694924d3fe7e0021a9f) |
| `local_backstop_deposit` | [`c13cc983eff4a0e9398b858cb1cdf73b87a8c854f756ebf62e080ad700a4dedd`](https://stellar.expert/explorer/testnet/tx/c13cc983eff4a0e9398b858cb1cdf73b87a8c854f756ebf62e080ad700a4dedd) |
| `pool_set_status_0` | [`cc0ec8f0ca8af8b4be18a9a5549ecdeda351733088d83fb70888b917424813d3`](https://stellar.expert/explorer/testnet/tx/cc0ec8f0ca8af8b4be18a9a5549ecdeda351733088d83fb70888b917424813d3) |
| `governor_upload` | [`2c66d0e32526361b2218b57e8bfd32586ca247c338820de2cfd51b3d2dc5a1d1`](https://stellar.expert/explorer/testnet/tx/2c66d0e32526361b2218b57e8bfd32586ca247c338820de2cfd51b3d2dc5a1d1) |
| `governor_deploy` | [`ee92ac285a76735f76e939f0cf39a3828c9df5a9c672f9c072c458509485b9bc`](https://stellar.expert/explorer/testnet/tx/ee92ac285a76735f76e939f0cf39a3828c9df5a9c672f9c072c458509485b9bc) |
| `pool_propose_governor` | [`1e9bf0c3824572dd8990bf6bab740ef8851552b427513f451497eeaeac7dca17`](https://stellar.expert/explorer/testnet/tx/1e9bf0c3824572dd8990bf6bab740ef8851552b427513f451497eeaeac7dca17) |
| `governor_accept_admin` | [`83886a5e82ed50a8fcf85ce88b77b429cb3e36718ea7cd4812cbe5127c8c6cfd`](https://stellar.expert/explorer/testnet/tx/83886a5e82ed50a8fcf85ce88b77b429cb3e36718ea7cd4812cbe5127c8c6cfd) |
| `covered_escrow_upload` | [`a9a1487fa26ae7284a2e1aa5bd663c1cbe35918afecb405f7d1dfd0727fba9c2`](https://stellar.expert/explorer/testnet/tx/a9a1487fa26ae7284a2e1aa5bd663c1cbe35918afecb405f7d1dfd0727fba9c2) |
| `cover_upload` | [`a34af6e005292abd60c3f47055b480590ccc2a2077b0f697ba20517923ea8481`](https://stellar.expert/explorer/testnet/tx/a34af6e005292abd60c3f47055b480590ccc2a2077b0f697ba20517923ea8481) |
| `cover_deploy` | [`434692b057a2561363b19b33f870efaf96a6365b87522414aeba622d0d69c618`](https://stellar.expert/explorer/testnet/tx/434692b057a2561363b19b33f870efaf96a6365b87522414aeba622d0d69c618) |
| `controller_approve_cover` | [`5d0902a24ddd895ccabb128218e606711079bbeb3f2e07c6ca0c109ff77e092d`](https://stellar.expert/explorer/testnet/tx/5d0902a24ddd895ccabb128218e606711079bbeb3f2e07c6ca0c109ff77e092d) |
| `pool_supply_usdc` | [`2e6c452bc574f722b163a792c7be7fdefe00014427dbae27434a8dba4864425a`](https://stellar.expert/explorer/testnet/tx/2e6c452bc574f722b163a792c7be7fdefe00014427dbae27434a8dba4864425a) |
| `local_holder_usdc_mint` | [`2d6fa34890a22284b372fabce60bb56b3cfb07d3837435507200758f423ce21a`](https://stellar.expert/explorer/testnet/tx/2d6fa34890a22284b372fabce60bb56b3cfb07d3837435507200758f423ce21a) |
| `lifetimes_extend` | [`9155308f1512c50aad34e18dd681d4ada91090176829b361e790d2896fef0069`](https://stellar.expert/explorer/testnet/tx/9155308f1512c50aad34e18dd681d4ada91090176829b361e790d2896fef0069) |
| `lifetimes_extend` | [`d9eed952a2f067f781df6a750a28d9383b8bbfb15e63bcb24bc050f5b7deab7b`](https://stellar.expert/explorer/testnet/tx/d9eed952a2f067f781df6a750a28d9383b8bbfb15e63bcb24bc050f5b7deab7b) |
| `lifetimes_extend` | [`dc7764267310a6d03174ec51297051853b3fc60d7f0e5ad5efb63d60a0257b95`](https://stellar.expert/explorer/testnet/tx/dc7764267310a6d03174ec51297051853b3fc60d7f0e5ad5efb63d60a0257b95) |
| `lifetimes_extend` | [`1a48bc3c620bbc3d6832323d79f2771e1d35e5a022df454493ec97f36ce2b015`](https://stellar.expert/explorer/testnet/tx/1a48bc3c620bbc3d6832323d79f2771e1d35e5a022df454493ec97f36ce2b015) |
| `lifetimes_extend` | [`8cf165c6f46ba35d44050a542b230407b96527b601d4f1eab484a0d2a4f6bda3`](https://stellar.expert/explorer/testnet/tx/8cf165c6f46ba35d44050a542b230407b96527b601d4f1eab484a0d2a4f6bda3) |
| `lifetimes_extend` | [`811a26a749bdf3c47c890fad1cceb5a1edd248d7dc3ebbaacb9afa1c97aa8825`](https://stellar.expert/explorer/testnet/tx/811a26a749bdf3c47c890fad1cceb5a1edd248d7dc3ebbaacb9afa1c97aa8825) |
