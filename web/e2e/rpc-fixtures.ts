import {
  Address,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

export type FixtureKind =
  | "queued"
  | "unlocked"
  | "applied"
  | "partial"
  | "operational"
  | "unavailable";

const IDS = {
  pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
  cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
  note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
  gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
  usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
  governor: "CAV65UVWOSUBTY3FOKTKTZD3AJ3XYCQXPCV32WRUSMILME3OVN3HV6OS",
  oracle: "CDXAJLARN654GDOULJBIDXNSCPJRCWW2JNMKUA6R5WQUSMI74O2ID22B",
  titleDesk: "CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ",
  issuer: "GDQQYR2ESI3I3Q2RNEGXLWVTBZDKTM3T675ENNYFYSEDAOSIFJEJWER6",
  deskAdmin: "GCIDICGQ7STMXYFRRLKDEEPFHXHLSCNZRR6G2DPF37VFRPUMJHTMGUZ6",
  admin: "GCD27DD7TVOCMRUOKJMEXXL26YI2CTW2TVV2MMYGUSF2TFOB6G2FDMIA",
};
const PASSPHRASE = "Test SDF Network ; September 2015";
const RPC_URL = "http://127.0.0.1:9/rpc";
// Captured from a protocol-30 getLatestLedger response; only XDR parsing matters.
const HEADER_XDR = "AAAAHuuiF7hDBjIh2maZf372oTJNluTtp5AHPPW8b0Ffl+f+xPon9svMO7KhuEeHXYurDlO7B7yBuvhqHjY3nQfpK4MAAAAAayfrHwAAAAAAAAADAAABopPucX4AAAAApo8dlon1AzCqtWnWdzJ01L+/6QHyNiUhUM5rTILgk/cAAABAfHHp3oJwVMIKSWXDfzxCOcFYx5+a2ddBMXWeQ4eYuB25z14Ht4XIHEqw+/ictx2TjtKco7FWIykto+1dHG+VDt8/YZgEqS/bQFcZLcQ910jqd4rcUrxJjOgFJMAUuBEZpKUXw9kAxejZsBwHTcIUe0mBlKug41koz51/5PWklpwAAABqDeC2s6dkAAAAAAAABzJjgwAAAAAAAAAAAAAAAAAAAGQATEtAAAAAZJbD2p5xVmlJRQ27REPO6YB0gcwdIX9vp29a+RAUsGGwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
const METADATA_XDR = "AAAAAgAAAACZ7PxtmeSSp6nINvRoN/oayIwonrWjQFOwiszRclWoWQAAAB7rohe4QwYyIdpmmX9+9qEyTZbk7aeQBzz1vG9BX5fn/sT6J/bLzDuyobhHh12Lqw5Tuwe8gbr4ah42N50H6SuDAAAAAGsn6x8AAAAAAAAAAwAAAaKT7nF+AAAAAKaPHZaJ9QMwqrVp1ncydNS/v+kB8jYlIVDOa0yC4JP3AAAAQHxx6d6CcFTCCkllw388QjnBWMefmtnXQTF1nkOHmLgduc9eB7eFyBxKsPv4nLcdk47SnKOxViMpLaPtXRxvlQ7fP2GYBKkv20BXGS3EPddI6neK3FK8SYzoBSTAFLgRGaSlF8PZAMXo2bAcB03CFHtJgZSroONZKM+df+T1pJacAAAAag3gtrOnZAAAAAAAAAcyY4MAAAAAAAAAAAAAAAAAAABkAExLQAAAAGSWw9qecVZpSUUNu0RDzumAdIHMHSF/b6dvWvkQFLBhsAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAeuiF7hDBjIh2maZf372oTJNluTtp5AHPPW8b0Ffl+f+AAAAAgAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgvQAAAAA";
const UNLOCK_AT = 1798292875;

export function deploymentForFixture(_kind: FixtureKind): Record<string, unknown> {
  return {
    network: "testnet",
    rpcUrl: RPC_URL,
    networkPassphrase: PASSPHRASE,
    contracts: {
      pool: IDS.pool,
      cover: IDS.cover,
      note: IDS.note,
      gated: IDS.gated,
      usdc: IDS.usdc,
      governor: IDS.governor,
      oracle: IDS.oracle,
      titleDesk: IDS.titleDesk,
    },
    issuer: IDS.issuer,
    titleAdmin: IDS.deskAdmin,
    admin: IDS.admin,
    loans: [],
    titleEscrows: [],
    noteReserve: {
      index: 2,
      address: IDS.note,
      unlockAt: "2026-12-26T13:47:55Z",
    },
  };
}

function mapVal(entries: Array<[string, xdr.ScVal]>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    entries.map(
      ([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val }),
    ),
  );
}
const u32 = (value: number) => nativeToScVal(value, { type: "u32" });
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" });
const addressVal = (id: string) => new Address(id).toScVal();
const boolVal = (value: boolean) => xdr.ScVal.scvBool(value);
const stringVal = (value: string) => nativeToScVal(value, { type: "string" });
const vecVal = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);

function reserveConfig(asset: string): xdr.ScVal {
  return mapVal([
    ["c_factor", u32(9_000_000)],
    ["decimals", u32(7)],
    ["enabled", boolVal(true)],
    ["index", u32(asset === IDS.usdc ? 0 : 2)],
    ["l_factor", u32(0)],
    ["max_util", u32(asset === IDS.usdc ? 9_500_000 : 1)],
    ["r_base", u32(100_000)],
    ["r_one", u32(500_000)],
    ["r_three", u32(15_000_000)],
    ["r_two", u32(5_000_000)],
    ["reactivity", u32(20)],
    ["supply_cap", i128(170141183460469231731687303715884105727n)],
    ["util", u32(0)],
  ]);
}

function reserveData(): xdr.ScVal {
  return mapVal([
    ["b_rate", i128(1_000_000_000_000n)],
    ["b_supply", i128(0n)],
    ["backstop_credit", i128(0n)],
    ["d_rate", i128(1_000_000_000_000n)],
    ["d_supply", i128(0n)],
    ["ir_mod", i128(0n)],
    ["last_time", u64(0n)],
  ]);
}

function reserveVal(asset: string): xdr.ScVal {
  return mapVal([
    ["asset", addressVal(asset)],
    ["config", reserveConfig(asset)],
    ["data", reserveData()],
    ["scalar", i128(10_000_000n)],
  ]);
}

function queuedReserveVal(): xdr.ScVal {
  return mapVal([
    [
      "new_config",
      mapVal([
        ["c_factor", u32(9_000_000)],
        ["decimals", u32(7)],
        ["enabled", boolVal(true)],
        ["index", u32(2)],
        ["l_factor", u32(0)],
        ["max_util", u32(1)],
        ["r_base", u32(100_000)],
        ["r_one", u32(500_000)],
        ["r_three", u32(15_000_000)],
        ["r_two", u32(5_000_000)],
        ["reactivity", u32(20)],
        ["supply_cap", i128(0n)],
        ["util", u32(0)],
      ]),
    ],
    ["unlock_time", u64(BigInt(UNLOCK_AT))],
  ]);
}

function contractDataEntry(
  contractId: string,
  key: xdr.ScVal,
  value: xdr.ScVal,
  durability = xdr.ContractDataDurability.persistent(),
): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: new Address(contractId).toScAddress(),
      key,
      durability,
      val: value,
    }),
  );
}

function instanceEntry(contractId: string): xdr.LedgerEntryData {
  const storage =
    contractId === IDS.cover
      ? [
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Config")]),
            val: mapVal([
              ["pool", addressVal(IDS.pool)],
              ["gated", addressVal(IDS.gated)],
              ["note", addressVal(IDS.note)],
              ["cash", addressVal(IDS.usdc)],
              ["governor", addressVal(IDS.governor)],
              [
                "escrow_wasm_hash",
                xdr.ScVal.scvBytes(new Uint8Array(32)),
              ],
            ]),
          }),
        ]
      : [];
  return contractDataEntry(
    contractId,
    xdr.ScVal.scvLedgerKeyContractInstance(),
    xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
        storage,
      }),
    ),
  );
}

function jsonRpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(
  id: unknown,
  message: string,
  code = -32602,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function latestLedgerResponse(kind: FixtureKind): Record<string, unknown> {
  const ledgerTime = kind === "unlocked" ? UNLOCK_AT + 1000 : 1_798_000_000;
  return {
    id: "f".repeat(64),
    protocolVersion: 30,
    sequence: kind === "unlocked" ? 6_400_100 : 6_400_000,
    closeTime: String(ledgerTime),
    headerXdr: HEADER_XDR,
    metadataXdr: METADATA_XDR,
  };
}

interface SimCall {
  contractId: string;
  fn: string;
  args: xdr.ScVal[];
}

function decodeSimCall(transactionXdr: string): SimCall | null {
  try {
    const tx = TransactionBuilder.fromXDR(transactionXdr, PASSPHRASE);
    const op = tx.operations[0];
    if (!op || op.type !== "invokeHostFunction") return null;
    const invoke = op.func.invokeContract();
    const contractId = Address.fromScAddress(invoke.contractAddress()).toString();
    const fn = invoke.functionName().toString();
    return { contractId, fn, args: invoke.args() };
  } catch {
    return null;
  }
}

function deployedContracts(kind: FixtureKind): Set<string> {
  const deployed = new Set<string>([IDS.pool, IDS.note, IDS.gated, IDS.usdc]);
  if (kind === "partial" || kind === "operational") deployed.add(IDS.cover);
  if (kind === "operational") deployed.add(IDS.governor);
  return deployed;
}

function simulateResultFor(
  kind: FixtureKind,
  call: SimCall,
): xdr.ScVal | { error: string } {
  const { contractId, fn, args } = call;
  if (contractId === IDS.pool) {
    if (fn === "get_config") {
      return mapVal([
        ["bstop_rate", u32(1_000_000)],
        ["max_positions", u32(4)],
        ["min_collateral", i128(5_000_000n)],
        ["oracle", addressVal(IDS.oracle)],
        ["status", u32(0)],
      ]);
    }
    if (fn === "get_reserve_list") {
      return kind === "queued" || kind === "unlocked"
        ? vecVal([])
        : vecVal([addressVal(IDS.note)]);
    }
    if (fn === "get_admin") return addressVal(IDS.governor);
    if (fn === "get_reserve") {
      const raw = args[0] ? scValToNative(args[0]) : IDS.note;
      const asset =
        typeof raw === "string" && StrKey.isValidContract(raw) ? raw : IDS.note;
      return reserveVal(asset);
    }
    if (fn === "get_positions") {
      return mapVal([
        ["collateral", xdr.ScVal.scvMap([])],
        ["liabilities", xdr.ScVal.scvMap([])],
        ["supply", xdr.ScVal.scvMap([])],
      ]);
    }
  }
  if (contractId === IDS.note) {
    if (fn === "name") return stringVal("Note");
    if (fn === "symbol") return stringVal("NOTE");
    if (fn === "decimals") return u32(7);
    if (fn === "balance") return i128(0n);
  }
  if (contractId === IDS.oracle) {
    if (fn === "decimals") return u32(14);
  }
  if (contractId === IDS.gated) {
    if (fn === "authorized") {
      if (kind === "operational") return boolVal(true);
      if (kind === "partial") return boolVal(false);
      return { error: "HostError: Error(Contract, #1)" };
    }
    if (fn === "admin") return addressVal(IDS.issuer);
    if (fn === "balance") return i128(0n);
  }
  if (contractId === IDS.usdc) {
    if (fn === "balance") return i128(0n);
    if (fn === "admin") return addressVal(IDS.admin);
  }
  if (contractId === IDS.cover) {
    if (fn === "pooled_notes") return i128(0n);
    if (fn === "pooled_gated") return i128(0n);
    if (fn === "outstanding") return i128(0n);
  }
  if (contractId === IDS.governor) {
    if (fn === "note") return addressVal(IDS.note);
    if (fn === "cash") return addressVal(IDS.usdc);
  }
  return { error: `HostError: unsupported fixture call ${fn}` };
}

function ledgerEntryResponse(
  kind: FixtureKind,
  keys: string[],
): Record<string, unknown> {
  const deployed = deployedContracts(kind);
  const entries: Array<Record<string, unknown>> = [];
  for (const keyB64 of keys) {
    let key: xdr.LedgerKey;
    try {
      key = xdr.LedgerKey.fromXDR(keyB64, "base64");
    } catch {
      continue;
    }
    if (key.switch().name !== "contractData") continue;
    const data = key.contractData();
    let contractId: string;
    try {
      contractId = Address.fromScAddress(data.contract()).toString();
    } catch {
      continue;
    }
    if (!deployed.has(contractId)) continue;
    const keyVal = data.key();
    let entryData: xdr.LedgerEntryData;
    if (keyVal.switch().name === "scvLedgerKeyContractInstance") {
      entryData = instanceEntry(contractId);
    } else if (contractId === IDS.pool && keyVal.switch().name === "scvVec") {
      const items = keyVal.vec() ?? [];
      const first = items[0]?.sym()?.toString();
      if (first === "ResInit" && (kind === "queued" || kind === "unlocked")) {
        entryData = contractDataEntry(
          contractId,
          keyVal,
          queuedReserveVal(),
          xdr.ContractDataDurability.temporary(),
        );
      } else {
        continue;
      }
    } else {
      continue;
    }
    entries.push({
      key: keyB64,
      xdr: entryData.toXDR("base64"),
      lastModifiedLedgerSeq: 6_400_000,
    });
  }
  return { latestLedger: 6_400_000, entries };
}

interface RpcRequest {
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
}

export function handleRpcFixture(
  kind: FixtureKind,
  body: unknown,
): Record<string, unknown> {
  const request = (
    typeof body === "object" && body !== null ? body : {}
  ) as RpcRequest;
  const id = request.id ?? 1;
  const method = typeof request.method === "string" ? request.method : "";
  const params =
    typeof request.params === "object" && request.params !== null
      ? (request.params as Record<string, unknown>)
      : {};
  if (kind === "unavailable") {
    return jsonRpcError(id, "fixture RPC unavailable", -32000);
  }
  switch (method) {
    case "getLatestLedger":
      return jsonRpcResult(id, latestLedgerResponse(kind));
    case "getLedgerEntries": {
      const keys = Array.isArray(params.keys)
        ? params.keys.filter((key): key is string => typeof key === "string")
        : [];
      return jsonRpcResult(id, ledgerEntryResponse(kind, keys));
    }
    case "simulateTransaction": {
      const txXdr =
        typeof params.transaction === "string" ? params.transaction : "";
      const call = decodeSimCall(txXdr);
      if (!call) {
        return jsonRpcResult(id, { error: "fixture could not decode call" });
      }
      const result = simulateResultFor(kind, call);
      if (!(result instanceof xdr.ScVal)) {
        return jsonRpcResult(id, {
          id: "1",
          latestLedger: 6_400_000,
          error: result.error,
        });
      }
      return jsonRpcResult(id, {
        id: "1",
        latestLedger: 6_400_000,
        transactionData: new SorobanDataBuilder()
          .setResourceFee("0")
          .build()
          .toXDR("base64"),
        minResourceFee: "0",
        results: [{ auth: [], xdr: result.toXDR("base64") }],
      });
    }
    case "getHealth": {
      const { sequence, closeTime } = latestLedgerResponse(kind);
      return jsonRpcResult(id, {
        status: "healthy",
        latestLedger: sequence,
        latestLedgerCloseTime: closeTime,
        oldestLedger: Number(sequence) - 120_959,
        oldestLedgerCloseTime: String(Number(closeTime) - 604_800),
        ledgerRetentionWindow: 120_960,
      });
    }
    case "getEvents":
      return jsonRpcResult(id, {
        latestLedger: 6_400_000,
        oldestLedger: 6_400_000 - 120_960,
        latestLedgerCloseTime: "1798000000",
        oldestLedgerCloseTime: "1798000000",
        cursor: "fixture-cursor",
        events: [],
      });
    case "getNetwork":
      return jsonRpcResult(id, {
        passphrase: PASSPHRASE,
        protocolVersion: 30,
      });
    default:
      return jsonRpcError(id, `fixture does not implement ${method}`, -32601);
  }
}
