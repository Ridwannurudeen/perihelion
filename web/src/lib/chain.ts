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
import { Server } from "@stellar/stellar-sdk/rpc";
import { Address, Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Client as CoverClient } from "../contracts/cover";
import { Client as EscrowClient, type Loan } from "../contracts/covered-escrow";
import { Client as NoteClient } from "../contracts/note";
import { Client as PoolClient, type Reserve } from "../contracts/pool";
import { Client as GovernorClient } from "../contracts/pool-governor";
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
  const [
    latestLedger,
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
  ] = await Promise.all([
    server.getLatestLedger(),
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
  ]);
  const [pendingNotes, secondsPerLedger] = await Promise.all([
    readPendingNotes(server, deployment.contracts.cover),
    // Only the countdown's time estimate depends on this; the ledger count
    // stays exact when the RPC cannot serve recent ledgers.
    measureSecondsPerLedger(server, latestLedger.sequence).catch(() => null),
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
  const priorityEntry =
    priorityEscrow !== null ? await loadEntry(priorityEscrow) : null;
  const signerResult = await (async (): Promise<{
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
  })();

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
