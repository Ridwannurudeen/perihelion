# A real asset with no issuer approval: Ondo USDY

**Status, 29 December 2026.** Read-only checks against Stellar mainnet and a local test on a snapshot of mainnet state. No mainnet transaction was signed or sent. No issuer has approved, joined or endorsed Perihelion, and nobody has asked Ondo anything. This is a compatibility result, not a partnership.

The short version: USDY on Stellar is a classic Stellar asset whose issuer does not require approval (`auth_required` is off). Perihelion's unchanged contracts open and repay a covered loan against the real USDY contract on a copy of mainnet state without any issuer action, because the Stellar Asset Contract treats a new contract as authorized when approval is not required; freezing the shares and taking them back are issuer actions, simulated on the fork through the real USDY admin contract (section 3). The fee quote contract, `reserve-quote`, is blocked: it insists on the market's issuer controller approving the cover, and that controller is not USDY's administrator. The exact failure and the smallest fix are in section 4.

## 1. What the chain says

Read from Stellar mainnet Horizon and Soroban RPC on 29 December 2026 (values move; the ledger of the snapshot is given below).

| Item | Value | Source |
|---|---|---|
| Classic asset | `USDY:GAJMPX5N...TADAZ6`, home domain `ondo.finance` | Horizon `/assets` and `/accounts/GAJMPX...` |
| Issuer account flags | `auth_required: false`, `auth_revocable: true`, `auth_immutable: false`, `auth_clawback_enabled: true` | Horizon `/accounts/GAJMPX5N...TADAZ6` |
| Issuer account keys | one signer (its own master key, weight 1); thresholds low/med/high all 0 | same |
| Size (one snapshot) | 466,944,943.2631981 USDY outstanding; 3,486 authorized accounts, 0 unauthorized; 55 contracts hold 3,193,386.2666482 | Horizon `/assets?asset_code=USDY&asset_issuer=GAJMPX...` |
| Asset contract (SAC) | `CB3YA656...GAGP` | derived as the built-in Stellar Asset Contract for the classic asset with the mainnet network passphrase; instance storage matches |
| SAC instance storage | `METADATA`: decimal 7, name `USDY:GAJMPX...`, symbol `USDY`; `AssetInfo`: AlphaNum4 `USDY`, issuer `12c7dfad...`; `Admin`: `CCD3RTQ4...MBCH` | RPC `getLedgerEntries` on the SAC instance entry |
| SAC admin | contract `CCD3RTQ4...MBCH`, a role-based SAC manager (wasm hash `1e5c228a...2384a`, 21,692 bytes) | SAC instance storage; RPC code entry |
| Admin contract's public views | `underlying_sac` = the USDY SAC; `owner` and `authorizer` = `GDJGIQ2C...ACSE3` (single-signer classic account, thresholds 0); `pending_owner` = none | simulated `stellar contract invoke --send=no` against mainnet RPC |
| Admin roles on mainnet | `ADMIN_MANAGER_ROLE`: 1 member, the owner account; `MINTER_ROLE`: 1 member, contract `CAJ4WISN...YJIIX`. No members in `BLACKLISTER_ROLE`, `CLAWBACK_ROLE` or `UPGRADER_ROLE` at read time. | admin contract `get_existing_roles`, `get_role_member_count`, `get_role_member` |
| When the admin contract took the role | the admin contract's instance entry was last changed at ledger 65429999 (2026-11-11T22:27:17Z), its wasm code entry at ledger 65065541 (2026-10-21T20:11:28Z), and the USDY SAC's instance entry (which holds the `Admin` address) at ledger 65430147 (2026-11-11T22:39:37Z), the same ledger as the issuer account's last transaction (`seq_ledger`). That is consistent with the note that another contract has controlled USDY's token contract since 11 November. We did not fetch the `set_admin` transaction itself. | `replay/fork/usdy_snapshot.json` (`lastModifiedLedgerSeq` of each entry and the account's `seq_ledger`); Horizon `/ledgers/65429999`, `/ledgers/65065541`, `/ledgers/65430147` |

There are many look-alike `USDY` assets on Stellar with different issuers and domains. The one above is the real one: its issuer's home domain and `https://ondo.finance/.well-known/stellar.toml` both name `USDY` from Ondo Finance with that issuer.

What the administrator can do with these flags: `set_authorized(address, false)` freezes an address (the revocable flag is on), `clawback(from, amount)` takes shares back from a holder (the clawback flag is on), and `mint` creates more. The admin contract's owner can grant itself the missing `BLACKLISTER_ROLE` / `CLAWBACK_ROLE` when it wants to use those functions; the fork test below does exactly that through the real admin contract's own `grant_role`.

## 2. Eligibility terms

Read from Ondo's public pages on 29 December 2026 (`https://ondo.finance/usdy` and its FAQ; `https://ondo.finance/.well-known/stellar.toml`):

- **Who may hold it.** USDY is "accessible to non-US individuals and institutional investors". It is offered under a Regulation S exemption from the US Securities Act and "may not be offered or sold in the US or to US persons" unless registered or exempt. In the United Kingdom, Switzerland and Singapore it is offered only to qualified investors or professional clients (or the local equivalent). Ondo's FAQ says only non-US persons or entities can mint and redeem, and that redemption to USD is by bank wire to a non-US bank account.
- **Issuer.** Ondo Global Markets (BVI) Limited (British Virgin Islands); Ondo Finance Inc. provides tokenization services. USDY is a debt instrument, not a registered fund, and gives economic exposure to short-term US Treasuries and bank deposits.
- **Transferability.** Ondo's page calls USDY a "freely transferable" and "permissionless bearer asset", and lists borrowing, lending and use as collateral as intended uses. On chain, `auth_required` is off, while freeze and clawback remain available to the admin.
- **What this repository does with the terms.** Nothing in Perihelion checks eligibility. A buyer, borrower or redeemer in these contracts is just an address; the issuer's freeze and clawback rights remain. Any use with USDY has to respect Ondo's restrictions (in particular no US persons), and a US-person lender or buyer is not covered by these terms. This document is not legal advice and we have not reviewed USDY's full offering documents.

## 3. What the fork test runs

`replay/tests/fork_usdy.rs` loads a snapshot of mainnet state with `Env::from_ledger_snapshot_file` (the fork-testing method described in Stellar's docs) and runs Perihelion's unchanged contracts against the real USDY contracts:

- `replay/fork/usdy_snapshot.json` holds four mainnet ledger entries captured by `replay/fork/build_snapshot.py` (read-only RPC `getLedgerEntries`): the USDY SAC instance, the admin contract's instance, the admin contract's wasm code, and the USDY issuer account entry (the SAC reads the issuer account's flags on every authorization check). The checked-in snapshot is ledger 66250289, timestamp 1798542942. Run the script again to refresh it; nothing in the test needs the network.
- `replay/fork/usdy_admin_contract.wasm` is the admin contract's wasm from that code entry.

The tests in `replay/tests/fork_usdy.rs`:

1. The state check: the SAC reports symbol `USDY`, 7 decimals, the admin contract reports its underlying SAC and owner; a brand-new contract address is already `authorized` because `auth_required` is off.
2. The full-loan check: with a standard market (USDC cash, NOTE, Blend v2 pinned wasm, `pool-governor`, `cover`, `covered-escrow`) whose GATED is the real USDY SAC:
   - **Open and repay.** The loan opens with no call to the admin contract at all: `cover.open_loan` passes its authorization check because the SAC says the cover is authorized, and the escrow receives USDY from the borrower. After 10 days the borrower repays; the escrow burns NOTE and returns the USDY.
   - **Freeze.** The test gives a test operator roles through the real admin contract's `grant_role` (caller = the real owner, mocked signature), then calls the real admin contract `set_authorized(escrow, false, operator)`. The loan still settles at maturity from the buyer's reserve; the buyer's `claim` delivers the leftover cash but the USDY transfer is refused while frozen; after `set_authorized(escrow, true, operator)` the next `claim` delivers the USDY.
   - **Take back.** On a third loan the real admin contract `clawback(escrow, amount, operator)` returns all the escrowed USDY to the issuer. At maturity a stranger settles: Blend's USDC debt is repaid from the buyer's reserve, the buyer gets the leftover cash and no USDY, and the pool holds its full USDC back.
3. The reserve-quote draw check: see section 4.

Caveat: as in any Soroban unit test, account signatures are mocked (`mock_all_auths` / explicit `mock_auths`). Contract code, the SAC's authorization-flag checks, the admin contract's own role checks and the ledger state are real mainnet code and state. This proves contract behaviour on a fork; it is not a signed mainnet transaction.

## 4. The `reserve-quote` blocker, the exact failure, and the smallest fix (not applied)

The four core contracts need no issuer action to open and repay a loan for USDY. The paid quote contract does. Its `draw` does this at `contracts/reserve-quote/src/lib.rs:435`:

```rust
IssuerClient::new(&e, &quote.controller).authorize_escrow(&quote.cover, &actual);
```

`quote.controller` is meant to be Perihelion's `issuer-controller` that the issuer has made the SAC admin. USDY's SAC admin is the real admin contract `CCD3RTQ4...`, not ours, so that path cannot start:

- `replay/tests/fork_usdy.rs` deploys our `IssuerController` for USDY and calls `approve_cover(cover)` with the controller owner's authorization. The admin call inside it fails at the SAC with **`Error(Context, InvalidAction)`**: the controller's `approve_cover` at `contracts/issuer-controller/src/lib.rs:112` calls `set_authorized(&cover, true)`, and the SAC requires USDY's real admin to authorize that.
- With the cover therefore unapproved, `reserve-quote`'s `draw` reaches line 435 and fails with **`Error(Contract, #1)`**, which is `ControllerError::CoverNotApproved` (1) raised by `issuer-controller` at `contracts/issuer-controller/src/lib.rs:135-136`. The whole draw rolls back: the quote is still `Active`, its USDC reserve is still in the quote contract, the borrower still holds the USDY, and no escrow exists. The test asserts all of that.

No other blocker was found: the same tests open and close covered loans directly through `cover` and `covered-escrow` with no issuer action, and the staged escrow address is already `authorized` on the real USDY SAC before it is deployed (`assert!(usdy_admin.authorized(&escrow_id))`).

**Smallest change that would fix it, not made here (contracts are frozen for this lane):** in `contracts/issuer-controller/src/lib.rs`, `approve_cover` (lines 104-113), call `set_authorized` only when the address is not already authorized:

```rust
let gated = token::StellarAssetClient::new(&e, &config.gated);
if !gated.authorized(&cover) {
    gated.set_authorized(&cover, &true);
}
```

That is three lines in one contract. With it, `approve_cover` succeeds for an asset whose approval flag is off (the cover is already authorized), and the existing early return in `authorize_escrow` (lines 143-145: `if gated.authorized(&escrow) { return; }`) means line 435 of `reserve-quote` never calls the SAC admin. An equally small alternative at the named site is to check `token::StellarAssetClient::new(&e, &quote.gated).authorized(&actual)` at `contracts/reserve-quote/src/lib.rs:435` and skip the controller call when it is true. We recommend the `issuer-controller` guard because it fixes the root cause for every no-approval asset and matches the early return `authorize_escrow` already has. Neither change was applied, and the draw was therefore not run past the blocker; the direct-loan tests show the remaining steps (escrow `open`, premium transfer) work with USDY.

## 5. What is unverified or limited

- The full USDY legal documents were not reviewed. The eligibility statements above are Ondo's public website and FAQ statements, quoted as read on 29 December 2026.
- The snapshot is the minimal set of four entries needed for the fork, not all USDY holders or all admin storage. RBAC roles are granted inside the test through the real admin contract because the checked-in snapshot has no persistent role entries; the real mainnet role state is reported in section 1 from live read-only calls.
- Signatures are mocked in the test environment (standard for Soroban unit tests). No key was used and no mainnet transaction was sent.
- The admin contract's wasm is identified by its mainnet code hash and exercised through its own functions (`owner`, `grant_role`, `mint`, `set_authorized`, `clawback`); its source was not audited.
- The proposed fixes in section 4 were not compiled or tested, since this lane must not edit the contracts.
