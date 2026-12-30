//! Mainnet USDY contract addresses and the admin contract's wasm interface,
//! taken from mainnet state at the ledger recorded in `fork/usdy_snapshot.json`.

/// The Ondo USDY Stellar Asset Contract on Stellar mainnet, derived from the
/// classic asset `USDY:GAJMPX5NBOG6TQFPQGRABJEEB2YE7RFRLUKJDZAZGAD5GFX4J7TADAZ6`.
pub const USDY_SAC: &str = "CB3YA656OYIHU57657I5KGSBRHE5I3OZU4VFC22PYAOANFZHEWNYGAGP";

/// The mainnet contract that is USDY's SAC admin since it took the role: an
/// OpenZeppelin-style SAC manager holding the Owner, roles and the SacToken
/// address in its storage.
pub const USDY_ADMIN: &str = "CCD3RTQ4YBRLNPIVPT7LQUGT7VXZFIYYOG7ISGOCFMHUT6C6QT6MMBCH";

/// The SAC manager's wasm, fetched from mainnet at its code hash
/// `1e5c228ae575c63b17e6988094079d3d595a9abfa76668039c99a989a0e2384a`.
pub mod admin_contract {
    soroban_sdk::contractimport!(file = "fork/usdy_admin_contract.wasm");
}
