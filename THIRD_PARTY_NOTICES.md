# Third-party notices

This repository includes the third-party components listed below. The project's own code is licensed under the Apache License 2.0; see [LICENSE](LICENSE). The components below keep their own licenses.

## Wasm artifacts in `blend-wasm/`

The six contract artifacts in `blend-wasm/` are stored unmodified and loaded by the test suite. Their SHA-256 hashes are pinned in [`blend-wasm/SHA256SUMS`](blend-wasm/SHA256SUMS). They do not all carry the same license.

### Five Blend-published artifacts: MIT

Five files match files in Blend's public [`blend-capital/blend-utils`](https://github.com/blend-capital/blend-utils/tree/b05242df30b6b6caf9d317646f754541824a5a8b) repository at commit `b05242df30b6b6caf9d317646f754541824a5a8b`:

- `blend-wasm/backstop.wasm` matches `wasm_v2/backstop.wasm`
- `blend-wasm/pool.wasm` matches `wasm_v2/pool.wasm`
- `blend-wasm/pool_factory.wasm` matches `wasm_v2/pool_factory.wasm`
- `blend-wasm/emitter.wasm` matches `wasm_v1/emitter.wasm`
- `blend-wasm/oracle_mock.wasm` matches `src/external/oracle.wasm`

`blend-utils` and [`blend-capital/blend-contracts-v2`](https://github.com/blend-capital/blend-contracts-v2) each publish an MIT root license: [`blend-utils/LICENSE`](https://github.com/blend-capital/blend-utils/blob/b05242df30b6b6caf9d317646f754541824a5a8b/LICENSE) (Copyright (c) 2023 Blend) and [`blend-contracts-v2/LICENSE`](https://github.com/blend-capital/blend-contracts-v2/blob/main/LICENSE) (Copyright (c) 2026 Blend). The MIT text stored here is [`blend-wasm/LICENSE-BLEND`](blend-wasm/LICENSE-BLEND), which matches `blend-contracts-v2/LICENSE` byte for byte.

### `comet.wasm`: CometDEX v1.0.0 under AGPL-3.0

`blend-wasm/comet.wasm` (SHA-256 `8abc28913035c07411ed5d134e6bfeab4723d97ddd4d1a22a0605d35c94d1a36`) is byte for byte identical to the `contracts_v1.0.0.wasm` release asset under the `v1.0.0_contracts_v1.0.0.wasm` tag of [`CometDEX/comet-contracts-v1`](https://github.com/CometDEX/comet-contracts-v1/tree/ef4cbfad0a35202ad267c14d163d2f362995a8d3), at commit `ef4cbfad0a35202ad267c14d163d2f362995a8d3` (release published 2 May 2024). The same binary is `wasm_v1/comet.wasm` in `blend-utils` at the commit above.

CometDEX's source repository carries the [GNU Affero General Public License, version 3](https://github.com/CometDEX/comet-contracts-v1/blob/ef4cbfad0a35202ad267c14d163d2f362995a8d3/LICENSE) (`LICENSE` at that tag; GitHub reports the repository as AGPL-3.0). A copy of that file is stored here as [`licenses/AGPL-3.0-comet.txt`](licenses/AGPL-3.0-comet.txt). The repository's `Cargo.toml` at that tag pins `soroban-sdk` 20.5.0, and the wasm metadata records `rssdkver 20.5.0` and `rsver 1.77.2`.

What the AGPL-3.0 license text says about passing on a compiled copy: section 6 permits conveying a covered work in object code form under the terms of sections 4 and 5 only if the conveyor also conveys the machine-readable Corresponding Source under the AGPL, by one of the methods listed there (for example, accompanying the object code with the source on a durable medium, a written offer valid for at least three years, or equivalent access to copy the source from a network server). Section 1 defines Corresponding Source for an object-code work as the source code needed to generate, install and, for an executable work, run and modify it, including scripts to control those activities. Section 4 requires conveying verbatim copies to keep copyright and license notices and give recipients a copy of the license. Section 5 adds conditions for modified source versions, and section 13 requires offering Corresponding Source to remote network users of modified versions. The full license file linked above is the authoritative text.

### What could not be confirmed

- `comet.wasm` was not rebuilt from the tagged CometDEX source in this review. The match shown is byte for byte to the release asset published under that tag, plus the matching embedded SDK metadata; reproducible build from commit `ef4cbfad` was not confirmed.
- Blend's `blend-contracts-v2` repository has an MIT root `LICENSE` and ships its own compiled `comet.wasm` at the repository root without Comet source in its tree. That file's SHA-256 is `5d721fa580714291f6846fc01738e86d70acb47e449ea75312e272a0f7436dd8` (different from the copy here). Which source revision or build produced it, and what license terms apply to it, could not be confirmed from the public pages. `blend-utils` also has an MIT root `LICENSE` and ships the same `comet.wasm` bytes as this repository.
- What legal effect the MIT root licenses in Blend's repositories have for the Comet binary, or whether any separate permission exists from CometDEX, is not stated on those public pages and was not confirmed.

Perihelion's own contract sources under `contracts/` do not contain Comet source: they have no Comet references, depend only on `soroban-sdk` (and `proptest` in dev-dependencies), and an exact long-line comparison with the tagged CometDEX Rust sources matched only standard SEP-41 token function signatures in `contracts/note/src/lib.rs`. The pinned `comet.wasm` is used as a deployed fixture by tests and the local demo, not linked into any contract build.

Compiled wasm fixtures under `gates/testdata/`, `sandbox-gates/testdata/`, `contracts/dealer-exit/testdata/`, `contracts/title-desk/testdata/` and `scripts/standby/contracts/` are builds of this repository's own contracts, not third-party artifacts. The source of `scripts/standby/contracts/local_source.wasm`, a test price source, is in `scripts/standby/testdata/local_source/`.

## Fonts

The web app labels its text with two fonts from the npm `@fontsource` packages listed in `web/package-lock.json`:

- **DM Sans** (`@fontsource-variable/dm-sans` 5.3.1), Copyright 2014 The DM Sans Project Authors, licensed under the SIL Open Font License, Version 1.1.
- **IBM Plex Mono** (`@fontsource/ibm-plex-mono` 5.3.2), Copyright 2017 IBM Corp., licensed under the SIL Open Font License, Version 1.1.

The copyright notices and the full SIL Open Font License text are in [`web/public/assets/font-licenses.txt`](web/public/assets/font-licenses.txt).

## Declared software dependencies

The web and keeper JavaScript dependencies are declared with exact versions in `web/package-lock.json` and `keeper/package-lock.json`; the Rust workspace dependencies are declared in `Cargo.lock`. They are fetched from their public registries at build time and are not vendored in this repository. Their own license files are part of those packages.
