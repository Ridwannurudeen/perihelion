//! Tests of the covered loan against Blend v2's real wasm (pinned in
//! `blend-wasm/`, hashes in `blend-wasm/SHA256SUMS`).
//!
//! Start with `audit` (a covered loan beside a direct loan), then `attacks`
//! (what each party tries) and `invariants` (random sequences of calls). Every
//! file says in its first lines what it covers.
#![cfg(test)]

mod attacks;
mod audit;
mod blend;
mod controller;
mod covered;
mod dealer;
mod feed;
mod fixture;
mod gate_b;
mod gate_cd;
mod gate_e;
mod governor_attacks;
mod invariants;
mod pool_default;
mod pool_status;
mod quotes;
mod standby;
mod valuation;
mod working;
mod yield_cash;
