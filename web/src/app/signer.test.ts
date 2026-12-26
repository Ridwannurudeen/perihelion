import { describe, expect, it } from "vitest";
import { Account, Keypair, Memo, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { LOCAL_PASSPHRASE, TESTNET_PASSPHRASE } from "../sandbox/market";
import { memoryStorage } from "../sandbox/test-support";
import {
  AccountStore,
  appStorage,
  connectWallet,
  testAccountSigner,
  walletSigner,
  type WalletPort,
} from "./signer";

const ME = Keypair.random();
const OTHER = Keypair.random().publicKey();

function tx() {
  return new TransactionBuilder(new Account(ME.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: TESTNET_PASSPHRASE,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
    .addMemo(Memo.none())
    .setTimeout(30)
    .build();
}

function wallet(overrides: Partial<WalletPort> = {}): WalletPort {
  return {
    installed: async () => true,
    request: async () => ME.publicKey(),
    status: async () => ({
      address: ME.publicKey(),
      networkPassphrase: TESTNET_PASSPHRASE,
      network: "TESTNET",
      error: null,
    }),
    sign: async (_address, passphrase, text) => {
      const signed = TransactionBuilder.fromXDR(text, passphrase);
      signed.sign(ME);
      return signed.toXDR();
    },
    ...overrides,
  };
}

const status = (address: string | null, networkPassphrase: string | null) => async () => ({
  address,
  networkPassphrase,
  network: networkPassphrase === null ? null : "PUBLIC",
  error: null,
});

describe("the wallet", () => {
  it("signs for the connected account", async () => {
    const signed = await walletSigner(ME.publicKey(), TESTNET_PASSPHRASE, wallet()).sign(tx());
    expect(TransactionBuilder.fromXDR(signed, TESTNET_PASSPHRASE).signatures).toHaveLength(1);
  });

  it.each([
    ["wallet-missing", wallet({ installed: async () => false })],
    ["wallet-locked", wallet({ status: status(null, null) })],
    ["wallet-account", wallet({ status: status(OTHER, TESTNET_PASSPHRASE) })],
    ["wallet-locked", wallet({ status: status(ME.publicKey(), null) })],
    ["wrong-network", wallet({ status: status(ME.publicKey(), LOCAL_PASSPHRASE) })],
    ["wallet-refused", wallet({ sign: async () => Promise.reject(new Error("User declined")) })],
    ["wallet-failed", wallet({ sign: async () => Promise.reject(new Error("Internal error")) })],
  ] as const)("says %s when it does not sign", async (kind, port) => {
    const signer = walletSigner(ME.publicKey(), TESTNET_PASSPHRASE, port);
    await expect(signer.sign(tx())).rejects.toMatchObject({ kind });
  });

  it.each([
    ["wallet-missing", wallet({ installed: async () => false })],
    ["wallet-refused", wallet({ request: async () => Promise.reject(new Error("User declined")) })],
    ["wallet-locked", wallet({ request: async () => Promise.reject(new Error("Wallet is locked")) })],
    ["wrong-network", wallet({ status: status(ME.publicKey(), LOCAL_PASSPHRASE) })],
  ] as const)("says %s when it does not connect", async (kind, port) => {
    await expect(connectWallet(port, TESTNET_PASSPHRASE)).rejects.toMatchObject({ kind });
  });

  it("gives the account when all is well", async () => {
    expect(await connectWallet(wallet(), TESTNET_PASSPHRASE)).toBe(ME.publicKey());
  });
});

describe("the saved account", () => {
  it("leaves the older practice pages' keys alone", () => {
    const base = memoryStorage();
    const old = {
      "perihelion.sandbox.v1.testnet.visitor": "old visitor",
      "perihelion.sandbox.v1.testnet.second": "old second",
    };
    for (const [key, value] of Object.entries(old)) base.setItem(key, value);
    const storage = appStorage(base);
    const store = new AccountStore(storage, "testnet");
    const secret = store.ensureTestSecret();
    store.setActive({ kind: "test-account", address: Keypair.fromSecret(secret).publicKey() });
    storage.setItem("perihelion.sandbox.v1.testnet.visitor", "from a shared helper");
    storage.removeItem("perihelion.sandbox.v1.testnet.second");
    store.forget();
    expect(base.dump()).toMatchObject(old);
    expect(store.active()).toBeNull();
    expect(store.testSecret()).toBeNull();
  });

  it("keeps the same test key across reloads, also while a wallet is in use", () => {
    const base = memoryStorage();
    const secret = new AccountStore(base, "testnet").ensureTestSecret();
    const store = new AccountStore(base, "testnet");
    expect(store.ensureTestSecret()).toBe(secret);
    store.setActive({ kind: "freighter", address: OTHER });
    store.forget();
    expect(store.testSecret()).toBe(secret);
  });

  it("signs with the test key and shows only the address", async () => {
    const signer = testAccountSigner(ME.secret());
    expect(JSON.stringify(signer)).not.toContain(ME.secret());
    const signed = TransactionBuilder.fromXDR(await signer.sign(tx()), TESTNET_PASSPHRASE);
    expect(ME.verify(signed.hash(), signed.signatures[0]!.signature())).toBe(true);
  });
});
