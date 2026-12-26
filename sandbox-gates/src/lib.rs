//! Tests of the judge sandbox's desk, seat and price contracts and of the open
//! practice market's desk, run against Blend v2's real wasm (pinned in
//! `blend-wasm/`) and the committed builds in `testdata/`, which the deploy
//! scripts upload.
#![cfg(test)]

#[path = "../../gates/src/blend.rs"]
mod blend;
mod open;
mod sandbox;
