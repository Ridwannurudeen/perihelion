//! Clients for the unmodified Blend v2 contracts, from blend-utils commit
//! b05242df (testnet.contracts.json hashes). Blend is MIT licensed; see
//! blend-wasm/LICENSE-BLEND.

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
