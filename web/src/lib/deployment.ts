/**
 * Loads and normalises `deployments/testnet.json` or `deployments/local.json`
 * at the repo root. The file shape is allowed to be flat, nested under
 * `contracts`, env-style uppercase, or camelCase; required ids are validated
 * with StrKey. Until the file exists the app offers a clean not-deployed state
 * and never invents ids.
 */

import { StrKey } from "@stellar/stellar-sdk";

export type NetworkName = "testnet" | "local";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
export const LOCAL_PASSPHRASE = "Standalone Network ; February 2017";
export const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
export const LOCAL_RPC_URL = "http://localhost:8000/soroban/rpc";
export const TESTNET_EXPLORER = "https://stellar.expert/explorer/testnet";
export const TESTNET_FRIENDBOT_URL = "https://friendbot.stellar.org";
export const LOCAL_FRIENDBOT_URL = "http://localhost:8000/friendbot";
export const DEPLOYMENT_FILES: Record<NetworkName, string> = {
  testnet: "/deployments/testnet.json",
  local: "/deployments/local.json",
};
export const NETWORK_LABEL: Record<NetworkName, string> = {
  testnet: "Stellar Testnet",
  local: "Local network",
};

export interface ContractIds {
  pool: string;
  cover: string;
  note: string;
  gated: string;
  usdc: string;
  titleDesk?: string;
  governor?: string;
  oracle?: string;
  backstop?: string;
  issuerController?: string;
}

export interface LoanRef {
  escrow: string;
  label?: string;
}

export interface NoteReserveMeta {
  index?: number;
  address?: string;
  queuedLedger?: number;
  queuedAt?: string;
  queueTx?: string;
  unlockAt?: string;
}

export interface Deployment {
  network: NetworkName;
  rpcUrl: string;
  networkPassphrase: string;
  friendbotUrl: string;
  protocolVersion?: number;
  contracts: ContractIds;
  loans: LoanRef[];
  titleEscrows: LoanRef[];
  issuer?: string;
  titleAdmin?: string;
  admin?: string;
  horizonUrl?: string;
  noteReserve?: NoteReserveMeta;
  /** Optional local deployment generation id written by a reset/redeploy. */
  generation?: string;
}

export type DeploymentState =
  | { status: "missing" }
  | { status: "invalid"; error: string }
  | { status: "ready"; deployment: Deployment };

export function isNetworkName(value: unknown): value is NetworkName {
  return value === "testnet" || value === "local";
}

export function localDeploymentAvailable(): boolean {
  try {
    return typeof __LOCAL_DEPLOYMENT__ === "boolean"
      ? __LOCAL_DEPLOYMENT__
      : false;
  } catch {
    return false;
  }
}

export function preferredNetwork(input: {
  query: string | null;
  stored: string | null;
  localAvailable: boolean;
}): NetworkName | null {
  if (isNetworkName(input.query)) return input.query;
  if (!isNetworkName(input.stored)) return null;
  if (input.stored === "local" && !input.localAvailable) return null;
  return input.stored;
}

export function networkLabel(network: NetworkName): string {
  return NETWORK_LABEL[network];
}

export function deploymentFileFor(network: NetworkName): string {
  return DEPLOYMENT_FILES[network];
}

export function explorerTxUrl(
  network: NetworkName,
  hash: string,
): string | null {
  return network === "testnet" ? `${TESTNET_EXPLORER}/tx/${hash}` : null;
}

export function explorerContractUrl(
  network: NetworkName,
  id: string,
): string | null {
  return network === "testnet" ? `${TESTNET_EXPLORER}/contract/${id}` : null;
}

export function explorerAccountUrl(
  network: NetworkName,
  id: string,
): string | null {
  return network === "testnet" ? `${TESTNET_EXPLORER}/account/${id}` : null;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function keyMap(record: JsonRecord): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const [key, value] of Object.entries(record)) {
    const normalized = normalizeKey(key);
    if (!map.has(normalized)) map.set(normalized, value);
  }
  return map;
}

function getKey(record: JsonRecord, aliases: readonly string[]): unknown {
  const map = keyMap(record);
  for (const alias of aliases) {
    const normalized = normalizeKey(alias);
    if (map.has(normalized)) return map.get(normalized);
  }
  return undefined;
}

/**
 * Breadth-first search through nested objects (not arrays) for the first
 * alias match. When `excludeSubtrees` names a normalised key, that subtree is
 * not descended into (so `title.escrows` cannot be mistaken for covered loans).
 */
function findValue(
  root: JsonRecord,
  aliases: readonly string[],
  excludeSubtrees: readonly string[] = [],
): unknown {
  const excluded = new Set(excludeSubtrees.map(normalizeKey));
  const queue: Array<{ record: JsonRecord; depth: number }> = [
    { record: root, depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;
    const direct = getKey(current.record, aliases);
    if (direct !== undefined) return direct;
    if (current.depth >= 4) continue;
    for (const [key, value] of Object.entries(current.record)) {
      if (!isRecord(value)) continue;
      const normalized = normalizeKey(key);
      if (excluded.has(normalized)) continue;
      queue.push({ record: value, depth: current.depth + 1 });
    }
  }
  return undefined;
}

function findString(
  root: JsonRecord,
  aliases: readonly string[],
  excludeSubtrees: readonly string[] = [],
): string | undefined {
  const value = findValue(root, aliases, excludeSubtrees);
  return typeof value === "string" ? value.trim() : undefined;
}

const CONTRACT_ALIASES = {
  pool: ["pool", "poolId", "poolContract", "blendPool"],
  cover: ["cover", "coverId", "coverContract", "coverAddress"],
  note: ["note", "noteId", "noteContract", "noteAddress", "noteToken"],
  gated: ["gated", "gatedId", "gatedContract", "gatedAddress", "gatedSac"],
  usdc: ["usdc", "usdcId", "usdcContract", "usdcAddress", "cash", "cashAsset"],
  titleDesk: [
    "titleDesk",
    "titleDeskId",
    "titleDeskContract",
    "titleContract",
    "desk",
    "deskId",
  ],
  governor: ["governor", "poolGovernor", "governorId"],
  oracle: ["oracle", "oracleId"],
  backstop: ["backstop", "backstopId", "backstopContract"],
  issuerController: [
    "issuerController",
    "issuerControllerId",
    "issuerControllerContract",
  ],
} as const;

const REQUIRED_CONTRACTS = [
  ["cover", CONTRACT_ALIASES.cover],
  ["pool", CONTRACT_ALIASES.pool],
  ["note", CONTRACT_ALIASES.note],
  ["gated", CONTRACT_ALIASES.gated],
  ["usdc", CONTRACT_ALIASES.usdc],
] as const;

const OPTIONAL_CONTRACTS = [
  ["titleDesk", CONTRACT_ALIASES.titleDesk],
  ["governor", CONTRACT_ALIASES.governor],
  ["oracle", CONTRACT_ALIASES.oracle],
  ["backstop", CONTRACT_ALIASES.backstop],
  ["issuerController", CONTRACT_ALIASES.issuerController],
] as const;

function validateContractId(
  field: string,
  value: string | undefined,
  errors: string[],
): string | undefined {
  if (value === undefined || value === "") {
    errors.push(`missing contract id: ${field}`);
    return undefined;
  }
  if (!StrKey.isValidContract(value)) {
    errors.push(`${field} is not a valid contract id`);
    return undefined;
  }
  return value;
}

const REF_ESCROW_KEYS = [
  "escrow",
  "escrowId",
  "id",
  "address",
  "contract",
  "contractId",
  "loan",
] as const;

const REF_LABEL_KEYS = ["label", "name", "title", "description", "note"] as const;

function parseRefEntry(
  entry: unknown,
  field: string,
  index: number,
  errors: string[],
): LoanRef | null {
  if (typeof entry === "string") {
    const escrow = entry.trim();
    if (!StrKey.isValidContract(escrow)) {
      errors.push(`${field}[${index}] is not a valid contract id`);
      return null;
    }
    return { escrow };
  }
  if (!isRecord(entry)) {
    errors.push(`${field}[${index}] must be a contract id or an object`);
    return null;
  }
  const rawEscrow = getKey(entry, REF_ESCROW_KEYS);
  if (typeof rawEscrow !== "string" || !StrKey.isValidContract(rawEscrow.trim())) {
    errors.push(`${field}[${index}] has no valid escrow contract id`);
    return null;
  }
  const rawLabel = getKey(entry, REF_LABEL_KEYS);
  const label =
    typeof rawLabel === "string" && rawLabel.trim() !== ""
      ? rawLabel.trim()
      : undefined;
  return label ? { escrow: rawEscrow.trim(), label } : { escrow: rawEscrow.trim() };
}

function parseRefList(
  value: unknown,
  field: string,
  errors: string[],
): LoanRef[] {
  if (value === undefined || value === null) return [];
  const list: unknown[] = [];
  if (Array.isArray(value)) {
    list.push(...value);
  } else if (typeof value === "string") {
    list.push(value);
  } else if (isRecord(value)) {
    const singleRef =
      getKey(value, REF_ESCROW_KEYS) !== undefined &&
      typeof getKey(value, REF_ESCROW_KEYS) === "string";
    if (singleRef) {
      list.push(value);
    } else {
      for (const [key, item] of Object.entries(value)) {
        if (typeof item === "string") {
          list.push({ escrow: item, label: key });
        } else if (isRecord(item)) {
          list.push({ ...item, label: getKey(item, REF_LABEL_KEYS) ?? key });
        } else {
          errors.push(`${field}.${key} is not a contract id or object`);
        }
      }
    }
  } else {
    errors.push(`${field} must be an array or object`);
    return [];
  }

  const refs: LoanRef[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < list.length; index += 1) {
    const ref = parseRefEntry(list[index], field, index, errors);
    if (!ref) continue;
    if (seen.has(ref.escrow)) continue;
    seen.add(ref.escrow);
    refs.push(ref);
  }
  return refs;
}

function optionalAccount(
  root: JsonRecord,
  aliases: readonly string[],
): string | undefined {
  const raw = findString(root, aliases);
  if (!raw) return undefined;
  return StrKey.isValidEd25519PublicKey(raw) ? raw : undefined;
}

function parseNoteReserveMeta(root: JsonRecord): NoteReserveMeta | undefined {
  const raw = getKey(root, ["noteReserve", "note_reserve"]);
  if (!isRecord(raw)) return undefined;
  const meta: NoteReserveMeta = {};
  const index = getKey(raw, ["index", "reserveIndex"]);
  if (typeof index === "number" && Number.isInteger(index)) meta.index = index;
  const address = getKey(raw, ["address", "asset", "contract"]);
  if (typeof address === "string" && StrKey.isValidContract(address.trim())) {
    meta.address = address.trim();
  }
  const queuedLedger = getKey(raw, ["queuedLedger", "queued_ledger"]);
  if (typeof queuedLedger === "number" && Number.isInteger(queuedLedger)) {
    meta.queuedLedger = queuedLedger;
  }
  for (const [field, aliases] of [
    ["queuedAt", ["queuedAt", "queued_at"]],
    ["queueTx", ["queueTx", "queue_tx", "tx"]],
    ["unlockAt", ["unlockAt", "unlock_at"]],
  ] as const) {
    const value = getKey(raw, aliases);
    if (typeof value === "string" && value.trim() !== "") {
      meta[field] = value.trim();
    }
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function parseDeploymentObject(root: JsonRecord): DeploymentState {
  const errors: string[] = [];

  const rawNetwork = findString(root, ["network", "networkName"]);
  let network: NetworkName | undefined;
  if (rawNetwork) {
    const normalized = rawNetwork.toLowerCase();
    if (["testnet", "test", "stellar testnet", "stellar-testnet"].includes(normalized)) {
      network = "testnet";
    } else if (
      ["local", "standalone", "stellar local", "stellar-local", "local network"].includes(
        normalized,
      )
    ) {
      network = "local";
    } else {
      errors.push(
        `only Stellar testnet and the local network are supported (file says "${rawNetwork}")`,
      );
    }
  }

  const passphrase = findString(root, ["networkPassphrase", "passphrase"]);
  if (!network && passphrase) {
    if (passphrase === LOCAL_PASSPHRASE) network = "local";
    else if (passphrase === TESTNET_PASSPHRASE) network = "testnet";
  }
  const resolvedNetwork: NetworkName = network ?? "testnet";
  const expectedPassphrase =
    resolvedNetwork === "local" ? LOCAL_PASSPHRASE : TESTNET_PASSPHRASE;
  if (passphrase && passphrase !== expectedPassphrase) {
    errors.push(
      resolvedNetwork === "local"
        ? `networkPassphrase must be the local network passphrase ("${LOCAL_PASSPHRASE}")`
        : "networkPassphrase must be the Stellar testnet passphrase",
    );
  }
  const networkPassphrase = expectedPassphrase;

  const rawRpc = findString(root, ["rpcUrl", "sorobanRpcUrl", "rpc", "rpcEndpoint"]);
  const rpcUrl =
    rawRpc && rawRpc.length > 0
      ? rawRpc
      : resolvedNetwork === "local"
        ? LOCAL_RPC_URL
        : DEFAULT_RPC_URL;
  if (!/^https?:\/\//i.test(rpcUrl)) {
    errors.push("rpcUrl must be an http(s) URL");
  }

  const rawFriendbot = findString(root, ["friendbotUrl", "friendbot", "faucetUrl"]);
  const friendbotUrl =
    rawFriendbot && rawFriendbot.length > 0
      ? rawFriendbot
      : resolvedNetwork === "local"
        ? LOCAL_FRIENDBOT_URL
        : TESTNET_FRIENDBOT_URL;
  if (!/^https?:\/\//i.test(friendbotUrl)) {
    errors.push("friendbotUrl must be an http(s) URL");
  }

  const rawProtocol = findValue(root, ["protocolVersion"]);
  const protocolVersion =
    typeof rawProtocol === "number" && Number.isInteger(rawProtocol)
      ? rawProtocol
      : undefined;

  const contracts: Partial<ContractIds> = {};
  for (const [field, aliases] of REQUIRED_CONTRACTS) {
    const raw = findString(root, aliases);
    const validated = validateContractId(field, raw, errors);
    if (validated) contracts[field] = validated;
  }
  for (const [field, aliases] of OPTIONAL_CONTRACTS) {
    const raw = findString(root, aliases);
    if (raw !== undefined && raw !== "") {
      if (!StrKey.isValidContract(raw)) {
        errors.push(`${field} is not a valid contract id`);
      } else {
        contracts[field] = raw;
      }
    }
  }

  const loansValue = findValue(
    root,
    ["loans", "coveredLoans", "loanRefs", "coveredEscrows", "escrows"],
    ["title", "titleMode"],
  );
  const titleRecord = getKey(root, ["title", "titleMode"]);
  const titleEscrowsValue =
    getKey(root, ["titleEscrows", "titleEscrowIds", "titleLoans"]) ??
    (isRecord(titleRecord)
      ? getKey(titleRecord, ["escrows", "escrowIds", "loans"])
      : undefined);

  const loans = parseRefList(loansValue, "loans", errors);
  const titleEscrows = parseRefList(
    titleEscrowsValue === "" ? undefined : titleEscrowsValue,
    "titleEscrows",
    errors,
  );

  const issuer = optionalAccount(root, ["issuer", "gatedIssuer", "issuerAddress"]);
  const titleAdmin = optionalAccount(root, ["titleAdmin", "deskAdmin"]);
  const admin = optionalAccount(root, ["admin", "poolAdmin", "adminAddress"]);
  const rawHorizon = findString(root, ["horizonUrl", "horizon"]);
  let horizonUrl: string | undefined;
  if (rawHorizon) {
    if (/^https?:\/\//i.test(rawHorizon)) horizonUrl = rawHorizon;
    else errors.push("horizonUrl must be an http(s) URL");
  }
  const noteReserve = parseNoteReserveMeta(root);
  const rawGeneration = findString(root, [
    "generation",
    "deploymentGeneration",
    "deploymentId",
  ]);
  const generation =
    rawGeneration && rawGeneration.length > 0 ? rawGeneration : undefined;

  if (errors.length > 0) {
    return { status: "invalid", error: errors.join("; ") };
  }

  return {
    status: "ready",
    deployment: {
      network: resolvedNetwork,
      rpcUrl,
      networkPassphrase,
      friendbotUrl,
      ...(protocolVersion !== undefined ? { protocolVersion } : {}),
      contracts: contracts as ContractIds,
      loans,
      titleEscrows,
      ...(issuer ? { issuer } : {}),
      ...(titleAdmin ? { titleAdmin } : {}),
      ...(admin ? { admin } : {}),
      ...(horizonUrl ? { horizonUrl } : {}),
      ...(noteReserve ? { noteReserve } : {}),
      ...(generation ? { generation } : {}),
    },
  };
}

export function parseDeploymentJson(value: unknown): DeploymentState {
  if (!isRecord(value)) {
    return {
      status: "invalid",
      error: "the deployment file must contain a JSON object",
    };
  }
  return parseDeploymentObject(value);
}

export function parseDeploymentText(
  text: string | null | undefined,
): DeploymentState {
  if (text === null || text === undefined) return { status: "missing" };
  const trimmed = text.trim();
  if (trimmed === "") {
    return { status: "invalid", error: "the deployment file is empty" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const message = error instanceof Error ? error.message : "parse error";
    return {
      status: "invalid",
      error: `the deployment file is not valid JSON: ${message}`,
    };
  }
  return parseDeploymentJson(parsed);
}

/**
 * Stable key for localStorage buckets scoped to one market deployment. On the
 * local network it also carries the deployment generation (the explicit
 * `generation` field, else the GATED contract and issuer of that deployment).
 */
export function marketKey(deployment: Deployment): string {
  const base = `${deployment.network}.${deployment.contracts.cover}.${deployment.contracts.pool}`;
  if (deployment.network !== "local") return base;
  const generation =
    deployment.generation ??
    `${deployment.contracts.gated}.${deployment.issuer ?? "noissuer"}`;
  return `${base}.${generation}`;
}

/** Signer slots are scoped to one deployment market on every network. */
export function signerScope(deployment: Deployment): string {
  return marketKey(deployment);
}

/** Title history is scoped to the deployment market and its title desk. */
export function titleScope(deployment: Deployment): string {
  return `${marketKey(deployment)}.${deployment.contracts.titleDesk ?? "no-desk"}`;
}
