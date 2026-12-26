# One screen for judges

Perihelion is for USDC loans against tokenized fund shares that the issuer can freeze or take back. **Before each loan opens, a dealer who wants the shares locks at least as much USDC as is lent, so the lender can still be paid when the shares are frozen or gone.** We call that dealer the buyer. The borrower can close it from that cash at any time. Once it is due or in liquidation, anyone can.

[Watch the film](https://youtu.be/N64U09xBCAU), three minutes, with a live test on testnet. Or try it yourself:

## One minute in the app

Open [the app](https://perihelion.gudman.xyz/app). No wallet is needed. Press four buttons. They send real testnet transactions with test money:

1. **Start with a free test account.**
2. **Borrow 800.00 test dollars.** Our program locks 1,000 as the buyer before you get the loan.
3. **Freeze the shares.** You give the issuer's order.
4. **Let the locked cash pay.** The lenders are paid in full while your shares are still frozen.

The last three each leave a "Proof" link to the transaction. Then see [the same freeze stop an ordinary loan](https://perihelion.gudman.xyz/try).

With more time: [cut or stop the share price of a test loan](https://perihelion.gudman.xyz/app?tab=drill), and close it anyway; [be the buyer yourself](https://perihelion.gudman.xyz/app?tab=back); [take the shares back as the issuer](https://perihelion.gudman.xyz/app?tab=issuer); or [close a stranger's loan](https://perihelion.gudman.xyz/app?tab=back) once it is due. Two things are recorded only: bidding in an auction, and exchanging a won receipt for shares.

The app is a demo around the same product contracts: our program plays whoever is missing, and either side of a loan may give the issuer's order on it. [What it does not show](reference.md#the-practice-markets).

## The evidence

1. **The two loans that matter.** On public testnet the issuer [froze](https://stellar.expert/explorer/testnet/tx/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) one loan's shares, and another of our test accounts [closed the loan](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c). It paid nothing but the network fee, because the buyer's cash was locked [before the loan opened](https://stellar.expert/explorer/testnet/tx/e1c6b4d7703af546c60276b1fa0bf0339d653bda0b04e8ededda070f3128f45f).

   The issuer [took back](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de) another loan's shares. That loan [closed too](https://stellar.expert/explorer/testnet/tx/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7): its buyer lost the locked cash, the closing account paid the interest, and a third open loan was untouched.

   These two loans lent 17 test USDC each. The other loans and all addresses are [here](testnet/covered-market.md), with [commands to check them](testnet/covered-market.md#check-them-yourself). It is our own deployment of Blend v2, a lending protocol on Stellar, with its code unchanged.
2. **The site.** [perihelion.gudman.xyz](https://perihelion.gudman.xyz) explains the flow and reads the live market. Open [the frozen loan](https://perihelion.gudman.xyz/app?loan=frozen) there and follow its eight steps.
3. **The contract that matters.** [`covered-escrow`](../contracts/covered-escrow/src/lib.rs): read [`open`](../contracts/covered-escrow/src/lib.rs#L454), then [`settle`](../contracts/covered-escrow/src/lib.rs#L678). The README has a [short tour](../README.md#a-short-tour-of-covered-escrow).
4. **The side-by-side test.** Two frozen loans, each with 1,000 USDC locked. In [`experiment_a_frozen_escrow_settlement_and_recovery`](../gates/src/audit.rs#L451), an unrelated account tries to close both. The covered loan closes, and the buyer's cash repays the whole debt. Our comparison loan, with the shares themselves inside Blend, stays open, because its one call also withdraws the frozen shares. [Repaying alone would clear it](../SECURITY.md#raw-shares-with-the-same-cash). But then the issuer must approve the pool, and a take-back can fall on another borrower. In a covered loan neither happens. To run it:

```bash
git clone https://github.com/Ridwannurudeen/perihelion && cd perihelion
cargo test -p gates experiment_a_frozen_escrow_settlement_and_recovery
```

It needs Linux or WSL and the [tools in the README](../README.md#how-to-run-the-checks). The first build takes longest. With Node 24, `make check-docs` checks these documents against the recorded evidence.

**Check our public records yourself.** In the same clone, with only Node 24 and the internet, go to `keeper/` and run `npm run check:public`. In about two minutes it compares the amounts, parties, steps and times in our testnet records with Stellar, for the loans with a paid buyer too, and prints one line per claim, with a link to the transaction. What is not finished says `OPEN`. What got no answer says `COULD NOT CHECK`.

**How it differs.** Others lock a buyer's cash for one loan too. [Stayput](https://github.com/Hilda26/stayput) is the closest: its buyer pays only for shares the borrower's account can still hand over, so a freeze makes its lender wait and a take-back can cost its lender money. Ours pays the lender from the locked cash in both cases, once the loan is due or in liquidation, and it is our buyer who waits or loses. [Our search and its limits](market.md#how-it-differs).

**Limits.** The public loans used our own deployment of Blend v2, test assets, a mock price and our own accounts. The side-by-side comparison in item 4 is a local test. No outside or human audit. The issuer must also approve our `cover` contract, each loan's escrow (the contract that holds that loan) and anyone who is to receive the shares. Lenders are not protected from a stranger who defaults on purpose in the shared pool: that can empty Blend's backstop, the pool's safety fund, and stop new covered loans, though open ones still close ([details](../SECURITY.md#operational-and-issuer-limits)). The [README](../README.md#limits) lists the other limits.

If you have longer: [who can do what](../SECURITY.md), [every rule with its tests](../SECURITY.md#invariants-and-the-tests-that-pin-them), [market and competitors](market.md), [what each measured experiment showed](ECONOMICS.md#measured-local-experiments), [recorded testnet runs](GATES.md) with [notes on their old line numbers](GATES-notes.md).
