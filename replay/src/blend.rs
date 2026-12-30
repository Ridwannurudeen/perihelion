//! Clients for the unmodified Blend v2 contracts, from the pinned wasm in
//! `blend-wasm/` (hashes in `blend-wasm/SHA256SUMS`).

pub mod pool {
    soroban_sdk::contractimport!(file = "../blend-wasm/pool.wasm");
}
pub mod pool_factory {
    soroban_sdk::contractimport!(file = "../blend-wasm/pool_factory.wasm");
}
pub mod backstop {
    soroban_sdk::contractimport!(file = "../blend-wasm/backstop.wasm");
}
pub mod comet {
    soroban_sdk::contractimport!(file = "../blend-wasm/comet.wasm");
}
pub mod emitter {
    soroban_sdk::contractimport!(file = "../blend-wasm/emitter.wasm");
}
pub mod oracle {
    soroban_sdk::contractimport!(file = "../blend-wasm/oracle_mock.wasm");
}
