# Third-party notices

This repository includes the third-party components listed below. The project's own code does not yet have a project-wide license file; see the License section of [README.md](README.md).

## Blend v2 wasm

The following unmodified Blend v2 contract artifacts are stored in `blend-wasm/` and loaded by the test suite:

- `blend-wasm/backstop.wasm`
- `blend-wasm/comet.wasm`
- `blend-wasm/emitter.wasm`
- `blend-wasm/oracle_mock.wasm`
- `blend-wasm/pool.wasm`
- `blend-wasm/pool_factory.wasm`

They are MIT licensed, Copyright (c) 2026 Blend. The full license text is in [`blend-wasm/LICENSE-BLEND`](blend-wasm/LICENSE-BLEND), and the pinned SHA-256 hashes are in [`blend-wasm/SHA256SUMS`](blend-wasm/SHA256SUMS). The files come from Blend's public `blend-contracts-v2` project.

Compiled wasm fixtures under `gates/testdata/` and `contracts/dealer-exit/testdata/`, `contracts/title-desk/testdata/` are builds of this repository's own contracts, not third-party artifacts.

## Fonts

The web app labels its text with two fonts from the npm `@fontsource` packages listed in `web/package-lock.json`:

- **DM Sans** (`@fontsource-variable/dm-sans` 5.3.1), Copyright 2014 The DM Sans Project Authors, licensed under the SIL Open Font License, Version 1.1.
- **IBM Plex Mono** (`@fontsource/ibm-plex-mono` 5.3.2), Copyright 2017 IBM Corp., licensed under the SIL Open Font License, Version 1.1.

The copyright notices and the full SIL Open Font License text are in [`web/public/assets/font-licenses.txt`](web/public/assets/font-licenses.txt).

## Declared software dependencies

The web and keeper JavaScript dependencies are declared with exact versions in `web/package-lock.json` and `keeper/package-lock.json`; the Rust workspace dependencies are declared in `Cargo.lock`. They are fetched from their public registries at build time and are not vendored in this repository. Their own license files are part of those packages.
