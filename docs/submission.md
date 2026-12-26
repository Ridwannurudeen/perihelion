# Perihelion

Perihelion is for USDC loans against tokenized fund shares that the issuer can freeze or take back. **A buyer's USDC is locked before each loan opens, so the lender can still be paid when the shares are frozen or gone.**

The buyer is a dealer who would take the shares at a discount. Once a loan is due or in liquidation, anyone can close it from that cash. The lender is a Blend pool with unchanged code, and the shares never enter it.

## Proof

We ran it on public testnet, on our own deployment of Blend v2. The issuer [froze](https://stellar.expert/explorer/testnet/tx/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) one loan's shares, and a separate test account [closed the loan](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c) with nothing but cash locked before it began. The issuer [took back](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de) another loan's shares. That loan [closed too](https://stellar.expert/explorer/testnet/tx/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7): its buyer lost the locked cash, the closing account paid the interest, and a third open loan was untouched. Other loans were [repaid](https://stellar.expert/explorer/testnet/tx/35543ebeb7de8aae07927c1061267f68affab07113a8234a322c96575d63b195) and [liquidated](https://stellar.expert/explorer/testnet/tx/90969ab99fd51025ffd6a51d91dd43a3517c8c8eac2fceef108a7812bcf81e3d). In the liquidated one, 1.1254004 USDC of the debt went to Blend's backstop, and we repaid it.

In a local test of two frozen loans with equal cash locked, the same kind of call closed only the covered one. The other's call also withdraws raw shares; repaying alone works. But then the shares sit in Blend: the issuer must approve the pool, and a take-back can fall on another borrower. Our 374-test suite runs on mainnet's Blend pool, factory and backstop files.

## Who would lock cash for this?

A dealer approved to hold the shares. In our example it locks 860 USDC behind an 850 USDC loan. The borrower pays 6.00% a year on the 860 up front, 4.24 USDC for 30 days, plus Blend's interest. The buyer:

- **Repaid:** gets the cash back, keeps the fee.
- **Not repaid:** can collect 1,000 shares for about 850 USDC, unless outside bidders took some.
- **Frozen:** waits for the issuer to release shares.
- **Taken back:** loses the cash used, far more than the fee.

Desks not wanting shares should lend directly. The borrower avoids selling, but a price fall of about 0.6% can cost it the shares.

The fee needs a separate contract and an issuer using our controller. On public testnet, with our own accounts, a buyer locked 860 test USDC for up to a day and was paid 0.1413699 ([repaid](https://stellar.expert/explorer/testnet/tx/167a95421cda2647c0f01ef9c0d65f5cd306db77ab3b37bba129e89f9f887a0e)). When the shares were [taken back](https://stellar.expert/explorer/testnet/tx/07c595328926467e7330f4243d6c1d478facc9c9de8647254fafde5249c110dc), it was down 849.8809133 after the fee. The fee does not cover that risk.

## Who could borrow first

On 22 December 2026 we scanned every holder of two tokenized funds on Stellar mainnet. On 592 of the 594 approved accounts that hold WisdomTree's WTGX, the account's own key can approve a loan. On the 1,019 that hold Franklin Templeton's BENJI, none can ([result](https://github.com/Ridwannurudeen/perihelion/blob/main/scripts/market/holder-scan-2026-12-22.json), [script](https://github.com/Ridwannurudeen/perihelion/blob/main/scripts/market/holder_scan.py)). So WTGX is our first target. Its issuer must still approve each loan, and has not joined. It can often be sold quickly, so the need there is narrow; it is larger for shares that take days to redeem.

In October 2026 only $4.2 million of $3.56 billion in real-world assets on Stellar, about 0.1%, was lending collateral ([RedStone](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)). Stellar's foundation names [a tokenized fund share posted as collateral](https://stellar.org/blog/foundation-news/stellar-2026-year-in-review) as a next step.

## How it differs

Locking a buyer's cash first is an old idea. New here are three things together: Blend's code is unchanged, the issuer never approves the pool, and a take-back spares the other loans. The price is capital: at least one USDC stays locked for every USDC borrowed.

- [Outro](https://github.com/Axlnd3r/ExitFloor) also locks buyers' cash first, for a whole Blend pool, with fewer approvals than ours. The issuer must approve its pool, and we found nothing on a take-back in its repository.
- [RWA Guard](https://github.com/Khalid-000-ME/RWA-Guard) freezes a Blend pool within seconds of a freeze or take-back, which stops new loans. It leaves recovering the money to the issuer and the pool operator.
- [Stayput](https://github.com/Hilda26/stayput) locks a buyer's cash for each loan on its own contracts, and its lender bears a take-back.

Our search up to 24 December 2026, not exhaustive, found no other Blend market that does all three. [More competitors](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/market.md).

## Limits

- Test assets, a mock price, our accounts. No real issuer, buyer or lender yet.
- No outside or human audit; AI agents reviewed earlier code. Not production-ready.
- The issuer must approve our cover, each escrow, and anyone receiving shares.
- A freeze does not close the loan. Closing can need extra cash.
- A late auction fill can cost Blend's backstop the whole loan. A stranger's planned default can empty it, cost lenders and stop new loans; open covered loans still close. Our keeper does not prevent that.
- Queued backstop withdrawals can block closing an auctioned loan at ledgers 201-499.
- No guaranteed price, return or delivery. No access to USDC in existing Blend pools.

## Links

- [Site](https://perihelion.gudman.xyz) (shows our older pool)
- [Code](https://github.com/Ridwannurudeen/perihelion), [judges' page](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/judges.md), [live market](https://github.com/Ridwannurudeen/perihelion/blob/main/docs/testnet/covered-market.md), [security](https://github.com/Ridwannurudeen/perihelion/blob/main/SECURITY.md)
