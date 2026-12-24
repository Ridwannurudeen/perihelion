//! Tests of the judge sandbox's desk, seat and price contracts, run against
//! Blend v2's real wasm (pinned in `blend-wasm/`) and the committed sandbox
//! builds in `testdata/`, which `scripts/sandbox/deploy.sh` uploads.
#![cfg(test)]

#[path = "../../gates/src/blend.rs"]
mod blend;
mod sandbox;
