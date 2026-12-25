# One screen for judges

Perihelion is for USDC loans against tokenized fund shares that the issuer can freeze or take back. **A buyer's USDC is locked before each loan opens, so the lender can still be paid when the shares are frozen or gone.** Once a loan is due or in liquidation, anyone can close it from that cash.

Four links. None needs a wallet; the first three need no tools.

1. **The live market.** [The pool on public testnet](https://stellar.expert/explorer/testnet/contract/CDVSLKISHJWSBZKEPQKSHKDLJK2XLSY5QADSTGU4KUH2Y53ZPKFYMOIM). It lists USDC and our receipt token, never the shares. No covered loan has run on it yet. All its [addresses and setup transactions](testnet/covered-market.md) are recorded.
2. **The site.** [perihelion.gudman.xyz](https://perihelion.gudman.xyz) explains the flow. Its testnet data still comes from our older pool, so use link 1 for the live market.
3. **The contract that matters.** [`covered-escrow`](../contracts/covered-escrow/src/lib.rs): read [`open`](../contracts/covered-escrow/src/lib.rs#L454), then [`settle`](../contracts/covered-escrow/src/lib.rs#L678). The README has a [short tour](../README.md#a-short-tour-of-covered-escrow).
4. **The side-by-side test.** Two frozen loans, each with 1,000 USDC locked. In [`experiment_a_frozen_escrow_settlement_and_recovery`](../gates/src/audit.rs#L451), an unrelated account tries to close both. The covered loan closes, and the buyer's cash repays the whole debt. Our comparison loan, with the shares themselves inside Blend, stays open, because its one call also withdraws the frozen shares. [Repaying alone would clear it](../SECURITY.md#raw-shares-with-the-same-cash). But then the shares sit in Blend: the issuer must approve the pool, and a take-back can fall on another borrower. In a covered loan neither happens. To run it:

```bash
git clone https://github.com/Ridwannurudeen/perihelion && cd perihelion
cargo test -p gates experiment_a_frozen_escrow_settlement_and_recovery
```

It needs Linux or WSL and the [tools in the README](../README.md#how-to-run-the-checks). The first build takes longest.

**Check our public records yourself.** In the same clone, with only Node 24 and the internet, go to `keeper/` and run `npm run check:public`. In about two minutes it compares the amounts, parties, steps and times in our testnet records with Stellar, for the loans with a paid buyer too, and prints one line per claim, with a link to the transaction. What is not finished says `OPEN`. What got no answer says `COULD NOT CHECK`.

**Limits.** The frozen loan is proven in a local test, not yet in public. Test assets, a mock price, our own accounts, no outside or human audit. The issuer must also approve our `cover` contract, each loan's escrow and anyone who is to receive the shares. Lenders are not protected from a stranger who defaults on purpose in the shared pool: that can empty Blend's backstop and stop new covered loans, though open ones still close ([details](../SECURITY.md#operational-and-issuer-limits)). The [README](../README.md#limits) lists the other limits.

If you have longer: [who can do what](../SECURITY.md), [every rule with its tests](../SECURITY.md#invariants-and-the-tests-that-pin-them), [market and competitors](market.md), [what each measured experiment showed](ECONOMICS.md#measured-local-experiments), [recorded testnet runs](GATES.md) with [notes on their old line numbers](GATES-notes.md).
