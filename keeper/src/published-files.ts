import { createHash } from "node:crypto";
import { Address, Asset, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { LoanEvidenceFile } from "./loan-evidence.js";
import { PASS_PHRASES, VERIFY_NETWORK_ENDPOINTS, decodeContractInvocations, type HorizonLookup, type RunRecord } from "./verify-demo.js";
import { firstDifference } from "./verify-quote-loans.js";

/** The files under deployments/ that the site and the docs read, compared with records and network. */

const NOTE_QUEUE_SECONDS = 7 * 86_400;

type Contracts = Record<string, string>;

export interface MarketFile {
  network: string;
  networkPassphrase?: string;
  rpcUrl?: string;
  horizonUrl?: string;
  contracts: Contracts;
  roles?: Record<string, string>;
  issuer?: string;
  titleAdmin?: string;
  loans?: Array<{ escrow: string; label: string }>;
  lastRun?: string;
  lastDemo?: Partial<RunRecord> & { runDir?: string };
}

interface Outcome {
  tag: string;
  code?: number;
}

export interface TitleEvent {
  id: string;
  ledger: number;
  kind: string;
  case?: string;
  escrow: string;
  underwriter?: string;
  recipient?: string;
  txHash: string | null;
  verdict?: string;
  pull?: Outcome;
  probe?: Outcome;
  result: string;
  previousEventId?: string;
}

export interface TitleHistory {
  network: string;
  run: {
    date: string;
    ledgerRange: { from: number; to: number };
    desk: string;
    deskAdmin: string;
    deskWasmHash: string;
    escrowWasmHash: string;
    shares: string;
    asset: { code: string; issuer: string; sac: string };
    cashSac: string;
    caseOrder?: string[];
  };
  events: TitleEvent[];
}

export interface OlderPoolFile {
  network: string;
  networkPassphrase?: string;
  contracts: Contracts;
  titleAdmin?: string;
  titleEscrows?: Array<{ escrow: string; label: string }>;
  noteReserve?: { address: string; queuedLedger: number; queuedAt: string; queueTx: string; unlockAt: string };
}

/** A contract as the network holds it: its code, and what it stores about itself. */
export interface ContractInstance {
  code: string | null;
  storage: Array<[unknown, unknown]>;
}

/** The first difference of each named value, in the words of the printed line. */
function differences(pairs: ReadonlyArray<readonly [string, unknown, unknown]>): string[] {
  return pairs.flatMap(([name, recorded, expected]) => {
    if (recorded === undefined) return [];
    const difference = firstDifference(recorded, expected, name);
    return difference ? [difference.replace("the transactions say", "expected")] : [];
  });
}

const LOAN_LABELS = { loanA: "loan A (repaid)", loanB: "loan B (liquidated)" } as const;

/** deployments/fresh.json against the runs saved next to it, which their own receipts confirm. */
export function marketFileProblems(
  market: MarketFile,
  runs: ReadonlyArray<{ folder: string; record: RunRecord }>,
  title: TitleHistory | null,
): string[] {
  const endpoints = VERIFY_NETWORK_ENDPOINTS.testnet;
  const roles = runs.map(({ record }) => record.roles).find((named) => named?.issuer);
  const problems = differences([
    ["network", market.network, "testnet"],
    ["networkPassphrase", market.networkPassphrase, PASS_PHRASES.testnet],
    ["rpcUrl", market.rpcUrl, endpoints.rpcUrl],
    ["horizonUrl", market.horizonUrl, endpoints.horizonUrl],
    ...(title ? [["titleAdmin", market.titleAdmin, title.run.deskAdmin] as const] : []),
    ...(roles ? [["roles", market.roles, roles] as const, ["issuer", market.issuer, roles.issuer] as const] : []),
    ...runs.flatMap(({ record }) =>
      Object.entries(record.contracts).map(([name, address]) => [`contracts.${name}`, market.contracts[name] ?? "nothing", address] as const)),
  ]);
  for (const [index, { escrow, label }] of (market.loans ?? []).entries()) {
    const [, run, name] = /^demo (\S+) (.*)$/.exec(label) ?? [];
    const source = runs.find(({ record }) => record.run === run)?.record;
    const loan = (Object.keys(LOAN_LABELS) as Array<keyof typeof LOAN_LABELS>).find((key) => LOAN_LABELS[key] === name);
    if (!source || !loan) problems.push(`loans.${index}: no record in this copy is the loan "${label}"`);
    else problems.push(...differences([[`loans.${index}.escrow`, escrow, source[loan]?.escrow]]));
  }
  const { lastDemo } = market;
  if (!lastDemo) return problems;
  problems.push(...differences([["lastRun", market.lastRun, lastDemo.run]]));
  const demo = runs.find(({ folder }) => folder === lastDemo.runDir);
  if (!demo) return [...problems, `lastDemo: this copy has no record ${String(lastDemo.runDir)}`];
  const { runDir: _runDir, contracts, ...view } = lastDemo;
  problems.push(...differences([["lastDemo.contracts", contracts, market.contracts]]));
  const later = demo.record.updatedAt !== view.updatedAt;
  if (later && Date.parse(view.updatedAt ?? "") > Date.parse(demo.record.updatedAt ?? "")) {
    problems.push(`lastDemo.updatedAt ${view.updatedAt} is later than the run itself`);
  }
  // The run may have gone on after this view of it was written.
  const mayChange = ["status", "updatedAt", "txs", "redeemRequest", "redeemCompletion"];
  const now = demo.record as unknown as Record<string, unknown>;
  for (const [name, value] of Object.entries(view)) {
    if (!later || !mayChange.includes(name)) problems.push(...differences([[`lastDemo.${name}`, value, now[name]]]));
  }
  return problems;
}

/**
 * The hash that a delivery left in its transaction's result covers the value it
 * returned and what it moved. Both can be written down again from the record.
 */
function deliveryResultHash({ verdict, pull, probe, underwriter, recipient }: TitleEvent, run: TitleHistory["run"]): string {
  const symbol = (text: string): xdr.ScVal => nativeToScVal(text, { type: "symbol" });
  const outcome = ({ tag, code }: Outcome): xdr.ScVal =>
    xdr.ScVal.scvVec([symbol(tag), ...(code === undefined ? [] : [xdr.ScVal.scvU32(code)])]);
  const entry = (key: string, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key: symbol(key), val });
  const returnValue = xdr.ScVal.scvMap([
    entry("probe", outcome(probe ?? { tag: "" })),
    entry("pull", outcome(pull ?? { tag: "" })),
    entry("verdict", outcome({ tag: verdict ?? "" })),
  ]);
  const { asset, shares } = run;
  const named = nativeToScVal(`${asset.code}:${asset.issuer}`, { type: "string" });
  const to = new Address(recipient ?? "").toScVal();
  // Shares that come from their own issuer are minted.
  const topics = underwriter === asset.issuer
    ? [symbol("mint"), to, named]
    : [symbol("transfer"), new Address(underwriter ?? "").toScVal(), to, named];
  const moved = new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: new Address(asset.sac).toScAddress().contractId(),
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({ topics, data: nativeToScVal(BigInt(shares), { type: "i128" }) })),
  });
  const preimage = new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events: verdict === "Delivered" ? [moved] : [] });
  return createHash("sha256").update(preimage.toXDR()).digest("hex");
}

const outcomeText = ({ tag, code }: Outcome): string => (code === undefined ? tag : `${tag} #${code}`);

/** deployments/title-history.json against its transactions on Horizon. */
export function titleHistoryProblems(history: TitleHistory, lookup: (hash: string) => HorizonLookup | undefined): string[] {
  const { run, events } = history;
  const ledgers = events.map(({ ledger }) => ledger);
  const problems = differences([
    ["network", history.network, "testnet"],
    ["run.asset.sac", run.asset.sac, new Asset(run.asset.code, run.asset.issuer).contractId(PASS_PHRASES.testnet)],
    ["run.ledgerRange", run.ledgerRange, { from: Math.min(...ledgers), to: Math.max(...ledgers) }],
    ["run.caseOrder", run.caseOrder, events.map((event) => event.case)],
  ]);
  for (const [index, event] of events.entries()) {
    const at = `events.${index}`;
    const { txHash, pull, probe, verdict, previousEventId } = event;
    const earlier = events.find(({ id }) => id === previousEventId);
    problems.push(...differences([
      [`${at}.kind`, event.kind, !txHash ? "simulation-rejection" : previousEventId === undefined ? "delivery" : "retry"],
    ]));
    if (previousEventId !== undefined) problems.push(...differences([[`${at}.escrow`, event.escrow, earlier?.escrow]]));
    if (!txHash) continue;
    const found = lookup(txHash);
    if (found?.status !== "found") continue;
    const [call] = decodeContractInvocations(found.envelopeXdr ?? "") ?? [];
    const [result] = xdr.TransactionResult.fromXDR(found.resultXdr ?? "", "base64").result().results();
    problems.push(...differences([
      [`${at}.ledger`, event.ledger, found.ledger],
      ["run.date", run.date, found.createdAt.slice(0, 10)],
      [`${at}: delivery`, [run.desk, "deliver", event.escrow], [call?.contractId, call?.functionName, call?.args[0]]],
      [`${at}.result`, event.result.replace(/ \([^)]*\)/, ""),
        `${verdict}, pull ${outcomeText(pull ?? { tag: "" })}, probe ${outcomeText(probe ?? { tag: "" })}`],
    ]));
    const committed = Buffer.from(result.tr().invokeHostFunctionResult().success()).toString("hex");
    if (deliveryResultHash(event, run) !== committed) {
      problems.push(`${at}: its verdict, outcomes, parties or shares are not the ones in the transaction's result`);
    }
  }
  return problems;
}

/** The same file against the desk and the escrows as they are on the network. */
export function titleContractProblems({ run, events }: TitleHistory, live: (contract: string) => ContractInstance): string[] {
  const problems = differences([["run.deskWasmHash", run.deskWasmHash, live(run.desk).code]]);
  for (const [index, { escrow, underwriter, recipient, txHash }] of events.entries()) {
    const { code, storage } = live(escrow);
    const config = storage.find(([key]) => Array.isArray(key) && key[0] === "Config")?.[1] as Record<string, unknown> | undefined;
    problems.push(...differences([
      ["run.escrowWasmHash", run.escrowWasmHash, code],
      [`events.${index}.underwriter`, underwriter, config?.underwriter],
      [`events.${index}.recipient`, recipient, config?.recipient],
      ["run.shares", run.shares, config?.shares],
      ["run.asset.sac", run.asset.sac, config?.asset],
      ["run.cashSac", run.cashSac, config?.cash],
      // The one refused escrow was deployed by hand, with the desk's own account as its desk.
      [txHash ? "run.desk" : "run.deskAdmin", txHash ? run.desk : run.deskAdmin, config?.desk],
    ]));
  }
  return problems;
}

/** deployments/testnet.json: the older pool's NOTE listing, and the title contracts it names. */
export function olderPoolProblems(
  file: OlderPoolFile,
  title: TitleHistory | null,
  released: ReadonlyArray<{ instance: string; address: string; network: string }>,
  queued: HorizonLookup | undefined,
): string[] {
  const { contracts, noteReserve } = file;
  const problems = differences([
    ["network", file.network, "testnet"],
    ["networkPassphrase", file.networkPassphrase, PASS_PHRASES.testnet],
    ...released
      .filter(({ network }) => network === "testnet")
      .map(({ instance, address }) => {
        const name = instance === "poolGovernor" ? "governor" : instance;
        return [`contracts.${name}`, contracts[name], address] as const;
      }),
  ]);
  if (title) {
    const delivered = title.events.find(({ verdict, pull }) => verdict === "Delivered" && pull?.tag === "Ok");
    problems.push(...differences([
      ["titleAdmin", file.titleAdmin, title.run.deskAdmin],
      ["contracts.titleDesk", contracts.titleDesk, title.run.desk],
      ["contracts.titleProbe", contracts.titleProbe, title.run.asset.sac],
      ["contracts.titleCash", contracts.titleCash, title.run.cashSac],
      ["contracts.titleEscrow", contracts.titleEscrow, delivered?.escrow],
      ["titleEscrows.0.escrow", file.titleEscrows?.[0]?.escrow, delivered?.escrow],
    ]));
  }
  if (!noteReserve || queued?.status !== "found") return problems;
  const [call] = decodeContractInvocations(queued.envelopeXdr ?? "") ?? [];
  const at = Date.parse(queued.createdAt);
  const time = (moment: number): string => new Date(moment).toISOString().replace(".000Z", "Z");
  return [
    ...problems,
    ...differences([
      ["noteReserve.address", noteReserve.address, contracts.note],
      ["noteReserve.queuedLedger", noteReserve.queuedLedger, queued.ledger],
      ["noteReserve.queuedAt", noteReserve.queuedAt, time(at)],
      ["noteReserve.unlockAt", noteReserve.unlockAt, time(at + NOTE_QUEUE_SECONDS * 1000)],
      ["noteReserve: the queued call", [contracts.pool, "queue_set_reserve", noteReserve.address], [call?.contractId, call?.functionName, call?.args[0]]],
    ]),
  ];
}

/**
 * The site's loan evidence against the same file built again from the records.
 * `finishedSince` means the redemption was still waiting when it was exported.
 */
export function evidenceProblems(file: LoanEvidenceFile, rebuilt: LoanEvidenceFile, finishedSince: boolean): string[] {
  const without = ({ exportedAt: _exportedAt, ...rest }: LoanEvidenceFile): object => rest;
  if (!finishedSince) return differences([["", without(file), without(rebuilt)]]);
  const { verifier } = file;
  return differences([["", without({ ...file, generatedAt: rebuilt.generatedAt, verifier: { ...verifier, demo: rebuilt.verifier.demo } }), without(rebuilt)]]);
}

