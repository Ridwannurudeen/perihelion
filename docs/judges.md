# One screen for judges

Perihelion locks a buyer's USDC before a loan opens on Blend. If the issuer freezes the fund shares behind the loan or takes them back, the loan can still close from that cash.

Four links, about ten minutes. None needs a wallet.

1. **The live market.** [The pool on public testnet](https://stellar.expert/explorer/testnet/contract/CDVSLKISHJWSBZKEPQKSHKDLJK2XLSY5QADSTGU4KUH2Y53ZPKFYMOIM). It lists USDC and our receipt token, never the shares. No covered loan has run on it yet. All its [addresses and setup transactions](testnet/covered-market.md) are recorded.
2. **The site.** [perihelion.gudman.xyz](https://perihelion.gudman.xyz) shows the flow and reads testnet.
3. **The contract that matters.** [`covered-escrow`](../contracts/covered-escrow/src/lib.rs): read `open`, then `settle`. The README has a [short tour](../README.md#a-short-tour-of-covered-escrow).
4. **The test that proves the point.** `settle_succeeds_with_escrow_deauthorized` in [`gates/src/attacks.rs`](../gates/src/attacks.rs): the issuer freezes the shares and the loan still closes. To run it:

```bash
cargo test -p gates settle_succeeds_with_escrow_deauthorized
```

This needs Linux or WSL and the [tools in the README](../README.md#how-to-run-the-checks). The first build takes longest.

**What this does not prove.** The proof of the frozen loan is a local test against Blend's own contract files, not a public transaction. The assets are test assets, the price is a mock, every account is ours, and there has been no outside audit.

If you have longer: [who can do what](../SECURITY.md), [market and competitors](market.md), [what each measured experiment showed](ECONOMICS.md#measured-local-experiments), [recorded testnet runs](GATES.md) with [notes on their old line numbers](GATES-notes.md).
