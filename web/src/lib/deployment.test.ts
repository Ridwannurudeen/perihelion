import { describe, expect, it } from "vitest";
import {
  DEFAULT_RPC_URL,
  DEPLOYMENT_FILES,
  LOCAL_FRIENDBOT_URL,
  LOCAL_PASSPHRASE,
  LOCAL_RPC_URL,
  TESTNET_FRIENDBOT_URL,
  TESTNET_PASSPHRASE,
  deploymentFileFor,
  explorerContractUrl,
  explorerTxUrl,
  marketKey,
  parseDeploymentJson,
  parseDeploymentText,
  signerScope,
  titleScope,
  type Deployment,
} from "./deployment";

const IDS = {
  pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
  cover: "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX",
  note: "CD2QASF7HE76GV55SNYS2VJH5S4HKXT2SGGERAJWUEK5I6MA2BHADOMR",
  gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
  usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
  titleDesk: "CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ",
  escrow: "CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU",
  titleEscrow: "CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO",
};

function ready(state: ReturnType<typeof parseDeploymentJson>): Deployment {
  if (state.status !== "ready") {
    throw new Error(`expected ready, got ${state.status}`);
  }
  return state.deployment;
}

describe("deployment loader", () => {
  it("treats a missing file as not deployed", () => {
    expect(parseDeploymentText(null)).toEqual({ status: "missing" });
    expect(parseDeploymentText(undefined)).toEqual({ status: "missing" });
  });

  it("rejects empty and malformed JSON", () => {
    const empty = parseDeploymentText("   ");
    expect(empty.status).toBe("invalid");
    const malformed = parseDeploymentText("{ not json");
    expect(malformed.status).toBe("invalid");
    if (malformed.status === "invalid") {
      expect(malformed.error).toContain("not valid JSON");
    }
  });

  it("parses the canonical nested shape with defaults", () => {
    const deployment = ready(
      parseDeploymentJson({
        network: "testnet",
        contracts: IDS,
        loans: [
          { escrow: IDS.escrow, label: "Loan 01" },
          { id: IDS.titleEscrow },
          IDS.escrow,
        ],
        titleEscrows: [IDS.titleEscrow],
      }),
    );
    expect(deployment.network).toBe("testnet");
    expect(deployment.rpcUrl).toBe(DEFAULT_RPC_URL);
    expect(deployment.networkPassphrase).toBe(TESTNET_PASSPHRASE);
    expect(deployment.friendbotUrl).toBe(TESTNET_FRIENDBOT_URL);
    expect(deployment.contracts.pool).toBe(IDS.pool);
    expect(deployment.contracts.titleDesk).toBe(IDS.titleDesk);
    expect(deployment.loans).toEqual([
      { escrow: IDS.escrow, label: "Loan 01" },
      { escrow: IDS.titleEscrow },
    ]);
    expect(deployment.titleEscrows).toEqual([{ escrow: IDS.titleEscrow }]);
  });

  it("keeps the optional testnet noteReserve timing metadata", () => {
    const deployment = ready(
      parseDeploymentJson({
        network: "testnet",
        contracts: IDS,
        admin: "GCD27DD7TVOCMRUOKJMEXXL26YI2CTW2TVV2MMYGUSF2TFOB6G2FDMIA",
        horizonUrl: "https://horizon-testnet.stellar.org",
        noteReserve: {
          index: 2,
          address: IDS.note,
          queuedLedger: 6332884,
          queuedAt: "2026-12-19T13:47:55Z",
          queueTx: "e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec",
          unlockAt: "2026-12-26T13:47:55Z",
        },
      }),
    );
    expect(deployment.admin).toBe(
      "GCD27DD7TVOCMRUOKJMEXXL26YI2CTW2TVV2MMYGUSF2TFOB6G2FDMIA",
    );
    expect(deployment.horizonUrl).toBe("https://horizon-testnet.stellar.org");
    expect(deployment.noteReserve).toEqual({
      index: 2,
      address: IDS.note,
      queuedLedger: 6332884,
      queuedAt: "2026-12-19T13:47:55Z",
      queueTx: "e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec",
      unlockAt: "2026-12-26T13:47:55Z",
    });
  });

  it("accepts flat uppercase ops-style fields and the cash alias", () => {
    const deployment = ready(
      parseDeploymentJson({
        NETWORK: "TESTNET",
        RPC_URL: "https://rpc.example.test",
        POOL: IDS.pool,
        COVER: IDS.cover,
        NOTE: IDS.note,
        GATED: IDS.gated,
        CASH: IDS.usdc,
        TITLE_DESK: IDS.titleDesk,
        TITLE_ESCROWS: [{ escrow: IDS.titleEscrow, label: "Happy path" }],
        LOANS: { first: IDS.escrow },
      }),
    );
    expect(deployment.rpcUrl).toBe("https://rpc.example.test");
    expect(deployment.contracts.usdc).toBe(IDS.usdc);
    expect(deployment.contracts.titleDesk).toBe(IDS.titleDesk);
    expect(deployment.loans).toEqual([{ escrow: IDS.escrow, label: "first" }]);
    expect(deployment.titleEscrows).toEqual([
      { escrow: IDS.titleEscrow, label: "Happy path" },
    ]);
  });

  it("reads title desk and escrows nested under title", () => {
    const deployment = ready(
      parseDeploymentJson({
        pool: IDS.pool,
        cover: IDS.cover,
        note: IDS.note,
        gated: IDS.gated,
        usdc: IDS.usdc,
        escrows: [IDS.escrow],
        title: {
          desk: IDS.titleDesk,
          escrows: [IDS.titleEscrow],
        },
      }),
    );
    expect(deployment.contracts.titleDesk).toBe(IDS.titleDesk);
    expect(deployment.loans).toEqual([{ escrow: IDS.escrow }]);
    expect(deployment.titleEscrows).toEqual([{ escrow: IDS.titleEscrow }]);
  });

  it("allows title desk to be absent while covered ids are complete", () => {
    const deployment = ready(
      parseDeploymentJson({
        pool: IDS.pool,
        cover: IDS.cover,
        note: IDS.note,
        gated: IDS.gated,
        usdc: IDS.usdc,
      }),
    );
    expect(deployment.contracts.titleDesk).toBeUndefined();
    expect(deployment.loans).toEqual([]);
    expect(deployment.titleEscrows).toEqual([]);
  });

  it("rejects missing or malformed contract ids instead of inventing them", () => {
    const missing = parseDeploymentJson({
      pool: IDS.pool,
      note: IDS.note,
      gated: IDS.gated,
      usdc: IDS.usdc,
    });
    expect(missing.status).toBe("invalid");
    if (missing.status === "invalid") {
      expect(missing.error).toContain("missing contract id: cover");
    }

    const malformed = parseDeploymentJson({
      pool: IDS.pool,
      cover: "CNOTACONTRACT",
      note: IDS.note,
      gated: IDS.gated,
      usdc: IDS.usdc,
    });
    expect(malformed.status).toBe("invalid");
    if (malformed.status === "invalid") {
      expect(malformed.error).toContain("cover is not a valid contract id");
    }

    const badEscrow = parseDeploymentJson({
      pool: IDS.pool,
      cover: IDS.cover,
      note: IDS.note,
      gated: IDS.gated,
      usdc: IDS.usdc,
      loans: [{ escrow: "nope" }],
    });
    expect(badEscrow.status).toBe("invalid");
    if (badEscrow.status === "invalid") {
      expect(badEscrow.error).toContain("loans[0]");
    }
  });

  it("rejects non-testnet networks and passphrases", () => {
    const mainnet = parseDeploymentJson({
      network: "mainnet",
      pool: IDS.pool,
      cover: IDS.cover,
      note: IDS.note,
      gated: IDS.gated,
      usdc: IDS.usdc,
    });
    expect(mainnet.status).toBe("invalid");

    const wrongPassphrase = parseDeploymentJson({
      networkPassphrase: "Public Global Stellar Network ; September 2015",
      pool: IDS.pool,
      cover: IDS.cover,
      note: IDS.note,
      gated: IDS.gated,
      usdc: IDS.usdc,
    });
    expect(wrongPassphrase.status).toBe("invalid");
  });

  it("round-trips through parseDeploymentText", () => {
    const state = parseDeploymentText(JSON.stringify({ contracts: IDS }));
    expect(state.status).toBe("ready");
  });

  it("parses the local network deployment with its own defaults", () => {
    const deployment = ready(
      parseDeploymentJson({
        network: "local",
        contracts: IDS,
        protocolVersion: 30,
        titleEscrows: [{ escrow: IDS.titleEscrow, label: "Happy path" }],
      }),
    );
    expect(deployment.network).toBe("local");
    expect(deployment.rpcUrl).toBe(LOCAL_RPC_URL);
    expect(deployment.networkPassphrase).toBe(LOCAL_PASSPHRASE);
    expect(deployment.friendbotUrl).toBe(LOCAL_FRIENDBOT_URL);
    expect(deployment.protocolVersion).toBe(30);
    expect(deployment.titleEscrows).toEqual([
      { escrow: IDS.titleEscrow, label: "Happy path" },
    ]);
  });

  it("infers the local network from its passphrase and validates mismatch", () => {
    const inferred = ready(
      parseDeploymentJson({
        networkPassphrase: LOCAL_PASSPHRASE,
        contracts: IDS,
      }),
    );
    expect(inferred.network).toBe("local");

    const mismatched = parseDeploymentJson({
      network: "local",
      networkPassphrase: TESTNET_PASSPHRASE,
      contracts: IDS,
    });
    expect(mismatched.status).toBe("invalid");
    if (mismatched.status === "invalid") {
      expect(mismatched.error).toContain("local network passphrase");
    }
  });

  it("uses explorer links only on testnet and selects the right file", () => {
    expect(explorerTxUrl("testnet", "abc")).toBe(
      "https://stellar.expert/explorer/testnet/tx/abc",
    );
    expect(explorerTxUrl("local", "abc")).toBeNull();
    expect(explorerContractUrl("local", IDS.pool)).toBeNull();
    expect(explorerContractUrl("testnet", IDS.pool)).toContain(IDS.pool);
    expect(deploymentFileFor("testnet")).toBe(DEPLOYMENT_FILES.testnet);
    expect(deploymentFileFor("local")).toBe("/deployments/local.json");
  });

  it("scopes signers and title escrows to the actual deployment market and desk", () => {
    const noDesk = { ...IDS, titleDesk: undefined };
    const base = ready(
      parseDeploymentJson({
        network: "testnet",
        contracts: IDS,
      }),
    );
    const replacedMarket = ready(
      parseDeploymentJson({
        network: "testnet",
        contracts: {
          ...noDesk,
          cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
        },
      }),
    );
    const replacedDesk = ready(
      parseDeploymentJson({
        network: "testnet",
        contracts: {
          ...IDS,
          titleDesk: "CDALYRYKU2FX7QLS7EMC27TRV4Y7CP3UCSNMAZS4TCP7LBZWHWYJJSQD",
        },
      }),
    );
    expect(signerScope(base)).toBe(marketKey(base));
    expect(signerScope(base)).not.toBe("testnet");
    expect(signerScope(replacedMarket)).toBe(marketKey(replacedMarket));
    expect(signerScope(base)).not.toBe(signerScope(replacedMarket));

    expect(titleScope(base)).not.toBe(titleScope(replacedMarket));
    expect(titleScope(base)).not.toBe(titleScope(replacedDesk));
    expect(titleScope(base)).toContain(IDS.titleDesk);

    const localA = ready(
      parseDeploymentJson({
        network: "local",
        contracts: IDS,
        generation: "gen-a",
      }),
    );
    const localB = ready(
      parseDeploymentJson({
        network: "local",
        contracts: IDS,
        generation: "gen-b",
      }),
    );
    expect(signerScope(localA)).toBe(marketKey(localA));
    expect(signerScope(localA)).not.toBe(signerScope(localB));
  });
});
