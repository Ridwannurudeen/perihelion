/**
 * Read side of the app: builds generated contract clients, loads the market +
 * per-loan snapshots from Blend and the Perihelion contracts, and mirrors the
 * contracts' own unit conversions.
 */

import {
  Client as ContractClient,
  type AssembledTransaction,
  type ClientOptions,
  type MethodOptions,
} from "@stellar/stellar-sdk/contract";
import { Api, Server } from "@stellar/stellar-sdk/rpc";
import { Address, Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Client as CoverClient } from "../contracts/cover";
import { Client as EscrowClient, type Loan } from "../contracts/covered-escrow";
import { Client as NoteClient } from "../contracts/note";
import { Client as PoolClient, type Reserve } from "../contracts/pool";
import { Client as GovernorClient } from "../contracts/pool-governor";
import { Client as OracleClient } from "../contracts/oracle";
import { Client as TitleDeskClient } from "../contracts/title-desk";
import { isAbsentAuctionError, type AuctionState } from "./auction";
import type { LoanStatusName } from "./roles";
import { DEFAULT_RPC_URL, type Deployment } from "./deployment";
import { describeError, extractErrorMessage } from "./errors";
import { mapEntries, mapLookup } from "./maps";
import {
  measureSecondsPerLedger,
  readPendingNotes,
  readRedeemRequest,
  type RedeemRequestView,
} from "./redeem";
import { buyerClaimableGated, readBorrowerGated } from "./repay";
import { parseUnits } from "./format";
import {
  buildTitleReadiness,
  type TitleReadinessReport,
  type TitleTrustlineRead,
} from "./title";
import type { FullSigner } from "./wallet";

export const SCALAR_12 = 1_000_000_000_000n;
export const AUCTION_USER_LIQUIDATION = 0;
export const REQ_SUPPLY_COLLATERAL = 2;
export const REQ_WITHDRAW_COLLATERAL = 3;
export const REQ_BORROW = 4;
export const REQ_REPAY = 5;
export const REQ_FILL_USER_LIQUIDATION = 6;

/** Generous timeout for ledger inclusion; all actions override defaults. */
export const TX_OPTIONS: MethodOptions = { timeoutInSeconds: 60 };

interface SacMethods {
  balance: (args: { id: string }, options?: MethodOptions) => Promise<AssembledTransaction<bigint>>;
  authorized: (args: { id: string }, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>;
  allowance: (
    args: { from: string; spender: string },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<bigint>>;
  name: (options?: MethodOptions) => Promise<AssembledTransaction<string>>;
  admin: (options?: MethodOptions) => Promise<AssembledTransaction<string>>;
  set_authorized: (
    args: { id: string; authorize: boolean },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;
  mint: (
    args: { to: string; amount: bigint },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;
  transfer: (
    args: { from: string; to: string; amount: bigint },
    options?: MethodOptions,
  ) => Promise<AssembledTransaction<null>>;
  decimals: (options?: MethodOptions) => Promise<AssembledTransaction<number>>;
  symbol: (options?: MethodOptions) => Promise<AssembledTransaction<string>>;
}

export type SacClient = ContractClient & SacMethods;

export function clientOptions(
  deployment: Deployment,
  contractId: string,
  signer?: FullSigner | null,
): ClientOptions {
  const options: ClientOptions = {
    contractId,
    rpcUrl: deployment.rpcUrl,
    networkPassphrase: deployment.networkPassphrase,
    allowHttp: deployment.rpcUrl.startsWith("http://"),
  };
  if (signer) {
    options.publicKey = signer.address;
    options.signTransaction = signer.signTransaction;
    options.signAuthEntry = signer.signAuthEntry;
  }
  return options;
}

const readSacCache = new Map<string, Promise<SacClient>>();

function rpcUrlOf(deployment: Deployment): string {
  return deployment.rpcUrl || DEFAULT_RPC_URL;
}

/**
 * The SDK embeds the standard Stellar Asset Contract spec and detects a SAC
 * on chain, so GATED and USDC need no hand-written ABI.
 */
export async function getSacClient(
  deployment: Deployment,
  contractId: string,
  signer?: FullSigner | null,
): Promise<SacClient> {
  if (signer) {
    return ContractClient.from<SacMethods>(
      clientOptions(deployment, contractId, signer),
    );
  }
  const key = `${rpcUrlOf(deployment)}|${deployment.networkPassphrase}|${contractId}`;
  const cached = readSacCache.get(key);
  if (cached) return cached;
  const created = ContractClient.from<SacMethods>(
    clientOptions(deployment, contractId),
  );
  readSacCache.set(key, created);
  created.catch(() => {
    if (readSacCache.get(key) === created) readSacCache.delete(key);
  });
  return created;
}

export async function readResult<T>(
  call: Promise<AssembledTransaction<T>>,
): Promise<T> {
  const tx = await call;
  return tx.result;
}

export async function readOptional<T>(
  call: Promise<AssembledTransaction<T>>,
): Promise<T | null> {
  try {
    return await readResult(call);
  } catch {
    return null;
  }
}

export function debtFromPosition(dTokens: bigint, dRate: bigint): bigint {
  if (dTokens <= 0n) return 0n;
  return (dTokens * dRate + SCALAR_12 - 1n) / SCALAR_12;
}

export function collateralFromPosition(bTokens: bigint, bRate: bigint): bigint {
  if (bTokens <= 0n) return 0n;
  return (bTokens * bRate) / SCALAR_12;
}

/** NOTE backing rounded up, as the escrow and cover count it. */
export function backingFromPosition(bTokens: bigint, bRate: bigint): bigint {
  if (bTokens <= 0n) return 0n;
  return (bTokens * bRate + SCALAR_12 - 1n) / SCALAR_12;
}

export function rpcServer(deployment: Deployment): Server {
  return new Server(rpcUrlOf(deployment), {
    allowHttp: deployment.rpcUrl.startsWith("http://"),
  });
}

function mapValue(map: unknown, index: number): bigint {
  return mapLookup(map, index);
}

function entriesOfMap(map: unknown): AssetAmount[] {
  return mapEntries(map).map(([asset, amount]) => ({ asset, amount }));
}

export function statusName(status: number): LoanStatusName {
  if (status === 0) return "Funded";
  if (status === 1) return "Open";
  return "Settled";
}

export interface AssetAmount {
  asset: string;
  amount: bigint;
}

export interface AuctionSnapshot {
  block: number;
  /** Blend accounting positions: bid is USDC dTokens, lot is NOTE bTokens. */
  bid: AssetAmount[];
  lot: AssetAmount[];
  /** USDC reserve `data.d_rate` used to show underlying equivalents. */
  usdcDRate: bigint;
  /** NOTE reserve `data.b_rate` used to show underlying equivalents. */
  noteBRate: bigint;
}

export interface LoanSnapshot {
  escrow: string;
  loan: Loan;
  status: LoanStatusName;
  /** USDC debt in underlying stroops, from Blend's dTokens and d_rate. */
  debt: bigint;
  /** NOTE collateral in underlying stroops, from Blend's bTokens and b_rate. */
  noteCollateral: bigint;
  noteCollateralRaw: bigint;
  /** NOTE collateral rounded up: what settle counts as still backing the loan. */
  noteBacking: bigint;
  gatedHeld: bigint;
  borrowerGated: bigint;
  usdcCash: bigint;
  noteHeld: bigint;
  outstanding: bigint;
  /** GATED above outstanding NOTE and the borrower's held collateral. */
  claimableGated: bigint;
  gatedAuthorized: boolean | null;
  auction: AuctionSnapshot | null;
  /** Explicit present / absent / unknown auction state from the read. */
  auctionState: AuctionState;
  /** Set when the auction read failed for a reason other than "no auction". */
  auctionError?: string | null;
}

export interface CoverConfigView {
  pool: string;
  gated: string;
  note: string;
  cash: string;
  governor: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseCoverConfigNative(value: unknown): CoverConfigView | null {
  if (!isRecord(value)) return null;
  const { pool, gated, note, cash, governor } = value;
  if (
    typeof pool !== "string" ||
    typeof gated !== "string" ||
    typeof note !== "string" ||
    typeof cash !== "string" ||
    typeof governor !== "string"
  ) {
    return null;
  }
  return { pool, gated, note, cash, governor };
}

/** Decode the cover's `Key::Config` entry from its instance storage. */
export function coverConfigFromStorage(
  storage: readonly xdr.ScMapEntry[] | null | undefined,
): CoverConfigView | null {
  if (!storage) return null;
  const wanted = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Config")])
    .toXDR("base64");
  for (const entry of storage) {
    if (entry.key().toXDR("base64") !== wanted) continue;
    try {
      return parseCoverConfigNative(scValToNative(entry.val()));
    } catch {
      return null;
    }
  }
  return null;
}

/** Read the cover's instance configuration; null when unreadable or unknown. */
export async function readCoverConfig(
  server: Server,
  coverId: string,
): Promise<CoverConfigView | null> {
  try {
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(coverId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
    const response = await server.getLedgerEntries(key);
    const entry = response.entries[0];
    if (!entry) return null;
    return coverConfigFromStorage(
      entry.val.contractData().val().instance().storage(),
    );
  } catch {
    return null;
  }
}

export interface MarketSnapshot {
  ledger: number;
  ledgerTime: number;
  pooledNotes: bigint;
  /** `pooled_gated`: the stored backing capped by the cover's GATED balance. */
  pooledGated: bigint;
  /** NOTE burned by pending redemption requests and not yet paid out. */
  pendingNotes: bigint;
  /** Measured from recent ledger close times; null if the RPC could not say. */
  secondsPerLedger: number | null;
  /** Blend pool status from `pool.get_config().status` (0/1 active, 3 on ice, 5 frozen). */
  poolStatus: number;
  noteReserve: Reserve;
  usdcReserve: Reserve;
  gatedAdmin: string | null;
  coverAuthorized: boolean | null;
  /** Current pool admin read for origination wiring checks. */
  poolAdmin: string | null;
  /** Current governor NOTE configuration. */
  governorNote: string | null;
  /** Current governor cash configuration. */
  governorCash: string | null;
  /** Current cover instance configuration, or null when unknown. */
  coverConfig: CoverConfigView | null;
  /** Pool price oracle decimals, or null when the read failed or no oracle is listed. */
  oracleDecimals?: number | null;
}

export interface GovernorConfig {
  note: string | null;
  cash: string | null;
}

/** Read governor NOTE/cash configuration, preserving unknown reads as null. */
export async function readGovernorConfig(
  deployment: Deployment,
  governorId: string,
): Promise<GovernorConfig> {
  try {
    const client = new GovernorClient(clientOptions(deployment, governorId));
    const [note, cash] = await Promise.all([
      readOptional(client.note()),
      readOptional(client.cash()),
    ]);
    return { note: note ?? null, cash: cash ?? null };
  } catch {
    return { note: null, cash: null };
  }
}

export interface SignerSnapshot {
  address: string;
  gated: bigint | null;
  usdc: bigint | null;
  note: bigint | null;
  gatedAuthorized: boolean | null;
  blendDebt: bigint;
  noteCollateralRaw: bigint;
  noteCollateral: bigint;
  redeemRequest: RedeemRequestView | null;
  /** Whether the account exists on chain (funded with XLM), or null unknown. */
  xlmFunded: boolean | null;
  /** Trustline presence read from each SAC balance call; null unknown. */
  gatedTrustline: boolean | null;
  usdcTrustline: boolean | null;
  noteTrustline: boolean | null;
}

export interface LoanEntry {
  escrow: string;
  snapshot: LoanSnapshot | null;
  error: string | null;
}

export interface DashboardData {
  market: MarketSnapshot;
  loans: LoanEntry[];
  signer: SignerSnapshot | null;
  signerError: string | null;
  fetchedAt: number;
  rpcUrl: string;
}

export function parseLedgerTime(closeTime: string): number {
  const parsed = Number(closeTime);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return Math.floor(Date.now() / 1000);
}

interface AuctionRead {
  snapshot: AuctionSnapshot | null;
  state: AuctionState;
  error: string | null;
}

async function loadAuction(
  pool: PoolClient,
  escrow: string,
  market: MarketSnapshot,
): Promise<AuctionRead> {
  try {
    const auction = await readResult(
      pool.get_auction({
        auction_type: AUCTION_USER_LIQUIDATION,
        user: escrow,
      }),
    );
    return {
      snapshot: {
        block: auction.block,
        bid: entriesOfMap(auction.bid),
        lot: entriesOfMap(auction.lot),
        usdcDRate: market.usdcReserve.data.d_rate,
        noteBRate: market.noteReserve.data.b_rate,
      },
      state: "present",
      error: null,
    };
  } catch (error) {
    const message = extractErrorMessage(error);
    // Only the verified absent-auction panic diagnostics count as a confirmed
    // "no live auction"; any other failed read stays an explicit unknown state.
    if (isAbsentAuctionError(message)) {
      return { snapshot: null, state: "absent", error: null };
    }
    return {
      snapshot: null,
      state: "unknown",
      error: message || "auction read failed",
    };
  }
}

interface ReadClients {
  server: Server;
  coverId: string;
  cover: CoverClient;
  pool: PoolClient;
  note: NoteClient;
  gated: SacClient;
  usdc: SacClient;
}

async function loadLoan(
  deployment: Deployment,
  escrowId: string,
  market: MarketSnapshot,
  clients: ReadClients,
): Promise<LoanSnapshot> {
  const escrowClient = new EscrowClient(
    clientOptions(deployment, escrowId),
  );
  const [
    loan,
    positions,
    outstanding,
    gatedHeld,
    usdcCash,
    noteHeld,
    gatedAuthorized,
    auction,
    borrowerGated,
  ] = await Promise.all([
    readResult(escrowClient.loan()),
    readResult(clients.pool.get_positions({ address: escrowId })),
    readResult(clients.cover.outstanding({ escrow: escrowId })),
    readResult(clients.gated.balance({ id: escrowId })),
    readResult(clients.usdc.balance({ id: escrowId })),
    readResult(clients.note.balance({ id: escrowId })),
    readOptional(clients.gated.authorized({ id: escrowId })),
    loadAuction(clients.pool, escrowId, market),
    readBorrowerGated(clients.server, escrowId),
  ]);

  const debt = debtFromPosition(
    mapValue(positions.liabilities, market.usdcReserve.config.index),
    market.usdcReserve.data.d_rate,
  );
  const noteCollateralRaw = mapValue(
    positions.collateral,
    market.noteReserve.config.index,
  );
  const noteCollateral = collateralFromPosition(
    noteCollateralRaw,
    market.noteReserve.data.b_rate,
  );
  return {
    escrow: escrowId,
    loan,
    status: statusName(loan.status),
    debt,
    noteCollateral,
    noteCollateralRaw,
    noteBacking: backingFromPosition(
      noteCollateralRaw,
      market.noteReserve.data.b_rate,
    ),
    gatedHeld,
    borrowerGated,
    usdcCash,
    noteHeld,
    outstanding,
    claimableGated: buyerClaimableGated(gatedHeld, outstanding, borrowerGated),
    gatedAuthorized,
    auction: auction.snapshot,
    auctionState: auction.state,
    auctionError: auction.error,
  };
}

interface BalanceRead {
  balance: bigint | null;
  trustline: boolean | null;
}

async function readSacBalanceState(
  client: SacClient,
  id: string,
): Promise<BalanceRead> {
  try {
    return { balance: await readResult(client.balance({ id })), trustline: true };
  } catch (error) {
    const decoded = describeError(error, { sources: ["sac"] });
    if (decoded.source === "sac" && decoded.code === 13) {
      return { balance: null, trustline: false };
    }
    if (decoded.source === "sac" && decoded.code === 11) {
      return { balance: null, trustline: true };
    }
    return { balance: null, trustline: null };
  }
}

async function readAccountFunded(
  server: Server,
  address: string,
): Promise<boolean | null> {
  try {
    const accountId = Keypair.fromPublicKey(address).xdrPublicKey();
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
    const response = await server.getLedgerEntries(key);
    return response.entries.length > 0;
  } catch {
    return null;
  }
}

async function loadSigner(
  address: string,
  market: MarketSnapshot,
  clients: ReadClients,
): Promise<SignerSnapshot> {
  const [
    gatedState,
    usdcState,
    noteBalance,
    gatedAuthorized,
    positions,
    redeemRequest,
    xlmFunded,
  ] = await Promise.all([
    readSacBalanceState(clients.gated, address),
    readSacBalanceState(clients.usdc, address),
    readOptional(clients.note.balance({ id: address })),
    readOptional(clients.gated.authorized({ id: address })),
    readResult(clients.pool.get_positions({ address })),
    readRedeemRequest(clients.server, clients.coverId, address),
    readAccountFunded(clients.server, address),
  ]);
  const debt = debtFromPosition(
    mapValue(positions.liabilities, market.usdcReserve.config.index),
    market.usdcReserve.data.d_rate,
  );
  const noteCollateralRaw = mapValue(
    positions.collateral,
    market.noteReserve.config.index,
  );
  return {
    address,
    gated: gatedState.balance,
    usdc: usdcState.balance,
    note: noteBalance,
    gatedAuthorized,
    blendDebt: debt,
    noteCollateralRaw,
    noteCollateral: collateralFromPosition(
      noteCollateralRaw,
      market.noteReserve.data.b_rate,
    ),
    redeemRequest,
    xlmFunded,
    gatedTrustline: gatedState.trustline,
    usdcTrustline: usdcState.trustline,
    noteTrustline: noteBalance !== null ? true : null,
  };
}

export interface WalletChainRead {
  address: string;
  xlmFunded: boolean | null;
  gated: bigint | null;
  gatedTrustline: boolean | null;
  gatedAuthorized: boolean | null;
  usdc: bigint | null;
  usdcTrustline: boolean | null;
  note: bigint | null;
  noteTrustline: boolean | null;
}

/** Read-only balance and authorization state for one wallet address. */
export async function readWalletChain(
  deployment: Deployment,
  address: string,
): Promise<WalletChainRead> {
  const server = rpcServer(deployment);
  const note = new NoteClient(
    clientOptions(deployment, deployment.contracts.note),
  );
  const readAsset = async (contractId: string): Promise<BalanceRead> => {
    try {
      const client = await getSacClient(deployment, contractId);
      return await readSacBalanceState(client, address);
    } catch {
      return { balance: null, trustline: null };
    }
  };
  const [
    gatedState,
    usdcState,
    noteBalance,
    gatedAuthorized,
    xlmFunded,
  ] = await Promise.all([
    readAsset(deployment.contracts.gated),
    readAsset(deployment.contracts.usdc),
    readOptional(note.balance({ id: address })),
    readGatedAuthorization(deployment, address),
    readAccountFunded(server, address),
  ]);
  return {
    address,
    xlmFunded,
    gated: gatedState.balance,
    gatedTrustline: gatedState.trustline,
    gatedAuthorized,
    usdc: usdcState.balance,
    usdcTrustline: usdcState.trustline,
    note: noteBalance,
    noteTrustline: noteBalance !== null ? true : null,
  };
}

export interface DashboardLoadOptions {
  /** Load this escrow first and publish the partial dashboard as soon as it is ready. */
  selectedEscrow?: string | null;
  onPartial?: (data: DashboardData) => void;
}

export async function loadDashboard(
  deployment: Deployment,
  escrowIds: string[],
  signerAddress: string | null,
  loadOptions: DashboardLoadOptions = {},
): Promise<DashboardData> {
  const options = (contractId: string) =>
    clientOptions(deployment, contractId);
  const cover = new CoverClient(options(deployment.contracts.cover));
  const pool = new PoolClient(options(deployment.contracts.pool));
  const note = new NoteClient(options(deployment.contracts.note));
  const server = rpcServer(deployment);
  const [gated, usdc] = await Promise.all([
    getSacClient(deployment, deployment.contracts.gated),
    getSacClient(deployment, deployment.contracts.usdc),
  ]);

  const governorId = deployment.contracts.governor;
  const oracleId = deployment.contracts.oracle;
  const latest = server.getLatestLedger();
  const [
    latestLedger,
    pendingNotes,
    secondsPerLedger,
    pooledNotes,
    pooledGated,
    noteReserve,
    usdcReserve,
    poolConfig,
    poolAdmin,
    governorConfig,
    gatedAdmin,
    coverAuthorized,
    coverConfig,
    oracleDecimals,
  ] = await Promise.all([
    latest,
    readPendingNotes(server, deployment.contracts.cover),
    // Only the countdown's time estimate depends on this; the ledger count
    // stays exact when the RPC cannot serve recent ledgers.
    latest
      .then(({ sequence }) => measureSecondsPerLedger(server, sequence))
      .catch(() => null),
    readResult(cover.pooled_notes()),
    readResult(cover.pooled_gated()),
    readResult(pool.get_reserve({ asset: deployment.contracts.note })),
    readResult(pool.get_reserve({ asset: deployment.contracts.usdc })),
    readResult(pool.get_config()),
    readOptional(pool.get_admin()),
    governorId
      ? readGovernorConfig(deployment, governorId)
      : Promise.resolve({ note: null, cash: null }),
    readOptional(gated.admin()),
    readOptional(gated.authorized({ id: deployment.contracts.cover })),
    readCoverConfig(server, deployment.contracts.cover),
    oracleId
      ? readOptional(
          new OracleClient(clientOptions(deployment, oracleId)).decimals(),
        )
      : Promise.resolve(null),
  ]);

  const market: MarketSnapshot = {
    ledger: latestLedger.sequence,
    ledgerTime: parseLedgerTime(latestLedger.closeTime),
    pooledNotes,
    pooledGated,
    pendingNotes,
    secondsPerLedger,
    poolStatus: poolConfig.status,
    noteReserve,
    usdcReserve,
    gatedAdmin,
    coverAuthorized,
    poolAdmin: poolAdmin ?? null,
    governorNote: governorConfig.note,
    governorCash: governorConfig.cash,
    coverConfig,
    oracleDecimals,
  };
  const clients: ReadClients = {
    server,
    coverId: deployment.contracts.cover,
    cover,
    pool,
    note,
    gated,
    usdc,
  };

  const priorityEscrow =
    loadOptions.selectedEscrow && escrowIds.includes(loadOptions.selectedEscrow)
      ? loadOptions.selectedEscrow
      : (escrowIds[0] ?? null);
  const loadEntry = async (escrow: string): Promise<LoanEntry> => {
    try {
      return {
        escrow,
        snapshot: await loadLoan(deployment, escrow, market, clients),
        error: null,
      };
    } catch (error) {
      return {
        escrow,
        snapshot: null,
        error: extractErrorMessage(error),
      };
    }
  };

  // Load the selected loan and the active signer first so the console is
  // usable even when another tracked loan is slow; the rest follow.
  const readSigner = async (): Promise<{
    signer: SignerSnapshot | null;
    signerError: string | null;
  }> => {
    if (!signerAddress) return { signer: null, signerError: null };
    try {
      return {
        signer: await loadSigner(signerAddress, market, clients),
        signerError: null,
      };
    } catch (error) {
      return { signer: null, signerError: extractErrorMessage(error) };
    }
  };
  const [priorityEntry, signerResult] = await Promise.all([
    priorityEscrow !== null ? loadEntry(priorityEscrow) : null,
    readSigner(),
  ]);

  const entries: LoanEntry[] = escrowIds.map((escrow) =>
    escrow === priorityEscrow && priorityEntry
      ? priorityEntry
      : { escrow, snapshot: null, error: null },
  );
  // One observation time for this whole read; the final merge keeps it.
  const fetchedAt = Date.now();
  const partial: DashboardData = {
    market,
    loans: entries,
    signer: signerResult.signer,
    signerError: signerResult.signerError,
    fetchedAt,
    rpcUrl: rpcUrlOf(deployment),
  };
  loadOptions.onPartial?.(partial);
  if (escrowIds.length <= (priorityEscrow !== null ? 1 : 0)) return partial;

  const rest = await Promise.all(
    escrowIds
      .filter((escrow) => escrow !== priorityEscrow)
      .map(async (escrow) => ({ escrow, entry: await loadEntry(escrow) })),
  );
  const byEscrow = new Map(rest.map((item) => [item.escrow, item.entry]));
  return mergeDashboardRest(partial, entries, byEscrow);
}

/** Merge remaining loan entries without resetting the observation timestamp. */
export function mergeDashboardRest(
  partial: DashboardData,
  entries: LoanEntry[],
  byEscrow: ReadonlyMap<string, LoanEntry>,
): DashboardData {
  return {
    ...partial,
    loans: entries.map((entry) => byEscrow.get(entry.escrow) ?? entry),
  };
}

export async function readGatedAuthorization(
  deployment: Deployment,
  address: string,
): Promise<boolean | null> {
  try {
    const gated = await getSacClient(deployment, deployment.contracts.gated);
    return await readResult(gated.authorized({ id: address }));
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ title readiness

export const TESTNET_HORIZON_URL = "https://horizon-testnet.stellar.org";
export const LOCAL_HORIZON_URL = "http://localhost:8000";

export function horizonUrlFor(deployment: Deployment): string {
  if (deployment.horizonUrl) return deployment.horizonUrl;
  return deployment.network === "local" ? LOCAL_HORIZON_URL : TESTNET_HORIZON_URL;
}

export interface TitleEscrowConfig {
  desk: string;
  asset: string;
  cash: string;
  underwriter: string;
  recipient: string;
  shares: bigint;
}

function fieldString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value === "string" && value.length > 0) return value;
  throw new Error(`title escrow config is missing ${key}`);
}

/**
 * Read the title escrow's stored Config from its contract instance storage.
 * The contract exposes no config getter, so this reads the ledger entry
 * directly and parses the contracttype map.
 */
export async function readTitleEscrowConfig(
  deployment: Deployment,
  escrowId: string,
): Promise<TitleEscrowConfig> {
  const server = rpcServer(deployment);
  const contract = new Address(escrowId).toScAddress();
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract,
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  const response = await server.getLedgerEntries(key);
  const entry = response.entries[0];
  if (!entry) {
    throw new Error("no contract instance entry for this title escrow");
  }
  const data = entry.val;
  if (data.switch().name !== "contractData") {
    throw new Error("title escrow entry is not contract data");
  }
  const value = data.contractData().val();
  if (value.switch().name !== "scvContractInstance") {
    throw new Error("title escrow entry has no contract instance");
  }
  const storage = value.instance().storage() ?? [];
  for (const mapEntry of storage) {
    const keyVal = mapEntry.key();
    let keyName = "";
    if (keyVal.switch().name === "scvSymbol") {
      keyName = String(keyVal.sym());
    } else if (keyVal.switch().name === "scvString") {
      keyName = String(keyVal.str());
    } else if (keyVal.switch().name === "scvVec") {
      for (const item of keyVal.vec() ?? []) {
        if (item.switch().name === "scvSymbol") {
          keyName = String(item.sym());
          break;
        }
      }
    }
    if (keyName !== "Config") continue;
    const native: unknown = scValToNative(mapEntry.val());
    let record: Record<string, unknown>;
    if (native instanceof Map) {
      record = Object.fromEntries(
        Array.from(native.entries(), ([key, value]) => [String(key), value]),
      );
    } else if (typeof native === "object" && native !== null) {
      record = native as Record<string, unknown>;
    } else {
      throw new Error("title escrow config is not a map");
    }
    const shares = record.shares;
    if (typeof shares !== "bigint") {
      throw new Error("title escrow config has no integer shares");
    }
    return {
      desk: fieldString(record, "desk"),
      asset: fieldString(record, "asset"),
      cash: fieldString(record, "cash"),
      underwriter: fieldString(record, "underwriter"),
      recipient: fieldString(record, "recipient"),
      shares,
    };
  }
  throw new Error("title escrow has no Config entry");
}

interface HorizonBalance {
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  balance?: string;
  limit?: string;
  selling_liabilities?: string;
  buying_liabilities?: string;
  is_authorized?: boolean;
}

interface HorizonAccount {
  balances?: HorizonBalance[];
}

function horizonStroops(value: string | undefined, field: string): bigint {
  const parsed = parseUnits(value ?? "");
  if (!parsed.ok) {
    throw new Error(`Horizon ${field} is not a valid decimal amount`);
  }
  return parsed.value;
}

export function horizonTrustline(
  account: HorizonAccount,
  code: string,
  issuer: string,
): TitleTrustlineRead | null {
  if (!Array.isArray(account.balances)) {
    throw new Error("Horizon account response has no balances array");
  }
  if (
    account.balances.some(
      (item) => typeof item !== "object" || item === null,
    )
  ) {
    throw new Error("Horizon account response has an invalid balance entry");
  }
  if (
    account.balances.some((item) => {
      if (
        item.asset_type === "native" ||
        item.asset_type === "liquidity_pool_shares"
      ) {
        return false;
      }
      if (
        item.asset_type !== "credit_alphanum4" &&
        item.asset_type !== "credit_alphanum12"
      ) {
        return true;
      }
      return (
        typeof item.asset_code !== "string" ||
        item.asset_code.length === 0 ||
        typeof item.asset_issuer !== "string" ||
        item.asset_issuer.length === 0
      );
    })
  ) {
    throw new Error("Horizon account response has an incomplete balance entry");
  }
  const line = account.balances.find(
    (item) =>
      (item.asset_type === "credit_alphanum4" ||
        item.asset_type === "credit_alphanum12") &&
      item.asset_code === code &&
      item.asset_issuer === issuer,
  );
  if (!line) return null;
  if (
    typeof line.selling_liabilities !== "string" ||
    typeof line.buying_liabilities !== "string"
  ) {
    throw new Error(
      "Horizon trustline response is missing selling or buying liabilities",
    );
  }
  return {
    balance: horizonStroops(line.balance, "balance"),
    limit: horizonStroops(line.limit, "limit"),
    sellingLiabilities: horizonStroops(
      line.selling_liabilities,
      "selling_liabilities",
    ),
    buyingLiabilities: horizonStroops(
      line.buying_liabilities,
      "buying_liabilities",
    ),
  };
}

async function readHorizonAccount(
  baseUrl: string,
  address: string,
): Promise<HorizonAccount> {
  const response = await fetch(
    `${baseUrl.replace(/\/$/, "")}/accounts/${encodeURIComponent(address)}`,
  );
  if (!response.ok) {
    throw new Error(`Horizon returned HTTP ${response.status} for ${address}`);
  }
  const parsed: unknown = await response.json();
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`Horizon returned an invalid account for ${address}`);
  }
  return parsed as HorizonAccount;
}

interface SacRead<T> {
  value: T | null;
  trustline: boolean | null;
  error: string | null;
}

function classifySacReadError(error: unknown): {
  trustline: boolean | null;
  message: string;
} {
  const decoded = describeError(error, { sources: ["sac"] });
  if (decoded.source === "sac" && decoded.code === 13) {
    return { trustline: false, message: decoded.short };
  }
  if (decoded.source === "sac" && decoded.code === 11) {
    return { trustline: true, message: decoded.short };
  }
  return { trustline: null, message: decoded.short };
}

async function readSacValue<T>(
  call: () => Promise<AssembledTransaction<T>>,
): Promise<SacRead<T>> {
  try {
    const tx = await call();
    return { value: tx.result, trustline: true, error: null };
  } catch (error) {
    const classified = classifySacReadError(error);
    return {
      value: null,
      trustline: classified.trustline,
      error: classified.message,
    };
  }
}

export type TitleReadinessResult =
  | { ok: true; report: TitleReadinessReport }
  | { ok: false; error: string; ledger: number | null };

/**
 * Advisory title delivery readiness: available seller shares after selling
 * liabilities, exchange liabilities, receiver capacity, allowance and both
 * trustline authorizations, plus a read-only simulation of deliver(). Every
 * value comes from chain or Horizon reads; unreadable inputs stay unknown.
 */
export async function readTitleReadiness(
  deployment: Deployment,
  escrowId: string,
): Promise<TitleReadinessResult> {
  const server = rpcServer(deployment);
  let ledger: number | null = null;
  try {
    const latest = await server.getLatestLedger();
    ledger = latest.sequence;
  } catch {
    ledger = null;
  }
  let config: TitleEscrowConfig;
  try {
    config = await readTitleEscrowConfig(deployment, escrowId);
  } catch (error) {
    const message = extractErrorMessage(error);
    return {
      ok: false,
      error: message || "title escrow config could not be read",
      ledger,
    };
  }

  const sac = await getSacClient(deployment, config.asset);
  let assetCode: string | null = null;
  let assetIssuer: string | null = null;
  let sacError: string | null = null;
  try {
    const name = await readResult(sac.name());
    const colon = name.indexOf(":");
    if (colon > 0) {
      assetCode = name.slice(0, colon);
      assetIssuer = name.slice(colon + 1);
    } else {
      sacError = `asset name "${name}" is not CODE:ISSUER; Horizon trustline matching is unavailable`;
    }
  } catch (error) {
    sacError = describeError(error, { sources: ["sac"] }).short;
  }

  const [
    sellerBalanceRead,
    sellerAuthorizedRead,
    recipientAuthorizedRead,
    allowanceRead,
  ] = await Promise.all([
    readSacValue(() => sac.balance({ id: config.underwriter })),
    readSacValue(() => sac.authorized({ id: config.underwriter })),
    readSacValue(() => sac.authorized({ id: config.recipient })),
    readSacValue(() =>
      sac.allowance({ from: config.underwriter, spender: escrowId }),
    ),
  ]);

  let horizonError: string | null = null;
  let sellerTrustlineInfo: TitleTrustlineRead | null = null;
  let recipientTrustlineInfo: TitleTrustlineRead | null = null;
  let horizonLoaded = false;
  if (!assetCode || !assetIssuer) {
    horizonError =
      sacError ?? "the asset code and issuer could not be read from the SAC";
  } else {
    const base = horizonUrlFor(deployment);
    try {
      const [sellerAccount, recipientAccount] = await Promise.all([
        readHorizonAccount(base, config.underwriter),
        readHorizonAccount(base, config.recipient),
      ]);
      const sellerInfo = horizonTrustline(
        sellerAccount,
        assetCode,
        assetIssuer,
      );
      const recipientInfo = horizonTrustline(
        recipientAccount,
        assetCode,
        assetIssuer,
      );
      sellerTrustlineInfo = sellerInfo;
      recipientTrustlineInfo = recipientInfo;
      horizonLoaded = true;
    } catch (error) {
      sellerTrustlineInfo = null;
      recipientTrustlineInfo = null;
      horizonLoaded = false;
      horizonError = extractErrorMessage(error);
    }
  }

  let simulated: TitleReadinessReport["simulated"] = null;
  let simulationError: string | null = null;
  const titleDesk = deployment.contracts.titleDesk;
  if (!titleDesk) {
    simulationError = "TitleDesk is not in this deployment file.";
  } else {
    try {
      const client = new TitleDeskClient(
        clientOptions(deployment, titleDesk),
      );
      const tx = await client.deliver({ escrow: escrowId }, TX_OPTIONS);
      if (tx.simulation && Api.isSimulationError(tx.simulation)) {
        simulationError = describeError(
          `Transaction simulation failed: "${tx.simulation.error}"`,
          { sources: ["titleDesk", "sac"] },
        ).short;
      } else {
        simulated = tx.result;
      }
    } catch (error) {
      const decoded = describeError(error, {
        sources: ["titleDesk", "sac"],
      });
      simulationError =
        decoded.kind === "unknown"
          ? extractErrorMessage(error)
          : `${decoded.short}: ${decoded.explanation}`;
    }
  }

  const sellerTrustline =
    sellerBalanceRead.trustline === false ||
    sellerAuthorizedRead.trustline === false ||
    (horizonLoaded && sellerTrustlineInfo === null)
      ? false
      : sellerBalanceRead.trustline ?? sellerAuthorizedRead.trustline;
  const recipientTrustline =
    recipientAuthorizedRead.trustline === false ||
    (horizonLoaded && recipientTrustlineInfo === null)
      ? false
      : recipientAuthorizedRead.trustline;
  const firstSacError =
    sellerBalanceRead.error ??
    sellerAuthorizedRead.error ??
    recipientAuthorizedRead.error ??
    allowanceRead.error;

  const report = buildTitleReadiness({
    escrow: escrowId,
    shares: config.shares,
    underwriter: config.underwriter,
    recipient: config.recipient,
    asset: config.asset,
    assetIssuer,
    cash: config.cash,
    observationLedger: ledger,
    sellerBalance: sellerBalanceRead.value,
    sellerAuthorized: sellerAuthorizedRead.value,
    sellerTrustline,
    recipientAuthorized: recipientAuthorizedRead.value,
    recipientTrustline,
    sellerTrustlineInfo,
    recipientTrustlineInfo,
    allowance: allowanceRead.value,
    horizonError,
    sacError: firstSacError ?? sacError,
    simulated,
    simulationError,
  });
  return { ok: true, report };
}
