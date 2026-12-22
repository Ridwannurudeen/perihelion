import { Buffer } from "buffer";
import { describe, expect, it, vi } from "vitest";
import { Address, SorobanDataBuilder, xdr } from "@stellar/stellar-sdk";
import type { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import {
  TITLE_DELIVERY_FEE_MARGIN,
  TITLE_DELIVERY_WRITE_MARGIN,
  applyDeliveryHeadroom,
  approvalRecordMatchesTerms,
  deliverTitleAction,
  invalidateApprovalOnTermsChange,
  openLoanTermsKey,
  isFootprintMissError,
  mergeSignedAuthEntries,
  readSimulationResources,
  revalidateSigner,
  signCoSignerEntries,
  submitApprovedOpenLoan,
  type ActionContext,
  type BorrowerOpenLoanApproval,
  type OpenLoanApprovalRecord,
  type OpenLoanApprovalState,
} from "./actions";
import { parseDeploymentJson } from "./deployment";
import type { Delivery } from "../contracts/title-desk";
import type { Option } from "@stellar/stellar-sdk/contract";
import type { FullSigner } from "./wallet";

const PASSPHRASE = "Standalone Network ; February 2017";
const BUYER = "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU";
const BORROWER = "GB7EDQHCMYZ2UTKU7MM5YOWAMP2FWRBXHO4FXXSRNKY6JTYTNC3EC3PZ";

const state = parseDeploymentJson({
  network: "local",
  rpcUrl: "http://127.0.0.1:9/soroban/rpc",
  networkPassphrase: PASSPHRASE,
  contracts: {
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
    cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
    note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
    usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
  },
});
if (state.status !== "ready") throw new Error("fixture deployment invalid");
const DEPLOYMENT = state.deployment;

function fakeSigner(overrides: Partial<FullSigner> = {}): FullSigner {
  const signTransaction = vi.fn(async (xdr: string) => ({
    signedTxXdr: xdr,
    signerAddress: BUYER,
  }));
  const signAuthEntry = vi.fn(async () => ({
    signedAuthEntry: "signed-entry",
    signerAddress: BUYER,
  }));
  return {
    address: BUYER,
    networkPassphrase: PASSPHRASE,
    kind: "local",
    signTransaction,
    signAuthEntry,
    ...overrides,
  };
}

describe("signer revalidation", () => {
  it("rechecks the bound network and any extension revalidation before signing", async () => {
    const revalidate = vi.fn(async () => {});
    const signer = fakeSigner({ revalidate });
    await revalidateSigner(signer, PASSPHRASE);
    expect(revalidate).toHaveBeenCalledTimes(1);

    await expect(
      revalidateSigner(signer, "Test SDF Network ; September 2015"),
    ).rejects.toThrow(/Network mismatch/);
    expect(revalidate).toHaveBeenCalledTimes(1);

    const mismatchedExtension = fakeSigner({
      revalidate: vi.fn(async () => {
        throw new Error("Freighter account mismatch");
      }),
    });
    await expect(
      revalidateSigner(mismatchedExtension, PASSPHRASE),
    ).rejects.toThrow(/Freighter account mismatch/);
  });
});

describe("two-session open loan terms", () => {
  const terms = {
    borrower: BORROWER,
    buyer: BUYER,
    reserve: 20_0000000n,
    maturity: 1_800_000_000n,
  };

  it("changes the terms key when any term or deployment changes", () => {
    const base = openLoanTermsKey(state.deployment, terms);
    expect(openLoanTermsKey(state.deployment, { ...terms })).toBe(base);
    expect(
      openLoanTermsKey(state.deployment, { ...terms, reserve: 21_0000000n }),
    ).not.toBe(base);
    expect(
      openLoanTermsKey(state.deployment, { ...terms, maturity: 1_800_000_001n }),
    ).not.toBe(base);
    expect(
      openLoanTermsKey(state.deployment, { ...terms, borrower: BUYER }),
    ).not.toBe(base);
  });

  it("applies delivery write-byte and resource-fee headroom before signing", () => {
    const simulation = {
      transactionData: new SorobanDataBuilder()
        .setResources(1_870_246, 124, 0)
        .setResourceFee(12_933),
    };
    const tx = {
      simulation,
      built: { fee: "13033" },
      options: { timeoutInSeconds: 60 },
    } as unknown as AssembledTransaction<Delivery>;
    const before = readSimulationResources(tx);
    expect(before).toEqual({
      instructions: 1_870_246,
      diskReadBytes: 124,
      writeBytes: 0,
      resourceFee: 12_933n,
    });
    applyDeliveryHeadroom(tx);
    const after = readSimulationResources(tx);
    expect(after.writeBytes).toBe(TITLE_DELIVERY_WRITE_MARGIN);
    expect(after.resourceFee).toBe(12_933n + TITLE_DELIVERY_FEE_MARGIN);
    expect(after.instructions).toBe(1_870_246);
    expect(after.diskReadBytes).toBe(124);
    expect(tx.built?.fee).toBe("13033");
  });

  it("refuses deliver for a non-admin signer before building or signing", async () => {
    const adminState = parseDeploymentJson({
      network: "local",
      rpcUrl: "http://127.0.0.1:9/soroban/rpc",
      networkPassphrase: PASSPHRASE,
      contracts: {
        pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
        cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
        note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
        gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
        usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
        titleDesk: "CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ",
      },
      titleAdmin: "GCIDICGQ7STMXYFRRLKDEEPFHXHLSCNZRR6G2DPF37VFRPUMJHTMGUZ6",
    });
    if (adminState.status !== "ready") throw new Error("invalid fixture");
    const signer = fakeSigner();
    const ctx: ActionContext = {
      deployment: adminState.deployment,
      signer,
      resolveSigner: () => signer,
    };
    await expect(
      deliverTitleAction(
        ctx,
        "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX",
      ),
    ).rejects.toThrow(/Only the desk administrator/);
    expect(signer.signTransaction).not.toHaveBeenCalled();
    expect(signer.signAuthEntry).not.toHaveBeenCalled();
  });

  it("refuses a stale borrower approval after the terms change", async () => {
    const signer = fakeSigner();
    const ctx: ActionContext = {
      deployment: state.deployment,
      signer,
      resolveSigner: () => signer,
    };
    const approval: BorrowerOpenLoanApproval = {
      termsKey: openLoanTermsKey(state.deployment, terms),
      terms,
      borrower: BORROWER,
      txJson: "{}",
      authEntries: ["signed-entry"],
    };
    const changedKey = openLoanTermsKey(state.deployment, {
      ...terms,
      reserve: 25_0000000n,
    });
    await expect(
      submitApprovedOpenLoan(ctx, approval, changedKey),
    ).rejects.toThrow(/Loan terms changed after the borrower approved/);
    expect(signer.signTransaction).not.toHaveBeenCalled();

    const unsignedApproval: BorrowerOpenLoanApproval = {
      ...approval,
      authEntries: [],
    };
    await expect(
      submitApprovedOpenLoan(ctx, unsignedApproval, approval.termsKey),
    ).rejects.toThrow(/contains no signed authorization entry/);
    expect(signer.signTransaction).not.toHaveBeenCalled();
  });

  it("discards a stored approval on a terms change and does not revive it when values are restored", () => {
    const record: OpenLoanApprovalRecord = {
      approval: {
        termsKey: openLoanTermsKey(state.deployment, terms),
        terms,
        borrower: BORROWER,
        txJson: "{}",
        authEntries: ["signed-entry"],
      },
      days: 30,
      reserveInput: "20",
    };
    const approved: OpenLoanApprovalState = {
      current: record,
      discarded: null,
    };
    const unchanged = {
      buyer: BUYER,
      borrower: BORROWER,
      reserve: terms.reserve,
      days: 30,
      reserveInput: "20",
    };
    expect(approvalRecordMatchesTerms(record, unchanged)).toBe(true);
    expect(invalidateApprovalOnTermsChange(approved, unchanged)).toBe(approved);
    for (const changedTerms of [
      { ...unchanged, borrower: BUYER },
      { ...unchanged, reserve: 21_0000000n, reserveInput: "21" },
      { ...unchanged, days: 31 },
    ]) {
      const changed = invalidateApprovalOnTermsChange(approved, changedTerms);
      expect(changed.current).toBeNull();
      expect(changed.discarded).toBe(record);
      const restored = invalidateApprovalOnTermsChange(changed, unchanged);
      expect(restored.current).toBeNull();
      expect(restored.discarded).toBe(record);
    }
  });
});

function authEntry(address: string, signed: boolean): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 1000,
        signature: signed
          ? xdr.ScVal.scvBytes(Buffer.from([1, 2, 3]))
          : xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(DEPLOYMENT.contracts.cover).toScAddress(),
          functionName: "open_loan",
          args: [],
        }),
      ),
      subInvocations: [],
    }),
  });
}

function assembledWithAuth(
  auth: xdr.SorobanAuthorizationEntry[],
): AssembledTransaction<Option<string>> {
  return {
    built: {
      operations: [{ type: "invokeHostFunction", auth }],
    },
  } as unknown as AssembledTransaction<Option<string>>;
}

describe("open escrow co-signature and open loan footprint refresh", () => {
  it("signs the buyer auth entry through the existing co-signer path", async () => {
    const borrower = fakeSigner({ address: BORROWER });
    const buyer = fakeSigner({
      address: BUYER,
      signAuthEntry: vi.fn(async () => ({
        signedAuthEntry: "buyer-signed-entry",
        signerAddress: BUYER,
      })),
    });
    const ctx: Pick<ActionContext, "signer" | "resolveSigner" | "deployment"> = {
      deployment: state.deployment,
      signer: borrower,
      resolveSigner: (address) => (address === BUYER ? buyer : null),
    };
    const signAuthEntries = vi.fn(async () => undefined);
    const tx = {
      needsNonInvokerSigningBy: () => [BUYER, state.deployment.contracts.pool],
      signAuthEntries,
    };
    await signCoSignerEntries(tx, ctx);
    expect(signAuthEntries).toHaveBeenCalledTimes(1);
    expect(signAuthEntries).toHaveBeenCalledWith({
      address: BUYER,
      signAuthEntry: buyer.signAuthEntry,
    });
    expect(borrower.signAuthEntry).not.toHaveBeenCalled();
  });

  it("refuses to open the escrow when the buyer co-signer key is missing", async () => {
    const borrower = fakeSigner({ address: BORROWER });
    const ctx: Pick<ActionContext, "signer" | "resolveSigner" | "deployment"> = {
      deployment: state.deployment,
      signer: borrower,
      resolveSigner: () => null,
    };
    const tx = {
      needsNonInvokerSigningBy: () => [BUYER],
      signAuthEntries: vi.fn(async () => undefined),
    };
    await expect(signCoSignerEntries(tx, ctx)).rejects.toThrow(
      `Missing co-signer: ${BUYER} needs to sign this transaction.`,
    );
    expect(tx.signAuthEntries).not.toHaveBeenCalled();
  });

  it("keeps the borrower's signed auth entry on a re-simulated open_loan", () => {
    const signed = authEntry(BORROWER, true);
    const unsigned = authEntry(BORROWER, false);
    const otherUnsigned = authEntry(BUYER, false);
    const source = assembledWithAuth([signed]);
    const target = assembledWithAuth([unsigned, otherUnsigned]);
    expect(mergeSignedAuthEntries(source, target)).toBe(1);
    const targetOp = target.built?.operations[0] as {
      auth?: xdr.SorobanAuthorizationEntry[];
    };
    expect(targetOp.auth?.[0]).toBe(signed);
    expect(targetOp.auth?.[1]).toBe(otherUnsigned);
  });

  it("recognises a footprint miss separately from contract errors", () => {
    expect(
      isFootprintMissError(
        'Transaction simulation failed: "HostError: Error(Storage, MissingValue)"',
      ),
    ).toBe(true);
    expect(isFootprintMissError("transaction failed: footprint miss")).toBe(true);
    expect(isFootprintMissError("HostError: Error(Contract, #3)")).toBe(false);
  });
});
