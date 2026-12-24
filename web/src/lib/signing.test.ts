import { Buffer } from "buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  authorizeInvocation,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { Server } from "@stellar/stellar-sdk/rpc";
import { Api } from "@stellar/stellar-sdk/rpc";
import type { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import {
  EXTENSION_ROLE_CONFLICT_MESSAGE,
  TITLE_DELIVERY_FEE_MARGIN,
  TITLE_DELIVERY_WRITE_MARGIN,
  applyDeliveryHeadroom,
  approvalRecordMatchesTerms,
  deliverTitleAction,
  extensionRoleConflict,
  invalidateApprovalOnTermsChange,
  openLoanHint,
  openLoanTermsKey,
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
import { describeError } from "./errors";
import type { Delivery } from "../contracts/title-desk";
import { localSigner, type FullSigner } from "./wallet";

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

  it("blocks two extension-backed roles with clear guidance", () => {
    const buyer = fakeSigner({ kind: "freighter", address: BUYER });
    const borrower = fakeSigner({ kind: "freighter", address: BORROWER });
    expect(extensionRoleConflict(buyer, borrower)).toBe(
      EXTENSION_ROLE_CONFLICT_MESSAGE,
    );
    expect(EXTENSION_ROLE_CONFLICT_MESSAGE).toBe(
      "Varial can only sign for its active account, so it cannot sign for both buyer and borrower here. Use a local or imported key for one of the two roles.",
    );
    expect(
      extensionRoleConflict(
        buyer,
        fakeSigner({ kind: "local", address: BORROWER }),
      ),
    ).toBeNull();
    expect(
      extensionRoleConflict(
        buyer,
        fakeSigner({ kind: "freighter", address: BUYER }),
      ),
    ).toBeNull();
    expect(extensionRoleConflict(null, borrower)).toBeNull();
  });
});

describe("approved open_loan re-simulation and failure handling", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function ledgerKey(label: string): xdr.LedgerKey {
    return xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(DEPLOYMENT.contracts.cover).toScAddress(),
        key: xdr.ScVal.scvSymbol(label),
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
  }

  function sorobanData(label: string): SorobanDataBuilder {
    return new SorobanDataBuilder()
      .setFootprint([], [ledgerKey(label)])
      .setResources(100, 100, 100)
      .setResourceFee(100);
  }

  async function approvalFixture() {
    const buyerPair = Keypair.random();
    const borrowerPair = Keypair.random();
    const buyer = buyerPair.publicKey();
    const borrower = borrowerPair.publicKey();
    const reserve = 20_0000000n;
    const maturity = 1_800_000_000n;
    const args = [
      new Address(borrower).toScVal(),
      new Address(buyer).toScVal(),
      nativeToScVal(reserve, { type: "i128" }),
      nativeToScVal(maturity, { type: "u64" }),
    ];
    const invokeArgs = new xdr.InvokeContractArgs({
      contractAddress: new Address(DEPLOYMENT.contracts.cover).toScAddress(),
      functionName: "open_loan",
      args,
    });
    const invocation = new xdr.SorobanAuthorizedInvocation({
      function:
        xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          invokeArgs,
        ),
      subInvocations: [],
    });
    const signedEntry = await authorizeInvocation({
      signer: borrowerPair,
      validUntilLedgerSeq: 1_000,
      invocation,
      networkPassphrase: PASSPHRASE,
      publicKey: borrower,
    });
    const built = new TransactionBuilder(new Account(buyer, "100"), {
      fee: BASE_FEE,
      networkPassphrase: PASSPHRASE,
    })
      .addOperation(
        Operation.invokeHostFunction({
          func: xdr.HostFunction.hostFunctionTypeInvokeContract(invokeArgs),
          auth: [signedEntry],
        }),
      )
      .setTimeout(60)
      .build();
    const terms = { borrower, buyer, reserve, maturity };
    const txJson = JSON.stringify({
      method: "open_loan",
      tx: built.toXDR(),
      simulationResult: {
        auth: [signedEntry.toXDR("base64")],
        retval: xdr.ScVal.scvVoid().toXDR("base64"),
      },
      simulationTransactionData: sorobanData("initial").build().toXDR("base64"),
    });
    const approval: BorrowerOpenLoanApproval = {
      termsKey: openLoanTermsKey(DEPLOYMENT, terms),
      terms,
      borrower,
      txJson,
      authEntries: [signedEntry.toXDR("base64")],
    };
    const signer = localSigner(buyerPair.secret(), PASSPHRASE);
    const ctx: ActionContext = {
      deployment: DEPLOYMENT,
      signer,
      resolveSigner: () => null,
    };
    return { approval, ctx, signedEntry, buyer, borrower };
  }

  function simulation(label: string) {
    return {
      _parsed: true,
      latestLedger: 10,
      events: [],
      transactionData: sorobanData(label),
      minResourceFee: "100",
      result: { auth: [], retval: xdr.ScVal.scvVoid() },
    };
  }

  function sendPending() {
    return {
      status: "PENDING",
      hash: "e".repeat(64),
      latestLedger: 10,
    };
  }

  function successResponse(escrow: string) {
    return {
      status: Api.GetTransactionStatus.SUCCESS,
      ledger: 42,
      returnValue: new Address(escrow).toScVal(),
    };
  }

  function failedResponse() {
    return {
      status: Api.GetTransactionStatus.FAILED,
      ledger: 42,
    };
  }

  it("sends the transaction with the second simulation footprint and the same borrower auth entry", async () => {
    const { approval, ctx, signedEntry } = await approvalFixture();
    const secondKey = ledgerKey("second");
    const simulate = vi
      .spyOn(Server.prototype, "simulateTransaction")
      .mockResolvedValue(simulation("second") as never);
    const sent: unknown[] = [];
    vi.spyOn(Server.prototype, "sendTransaction").mockImplementation(
      async (signed) => {
        sent.push(signed);
        return sendPending() as never;
      },
    );
    vi.spyOn(Server.prototype, "getTransaction").mockResolvedValue(
      successResponse("CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX") as never,
    );

    const out = await submitApprovedOpenLoan(
      ctx,
      approval,
      approval.termsKey,
    );

    expect(out.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(out.ledger).toBe(42);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    const signed = sent[0] as {
      operations: Array<{ auth?: xdr.SorobanAuthorizationEntry[] }>;
      toEnvelope: () => {
        v1: () => {
          tx: () => { ext: () => { sorobanData: () => xdr.SorobanTransactionData } };
        };
      };
    };
    const footprint = signed
      .toEnvelope()
      .v1()
      .tx()
      .ext()
      .sorobanData()
      .resources()
      .footprint()
      .readWrite();
    expect(footprint.map((key) => key.toXDR("base64"))).toEqual([
      secondKey.toXDR("base64"),
    ]);
    const auth = signed.operations[0]?.auth ?? [];
    expect(auth).toHaveLength(1);
    expect(auth[0]?.toXDR("base64")).toBe(signedEntry.toXDR("base64"));
  });

  it("fails once with the approval-again message when the transaction fails on chain", async () => {
    const { approval, ctx } = await approvalFixture();
    const simulate = vi
      .spyOn(Server.prototype, "simulateTransaction")
      .mockResolvedValue(simulation("second") as never);
    const send = vi
      .spyOn(Server.prototype, "sendTransaction")
      .mockResolvedValue(sendPending() as never);
    vi.spyOn(Server.prototype, "getTransaction").mockResolvedValue(
      failedResponse() as never,
    );

    await expect(
      submitApprovedOpenLoan(ctx, approval, approval.termsKey),
    ).rejects.toThrow(
      "Another loan may have landed first. Nothing was reserved; ask the borrower to approve again, then retry.",
    );
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("refused open_loan guidance", () => {
  const refusal = (result: xdr.TransactionResultResult) =>
    describeError(
      new Error(
        `The network refused the signed transaction (status ERROR): ${JSON.stringify({
          status: "ERROR",
          hash: "a".repeat(64),
          latestLedger: 1,
          latestLedgerCloseTime: 1,
          errorResult: new xdr.TransactionResult({
            feeCharged: new xdr.Int64(100),
            result,
            ext: new xdr.TransactionResultExt(0),
          }),
        }).slice(0, 300)}`,
      ),
      { sources: ["cover", "pool", "sac"] },
    );

  it("blames the approval or a used sequence only when that is the cause", () => {
    const approvalExpired =
      "The borrower approval expired or the buyer account sent another transaction since. Ask the borrower to approve again, then open the loan.";
    expect(openLoanHint(refusal(xdr.TransactionResultResult.txBadSeq()))).toBe(
      approvalExpired,
    );
    expect(
      openLoanHint(describeError("HostError: Error(Auth, InvalidInput)")),
    ).toBe(approvalExpired);
    expect(
      openLoanHint(refusal(xdr.TransactionResultResult.txInsufficientBalance())),
    ).toBe(
      "The network refused the buyer's transaction. Check the error code and fix the cause, then ask the borrower to approve again.",
    );
    expect(openLoanHint(describeError("rpc unavailable"))).toBeUndefined();
  });
});
