import { beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const freighter = vi.hoisted(() => ({
  getAddress: vi.fn(),
  getNetwork: vi.fn(),
  requestAccess: vi.fn(),
  signTransaction: vi.fn(),
  signAuthEntry: vi.fn(),
}));

vi.mock("@stellar/freighter-api", () => freighter);

import {
  freighterSigner,
  freighterSlotIssue,
  localSigner,
  signerForSlot,
  type FreighterStatus,
} from "./wallet";

const PASSPHRASE = "Standalone Network ; February 2017";
const BUYER = "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU";
const OTHER = "GB7EDQHCMYZ2UTKU7MM5YOWAMP2FWRBXHO4FXXSRNKY6JTYTNC3EC3PZ";

function status(overrides: Partial<FreighterStatus> = {}): FreighterStatus {
  return {
    address: BUYER,
    networkPassphrase: PASSPHRASE,
    network: "STANDALONE",
    error: null,
    ...overrides,
  };
}

beforeEach(() => {
  for (const mock of Object.values(freighter)) mock.mockReset();
});

describe("extension-backed role bindings", () => {
  it("accepts only the expected account and network and warns on any mismatch", () => {
    expect(freighterSlotIssue(BUYER, PASSPHRASE, status())).toBeNull();
    expect(
      freighterSlotIssue(BUYER, PASSPHRASE, status({ address: OTHER })),
    ).toContain("Varial (formerly Freighter) account mismatch");
    expect(
      freighterSlotIssue(
        BUYER,
        PASSPHRASE,
        status({ networkPassphrase: "Test SDF Network ; September 2015" }),
      ),
    ).toContain("Varial (formerly Freighter) network mismatch");
    expect(
      freighterSlotIssue(
        BUYER,
        PASSPHRASE,
        status({ networkPassphrase: null, network: null }),
      ),
    ).toContain("did not report its network");
    expect(
      freighterSlotIssue(BUYER, PASSPHRASE, status({ address: null })),
    ).toContain("Unlock the extension");
    expect(
      freighterSlotIssue(
        BUYER,
        PASSPHRASE,
        status({ error: "Freighter is locked" }),
      ),
    ).toContain("Varial (formerly Freighter) account check failed");
  });

  it("keeps the expected address per slot without any shared global address", () => {
    const slot = signerForSlot({ mode: "freighter", address: BUYER }, PASSPHRASE);
    expect(slot?.address).toBe(BUYER);
    expect(slot?.networkPassphrase).toBe(PASSPHRASE);
    expect(slot?.kind).toBe("freighter");
    expect(signerForSlot(undefined, PASSPHRASE)).toBeNull();
  });

  it("refuses to sign when the extension account switched after connecting", async () => {
    freighter.getAddress.mockResolvedValue({ address: OTHER });
    freighter.getNetwork.mockResolvedValue({
      networkPassphrase: PASSPHRASE,
      network: "STANDALONE",
    });
    const signer = freighterSigner(BUYER, PASSPHRASE);
    await expect(signer.signTransaction("envelope")).rejects.toThrow(
      /account mismatch/i,
    );
    await expect(signer.signAuthEntry("entry")).rejects.toThrow(
      /account mismatch/i,
    );
    expect(freighter.signTransaction).not.toHaveBeenCalled();
    expect(freighter.signAuthEntry).not.toHaveBeenCalled();
  });

  it("refuses to sign when the extension is on another network", async () => {
    freighter.getAddress.mockResolvedValue({ address: BUYER });
    freighter.getNetwork.mockResolvedValue({
      networkPassphrase: "Test SDF Network ; September 2015",
      network: "TESTNET",
    });
    const signer = freighterSigner(BUYER, PASSPHRASE);
    await expect(signer.signTransaction("envelope")).rejects.toThrow(
      /network mismatch/i,
    );
    expect(freighter.signTransaction).not.toHaveBeenCalled();
  });

  it("rechecks account and network before signing and verifies the returned signer", async () => {
    freighter.getAddress.mockResolvedValue({ address: BUYER });
    freighter.getNetwork.mockResolvedValue({
      networkPassphrase: PASSPHRASE,
      network: "STANDALONE",
    });
    freighter.signTransaction.mockResolvedValue({
      signedTxXdr: "signed-envelope",
      signerAddress: BUYER,
    });
    const signer = freighterSigner(BUYER, PASSPHRASE);
    await expect(signer.signTransaction("envelope")).resolves.toEqual({
      signedTxXdr: "signed-envelope",
      signerAddress: BUYER,
    });
    expect(freighter.getAddress).toHaveBeenCalled();
    expect(freighter.getNetwork).toHaveBeenCalled();
    expect(freighter.signTransaction).toHaveBeenCalledWith("envelope", {
      networkPassphrase: PASSPHRASE,
      address: BUYER,
    });

    freighter.signTransaction.mockResolvedValueOnce({
      signedTxXdr: "signed-by-other",
      signerAddress: OTHER,
    });
    await expect(signer.signTransaction("envelope")).rejects.toThrow(
      /signed with GB7E/,
    );
  });

  it("binds local signers to their network passphrase and mode", () => {
    const keypair = Keypair.random();
    const signer = localSigner(keypair.secret(), PASSPHRASE, "imported");
    expect(signer.address).toBe(keypair.publicKey());
    expect(signer.networkPassphrase).toBe(PASSPHRASE);
    expect(signer.kind).toBe("imported");
    expect(signer.revalidate).toBeUndefined();
  });
});
