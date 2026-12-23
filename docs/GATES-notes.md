# Notes on the recorded gate pages

[GATES.md](GATES.md) and the `gate-*.md` pages in [testnet/](testnet/) are kept as they were recorded and are never edited. Nine places in them describe an earlier version. The facts as of 23 December 2026 are:

- `docs/GATES.md:3` refers to `testnet.contracts.json` at blend-utils commit `b05242df`; that file lives in Blend's `blend-utils` repository, not in this repository. The pinned hashes are in `blend-wasm/SHA256SUMS`.
- `docs/GATES.md:15` lists `contracts/title-escrow` tests as 14; the current source has 21 (14 unit tests plus 7 property tests) in `contracts/title-escrow`.
- `docs/GATES.md:16` lists "U must not be the issuer" as an open requirement; current `contracts/title-desk` enforces it in `open_escrow` (`IssuerUnderwriter`, 9103) for the current SAC admin and the original credit-asset issuer, including after admin handover, with tests `admin_cannot_be_underwriter` and `actual_issuer_cannot_underwrite_after_admin_handover`. SDEX liabilities remain an open requirement. Current wording is in the [title mode section of the reference](reference.md#title-mode).
- `docs/GATES.md:24` says the `settle` tests run with real auth and only the caller's `settle` signature is mocked; current detail, also in [What is mocked](reference.md#what-is-mocked): most `settle`, `repay`, `request_redeem` and `pool_orphans` tests mock only the caller's own signature for that call, while setup and many other calls use `mock_all_auths()`.
- `docs/GATES.md:33` says the Windows MSVC linker is not installed on the build machine; the native Windows MSVC toolchain is not supported, and builds and tests run in WSL Ubuntu or Linux.
- `docs/testnet/gate-a.md:58` mentions `gate_a.log`; that file is ignored and absent from this repository.
- `docs/testnet/gate-a.md:70` calls `scripts/testnet/gate_a.env`, `gate_a.txs` and `gate_a.log` untracked run outputs; `gate_a.env` and `gate_a.txs` are tracked in this repository, while `gate_a.log` is ignored and absent.
- `docs/testnet/gate-a.md:78` names `scripts/testnet/gate_a.log` as holding the full CLI output; that ignored file is absent, while `gate_a.env` and `gate_a.txs` are tracked in `scripts/testnet/`.
- `docs/testnet/gate-ctl.md:112` names `scripts/testnet/gate_ctl.log` as holding the full local CLI output; that ignored file is absent, while `gate_ctl.env` and `gate_ctl.txs` are tracked in `scripts/testnet/`.
- `docs/testnet/gate-f.md:80` and `:88` list 13 `title-desk` tests and 14 `title-escrow` tests; the current source has 28 `title-desk` tests (15 unit plus 13 property) and 21 `title-escrow` tests (14 unit plus 7 property).
