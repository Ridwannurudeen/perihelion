#!/usr/bin/env node
// Read-only documentation check for Perihelion.
// Usage: node scripts/release/check-docs.mjs [--online]
// Node built-ins only. It never writes files. Without --online it does not use
// the network.

import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const HORIZON_TESTNET = "https://horizon-testnet.stellar.org";
const USER_AGENT = "perihelion-docs-check/1.0";

const FIXED_DOCS = ["README.md", "SECURITY.md", "AGENTS.md"];
const ROOT_FILES = new Set([
  "README.md",
  "SECURITY.md",
  "AGENTS.md",
  "Makefile",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
]);
const REPO_TOP_DIRS = new Set([
  "contracts",
  "gates",
  "sandbox-gates",
  "scripts",
  "docs",
  "keeper",
  "web",
  "deployments",
  "blend-wasm",
  "replay",
  ".github",
]);

// Sentences that use a restricted word correctly. Each entry carries its reason.
export const ALLOWED_SENTENCES = [
  {
    match: /No guaranteed exit price(?:, return)? or delivery\./,
    reason: "Explicitly negates the guarantee in a risk disclosure.",
  },
  {
    match: /it is not a guaranteed exit price or return/i,
    reason: "States the limit as a negation.",
  },
  {
    match: /it is not a guaranteed return/i,
    reason: "States the limit as a negation.",
  },
  {
    match: /\| Behavior \| Guaranteed by \|/,
    reason: "Table column heading naming the contract that enforces a behavior, not a promise to users.",
  },
  {
    match: /\| Guaranteed behaviour \|/,
    reason: "Table column heading naming the enforced behavior, not a promise to users.",
  },
  {
    match: /^\| Component \| Guaranteed behaviour \|/,
    reason: "Table column heading naming the enforced behavior, not a promise to users.",
  },
];

function deniesGuarantee(sentence) {
  return (
    /\b(?:no|not|never|without|cannot)\b(?:\s+[\w'-]+){0,3}\s+guaranteed\b/i.test(sentence) ||
    /\bguaranteed\b\s+(?:is|are|was|were)\s+(?:not|never)\b/i.test(sentence)
  );
}

// Options that belong to tools invoked by the docs, not to a repository script.
const EXTERNAL_OPTIONS = new Set([
  "--component", // rustup
  "--target", // rustup
  "--version", // rustup, stellar, node
  "--workspace", // cargo
  "--exclude", // cargo
  "--locked", // cargo
  "--package", // cargo, stellar contract build
  "--test-threads", // cargo test
  "--protocol-version", // stellar container start
  "--name", // stellar container start
  "--ports-mapping", // stellar container start
  "--auth-mode", // stellar tx simulate
  "--send", // stellar contract invoke
]);

const GENERATED_PATH_PATTERNS = [
  /^deployments\/local(?:-demo)?\.json$/,
  /^deployments\/evidence\.json$/,
  /^deployments\/runs(?:-fresh)?\//,
  /^reports\//,
  /^reconciliation\.(?:json|md)$/,
  /^run\.json$/,
  /^journal\.jsonl$/,
  /^keeper\/dist\//,
  /^web\/dist\//,
  /^target\//,
  /^node_modules\//,
  /^scripts\/testnet\/demo\.fresh\.txs$/,
  /\.local\.(?:env|txs|log)$/,
  /^scripts\/testnet\/gate_[a-z]+\.local\./,
];

const TEXT_EVIDENCE = [
  ["docs/GATES.md", "testnet"],
  ["docs/testnet/gate-a.md", "testnet"],
  ["docs/testnet/gate-f.md", "testnet"],
  ["docs/testnet/gate-ctl.md", "testnet"],
  ["docs/local-demo.md", "local"],
  ["scripts/testnet/gate_a.env", "testnet"],
  ["scripts/testnet/gate_a.txs", "testnet"],
  ["scripts/testnet/gate_f.env", "testnet"],
  ["scripts/testnet/gate_f.txs", "testnet"],
  ["scripts/testnet/gate_f.log", "testnet"],
  ["scripts/testnet/gate_ctl.env", "testnet"],
  ["scripts/testnet/gate_ctl.txs", "testnet"],
  ["deployments/title-history.json", "testnet"],
  ["keeper/README.md", "local"],
  ["keeper/test/local/long-redeem.result.md", "local"],
];

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function makeReader(repoRoot, fileOverrides = {}) {
  const read = (rel) => {
    const key = toPosix(rel);
    if (Object.prototype.hasOwnProperty.call(fileOverrides, key)) {
      return fileOverrides[key];
    }
    const full = path.join(repoRoot, key);
    return existsSync(full) ? readFileSync(full, "utf8") : null;
  };
  const exists = (rel) => {
    const key = toPosix(rel);
    if (Object.prototype.hasOwnProperty.call(fileOverrides, key)) return true;
    return existsSync(path.join(repoRoot, key));
  };
  const isDir = (rel) => {
    const key = toPosix(rel);
    if (Object.prototype.hasOwnProperty.call(fileOverrides, key)) return false;
    const full = path.join(repoRoot, key);
    return existsSync(full) && statSync(full).isDirectory();
  };
  return { read, exists, isDir };
}

function walkFiles(root, dirRel, out = []) {
  const full = path.join(root, dirRel);
  if (!existsSync(full)) return out;
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    if ([".git", "node_modules", "target"].includes(entry.name)) continue;
    const rel = toPosix(path.join(dirRel, entry.name));
    if (entry.isDirectory()) walkFiles(root, rel, out);
    else out.push(rel);
  }
  return out;
}

function listDocs(repoRoot, reader, fileOverrides) {
  const docs = new Set(FIXED_DOCS.filter((rel) => reader.exists(rel)));
  for (const rel of walkFiles(repoRoot, "docs")) {
    if (rel.endsWith(".md")) docs.add(rel);
  }
  for (const key of Object.keys(fileOverrides)) {
    if (
      key.endsWith(".md") &&
      (FIXED_DOCS.includes(key) || key.startsWith("docs/"))
    ) {
      docs.add(key);
    }
  }
  return [...docs].sort();
}

function splitLines(text) {
  return text.split(/\r?\n/);
}

function stripInlineCode(line) {
  return line.replace(/`[^`]*`/g, (match) => " ".repeat(match.length));
}

function sentenceRanges(line) {
  const ranges = [];
  let start = 0;
  const boundary = /[.!?]+(?=\s|$)/g;
  let match;
  while ((match = boundary.exec(line))) {
    const end = match.index + match[0].length;
    if (line.slice(start, end).trim().length > 0) {
      ranges.push({ text: line.slice(start, end), start, end });
    }
    start = end;
  }
  if (start < line.length) {
    ranges.push({ text: line.slice(start), start, end: line.length });
  }
  if (ranges.length === 0) ranges.push({ text: line, start: 0, end: line.length });
  return ranges;
}

function detectNetworks(text) {
  const found = new Set();
  if (/\btestnet\b/i.test(text) || /explorer\/testnet\//i.test(text)) found.add("testnet");
  if (/\bmainnet\b/i.test(text) || /explorer\/public\//i.test(text)) found.add("mainnet");
  if (
    /\blocal(?:[- ]network| Stellar network)\b|\bNETWORK=local\b|\bon (?:a )?local\b|\blocal-network\b/i.test(
      text,
    )
  ) {
    found.add("local");
  }
  return found;
}

function sha256File(fullPath) {
  return createHash("sha256").update(readFileSync(fullPath)).digest("hex");
}

export function buildEvidenceMap(repoRoot, reader, options = {}) {
  const map = new Map();
  const fileOverrides = options.files ?? {};
  const freshDir = options.freshEvidenceDir ?? null;
  const add = (token, network) => {
    const raw = token.trim();
    if (!/^(?:[0-9a-fA-F]{64}|[CG][A-Z2-7]{55})$/.test(raw)) return;
    const key = /^[0-9a-fA-F]{64}$/.test(raw) ? raw.toLowerCase() : raw;
    const set = map.get(key) ?? new Set();
    set.add(network ?? "*");
    map.set(key, set);
  };
  const addAllFromText = (text, network, defaultNetworks = []) => {
    const lines = splitLines(text);
    for (const line of lines) {
      const nets = detectNetworks(line);
      for (const match of line.matchAll(/\b(?:[0-9a-fA-F]{64}|[CG][A-Z2-7]{55})\b/g)) {
        if (nets.size > 0) {
          for (const n of nets) add(match[0], n);
        } else if (defaultNetworks.length > 0) {
          for (const n of defaultNetworks) add(match[0], n);
        } else {
          add(match[0], network);
        }
      }
    }
  };

  for (const [rel, defaultNetwork] of TEXT_EVIDENCE) {
    const text = reader.read(rel);
    if (text === null) continue;
    addAllFromText(text, defaultNetwork);
  }

  const addJsonContracts = (rel, defaultNetwork) => {
    const text = reader.read(rel);
    if (text === null) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      addAllFromText(text, defaultNetwork);
      return;
    }
    const visit = (value, inheritedNetwork) => {
      if (typeof value === "string") {
        const nets = detectNetworks(value);
        const net =
          nets.size > 0
            ? [...nets]
            : inheritedNetwork
              ? [inheritedNetwork]
              : defaultNetwork
                ? [defaultNetwork]
                : [];
        for (const match of value.matchAll(/\b(?:[0-9a-fA-F]{64}|[CG][A-Z2-7]{55})\b/g)) {
          if (net.length === 0) add(match[0], "*");
          else for (const n of net) add(match[0], n);
        }
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) visit(item, inheritedNetwork);
        return;
      }
      if (value && typeof value === "object") {
        const network =
          typeof value.network === "string" ? value.network : inheritedNetwork;
        for (const [key, child] of Object.entries(value)) {
          visit(child, key === "templates" ? "*" : network);
        }
      }
    };
    visit(data, null);
  };

  addJsonContracts("deployments/testnet.json", "testnet");
  addJsonContracts("docs/market-evidence.json", "mainnet");
  addJsonContracts("scripts/market/holder-scan-2026-12-22.json", "mainnet");

  const readFresh = (name) => {
    if (freshDir) {
      const full = path.resolve(repoRoot, freshDir, name);
      return existsSync(full) ? readFileSync(full, "utf8") : null;
    }
    return reader.read(`scripts/testnet/${name}`);
  };
  for (const name of ["fresh.env", "fresh.txs", "demo.fresh.txs"]) {
    const text = readFresh(name);
    if (text !== null) addAllFromText(text, "testnet");
  }
  addJsonContracts("deployments/fresh.json", "testnet");
  addJsonContracts("deployments/earn-loans.json", "testnet");
  addJsonContracts("deployments/working.json", "testnet");
  addJsonContracts("deployments/working-loans.json", "testnet");
  addJsonContracts("deployments/working-3.json", "testnet");
  addJsonContracts("deployments/working-3-loans.json", "testnet");
  addJsonContracts("deployments/working-4.json", "testnet");
  addJsonContracts("deployments/working-4-loans.json", "testnet");
  const addRunEvidence = (rel) => {
    if (rel.endsWith(".json")) {
      addJsonContracts(rel, "testnet");
      return;
    }
    const text = reader.read(rel);
    if (text !== null) addAllFromText(text, "testnet");
  };
  for (const rel of walkFiles(repoRoot, "deployments/runs-fresh")) {
    if (/^deployments\/runs-fresh\/(?:backstop-|isolation-)?testnet-[^/]+\//.test(rel)) addRunEvidence(rel);
  }
  for (const rel of walkFiles(repoRoot, "deployments/runs-standby")) {
    if (/^deployments\/runs-standby\/testnet-[^/]+\//.test(rel)) addRunEvidence(rel);
  }
  for (const rel of Object.keys(fileOverrides)) {
    if (/^deployments\/runs-(?:fresh|standby)\/testnet-[^/]+\//.test(rel)) addRunEvidence(rel);
  }
  for (const rel of [...walkFiles(repoRoot, "deployments/runs-plain"), ...Object.keys(fileOverrides)]) {
    if (rel.startsWith("deployments/runs-plain/testnet-")) addRunEvidence(rel);
  }

  const releaseText = reader.read("deployments/release.json");
  if (releaseText !== null) {
    try {
      const release = JSON.parse(releaseText);
      for (const [name, entry] of Object.entries(release.templates ?? {})) {
        if (entry?.sha256) add(entry.sha256, "*");
        if (entry?.fixture) {
          const full = path.join(repoRoot, entry.fixture);
          if (existsSync(full)) add(sha256File(full), "*");
        }
        void name;
      }
      for (const entry of release.historicalDifferences ?? []) {
        if (entry.historicalSha256) add(entry.historicalSha256, "testnet");
        if (entry.currentSha256) add(entry.currentSha256, "*");
      }
      for (const instance of release.instances ?? []) {
        if (instance.address) add(instance.address, instance.network ?? "testnet");
        if (instance.deployedWasmHash) add(instance.deployedWasmHash, instance.network ?? "testnet");
      }
      for (const value of Object.values(release.blend ?? {})) {
        if (/^[0-9a-f]{64}$/i.test(String(value))) add(String(value), "*");
      }
    } catch {
      addAllFromText(releaseText, "*");
    }
  }

  const titleHistory = reader.read("deployments/title-history.json");
  if (titleHistory !== null) {
    try {
      const parsed = JSON.parse(titleHistory);
      if (parsed.run?.deskWasmHash) add(parsed.run.deskWasmHash, "testnet");
      if (parsed.run?.escrowWasmHash) add(parsed.run.escrowWasmHash, "testnet");
    } catch {
      addAllFromText(titleHistory, "testnet");
    }
  }

  const sums = reader.read("blend-wasm/SHA256SUMS");
  if (sums !== null) {
    for (const match of sums.matchAll(/\b([0-9a-f]{64})\b/gi)) add(match[1], "*");
  }
  for (const rel of walkFiles(repoRoot, ".")) {
    if (!rel.endsWith(".wasm")) continue;
    const full = path.join(repoRoot, rel);
    if (existsSync(full)) add(sha256File(full), "*");
  }
  return map;
}

function getAnchors(reader, rel) {
  const text = reader.read(rel);
  if (text === null) return new Set();
  const anchors = new Set();
  const counts = new Map();
  let inFence = false;
  for (const line of splitLines(text)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (!match) continue;
    const heading = match[2]
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]+>/g, "")
      .replace(/`/g, "")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s+/g, "-");
    const base = heading || "section";
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  return anchors;
}

function loadMakeTargets(repoRoot, reader) {
  const text = reader.read("Makefile") ?? "";
  const targets = new Set();
  for (const line of splitLines(text)) {
    const match = line.match(/^([A-Za-z0-9_.-]+)\s*:(?!=)/);
    if (match && !match[1].startsWith(".")) targets.add(match[1]);
  }
  return targets;
}

function loadRepoScriptOptions(repoRoot) {
  const options = new Set();
  for (const dir of ["scripts", "keeper/src", "web/src", "web/scripts"]) {
    for (const rel of walkFiles(repoRoot, dir)) {
      if (!/\.(?:sh|py|ts|tsx|js|mjs)$/.test(rel)) continue;
      if (/\.(?:test|spec)\./.test(rel)) continue;
      const full = path.join(repoRoot, rel);
      if (!existsSync(full)) continue;
      const text = readFileSync(full, "utf8");
      for (const match of text.matchAll(/(?<![A-Za-z0-9_-])--[A-Za-z][A-Za-z0-9_-]+/g)) {
        options.add(match[0]);
      }
    }
  }
  return options;
}

function parseCargoPackages(repoRoot) {
  const packages = new Map();
  for (const top of ["contracts", "gates", "sandbox-gates"]) {
    if (top !== "contracts") {
      const toml = path.join(repoRoot, top, "Cargo.toml");
      if (existsSync(toml)) {
        const name = readFileSync(toml, "utf8").match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
        if (name) packages.set(name, top);
      }
      continue;
    }
    const base = path.join(repoRoot, top);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = `contracts/${entry.name}`;
      const toml = path.join(repoRoot, rel, "Cargo.toml");
      if (!existsSync(toml)) continue;
      const name = readFileSync(toml, "utf8").match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
      if (name) packages.set(name, rel);
    }
  }
  return packages;
}

function countTestsInFile(text) {
  const tests = [];
  const re = /#\[test\]\s*\n\s*(?:#\[[^\]]*\]\s*\n\s*)*(?:pub\s+)?fn\s+([a-zA-Z0-9_]+)/g;
  let match;
  while ((match = re.exec(text))) tests.push(match[1]);
  return tests;
}

export function loadSourceTestData(repoRoot, reader, fileOverrides = {}) {
  const byFile = new Map();
  const byCrate = new Map();
  const packages = parseCargoPackages(repoRoot);
  const byPackage = new Map();
  const testNames = new Set();
  const propertyByFile = new Map();
  const sourceFiles = [
    ...new Set([
      ...["contracts", "gates", "sandbox-gates"]
        .flatMap((dir) => walkFiles(repoRoot, dir))
        .filter((rel) => rel.endsWith(".rs")),
      ...Object.keys(fileOverrides).filter(
        (rel) => (rel.startsWith("contracts/") || rel.startsWith("gates/")) && rel.endsWith(".rs"),
      ),
    ]),
  ];
  const sourceText = sourceFiles
    .map((rel) => reader.read(rel) ?? "")
    .join("\n");
  for (const rel of sourceFiles) {
    const text = reader.read(rel);
    if (text === null) continue;
    const names = countTestsInFile(text);
    byFile.set(rel, names.length);
    for (const name of names) testNames.add(name);
    const crate = rel.startsWith("contracts/")
      ? rel.split("/").slice(0, 2).join("/")
      : rel.split("/")[0];
    byCrate.set(crate, (byCrate.get(crate) ?? 0) + names.length);
    let propCount = 0;
    for (const match of text.matchAll(/proptest!\s*\{/g)) {
      const start = match.index ?? 0;
      let depth = 0;
      let end = start;
      for (let i = start; i < text.length; i += 1) {
        if (text[i] === "{") depth += 1;
        else if (text[i] === "}") {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      const block = text.slice(start, end);
      propCount += (block.match(/#\[test\]/g) ?? []).length;
    }
    propertyByFile.set(rel, propCount);
  }
  for (const [pkg, rel] of packages) {
    byPackage.set(pkg, byCrate.get(rel) ?? 0);
  }
  let jsTitles = new Set();
  for (const dir of ["keeper", "web"]) {
    for (const rel of walkFiles(repoRoot, dir)) {
      if (!/\.(?:test|spec)\.(?:ts|tsx|js|mjs)$/.test(rel)) continue;
      const full = path.join(repoRoot, rel);
      if (!existsSync(full)) continue;
      const text = readFileSync(full, "utf8");
      for (const match of text.matchAll(/\b(?:it|test)\(\s*(["'`])([\s\S]*?)\1/g)) {
        jsTitles.add(match[2]);
      }
    }
  }
  return {
    byFile,
    byCrate,
    byPackage,
    testNames,
    propertyByFile,
    jsTitles,
    sourceText,
    totalGates: byCrate.get("gates") ?? 0,
    totalContracts: [...byCrate.entries()]
      .filter(([key]) => key.startsWith("contracts/"))
      .reduce((sum, [, count]) => sum + count, 0),
  };
}

function getWasmFacts(repoRoot, reader) {
  const releaseText = reader.read("deployments/release.json");
  const release = releaseText ? JSON.parse(releaseText) : { templates: {}, historicalDifferences: [], instances: [] };
  const allowed = new Set();
  for (const entry of Object.values(release.templates ?? {})) {
    if (entry?.sha256) allowed.add(entry.sha256.toLowerCase());
    if (entry?.fixture) {
      const full = path.join(repoRoot, entry.fixture);
      if (existsSync(full)) allowed.add(sha256File(full));
    }
  }
  for (const entry of release.historicalDifferences ?? []) {
    if (entry.historicalSha256) allowed.add(entry.historicalSha256.toLowerCase());
    if (entry.currentSha256) allowed.add(entry.currentSha256.toLowerCase());
  }
  for (const instance of release.instances ?? []) {
    if (instance.deployedWasmHash) allowed.add(instance.deployedWasmHash.toLowerCase());
  }
  const titleHistory = reader.read("deployments/title-history.json");
  if (titleHistory) {
    try {
      const t = JSON.parse(titleHistory);
      if (t.run?.deskWasmHash) allowed.add(t.run.deskWasmHash.toLowerCase());
      if (t.run?.escrowWasmHash) allowed.add(t.run.escrowWasmHash.toLowerCase());
    } catch {
      // The evidence check elsewhere reports malformed JSON files.
    }
  }
  for (const envRel of ["scripts/testnet/gate_a.env", "scripts/testnet/gate_ctl.env", "scripts/testnet/gate_f.env"]) {
    const text = reader.read(envRel);
    if (!text) continue;
    for (const match of text.matchAll(/WASM_HASH=([0-9a-f]{64})/gi)) allowed.add(match[1].toLowerCase());
  }
  const sums = reader.read("blend-wasm/SHA256SUMS");
  if (sums) for (const match of sums.matchAll(/\b([0-9a-f]{64})\b/gi)) allowed.add(match[1].toLowerCase());
  for (const rel of walkFiles(repoRoot, ".")) {
    if (!rel.endsWith(".wasm")) continue;
    const full = path.join(repoRoot, rel);
    if (existsSync(full)) allowed.add(sha256File(full));
  }
  const fileHashes = new Map();
  const fileSizes = new Map();
  for (const rel of walkFiles(repoRoot, ".")) {
    if (!rel.endsWith(".wasm")) continue;
    const full = path.join(repoRoot, rel);
    if (!existsSync(full)) continue;
    fileHashes.set(rel, sha256File(full));
    fileHashes.set(path.basename(rel), sha256File(full));
    fileSizes.set(rel, statSync(full).size);
    fileSizes.set(path.basename(rel), statSync(full).size);
  }
  return { release, allowed, fileHashes, fileSizes };
}

function parseLoanCount(value) {
  if (typeof value === "number") return value;
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === "object") {
    if (typeof value.count === "number") return value.count;
    if (typeof value.total === "number") return value.total;
    if (Array.isArray(value.loans)) return value.loans.length;
    if (Array.isArray(value.runs)) return value.runs.length;
    if (typeof value.run === "number") return value.run;
    if (value.run && Array.isArray(value.run)) return value.run.length;
  }
  return null;
}

export function readLoanEvidence(reader) {
  const text = reader.read("deployments/loan-evidence.json");
  if (text === null) return { covered: 0, paid: 0, present: false, error: null };
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return {
      covered: 0,
      paid: 0,
      present: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const covered =
    parseLoanCount(data.coveredLoans) ??
    parseLoanCount(data.covered) ??
    (Array.isArray(data.loans)
      ? data.loans.filter((loan) => loan && loan.covered !== false && loan.paid !== true).length
      : null) ??
    0;
  const paid =
    parseLoanCount(data.paidLoans) ??
    parseLoanCount(data.paid) ??
    (Array.isArray(data.loans)
      ? data.loans.filter((loan) => loan && (loan.paid === true || loan.kind === "paid")).length
      : null) ??
    0;
  return { covered, paid, present: true, error: null };
}

const NUMBER_WORDS = new Map([
  ["no", 0],
  ["zero", 0],
  ["one", 1],
  ["two", 2],
  ["three", 3],
  ["four", 4],
  ["five", 5],
  ["six", 6],
  ["seven", 7],
  ["eight", 8],
  ["nine", 9],
  ["ten", 10],
]);

function parseNumberWord(word) {
  const lower = word.toLowerCase();
  if (NUMBER_WORDS.has(lower)) return NUMBER_WORDS.get(lower);
  if (/^\d+$/.test(lower)) return Number(lower);
  return null;
}

function extractLoanClaims(line) {
  const claims = [];
  const sentences = sentenceRanges(line);
  for (const sentence of sentences) {
    const text = sentence.text;
    if (/\b(?:to|will|would|plan(?:s|ned)?(?:\s+to)?)\s+run\b|\brun\s+the\b|\bnext\s+step\b/i.test(text)) {
      continue;
    }
    const network =
      /\b(?:public\s+)?testnet\b|\bpublic network\b|\brecorded testnet\b|\bStellar testnet\b/i.test(
        text,
      );
    if (!network) continue;
    for (const kind of ["covered", "paid"]) {
      const noun = kind;
      const numWords =
        "(no|zero|one|two|three|four|five|six|seven|eight|nine|ten|\\d+)";
      const noClaim = new RegExp(`\\bno\\s+${noun}\\s+loans?\\b|\\bzero\\s+${noun}\\s+loans?\\b`, "i").test(text);
      if (noClaim) {
        claims.push({ kind, count: 0, text: text.trim() });
        continue;
      }
      const patterns = [
        new RegExp(
          `\\b${numWords}\\s+(?:[a-z-]+\\s+){0,2}${noun}\\s+loans?\\s+(?:has|have|had)?\\s*(?:run|ran|settled|repaid|opened|been\\s+(?:recorded|completed|opened|settled|repaid)|existed|exists?|is\\s+live|are\\s+live|is\\s+recorded|are\\s+recorded)\\b`,
          "i",
        ),
        new RegExp(
          `\\bthere\\s+(?:is|are|has\\s+been|have\\s+been)\\s+${numWords}\\s+(?:[a-z-]+\\s+){0,2}${noun}\\s+loans?\\b`,
          "i",
        ),
      ];
      let counted = false;
      for (const re of patterns) {
        const m = text.match(re);
        if (!m) continue;
        const count = parseNumberWord(m[1]);
        if (count === null) continue;
        claims.push({ kind, count, text: text.trim() });
        counted = true;
        break;
      }
      if (counted) continue;
      const implicit = new RegExp(
        `\\b${noun}\\s+loans?\\s+(?:has|have|had)?\\s*(?:run|ran|settled|repaid|opened|been\\s+(?:recorded|completed|opened|settled|repaid))\\b`,
        "i",
      ).test(text);
      if (implicit) {
        const negated = /\b(?:not|never|pending|yet)\b/i.test(text);
        claims.push({ kind, count: negated ? 0 : 1, text: text.trim() });
      }
    }
  }
  return claims;
}

function isMarketFigure(text) {
  const money =
    /\$\s?\d|\b\d[\d,.]*\s*(?:million|billion|trillion)\b|\b\d+(?:\.\d+)?\s?%/i.test(text) ||
    /\b\d+(?:\.\d+)?(?:K|M|B)\b/.test(text) ||
    /\b\d[\d,]*\s+(?:holders?|accounts?|trustlines?|units?)\b/i.test(text);
  return money;
}

function hasDate(text) {
  const month =
    "Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";
  return (
    new RegExp(`\\b(?:${month})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`, "i").test(text) ||
    new RegExp(`\\b\\d{1,2}\\s+(?:${month})\\.?(?:,?\\s+\\d{4})?\\b`, "i").test(text) ||
    new RegExp(`\\b(?:${month})\\s+\\d{4}\\b`, "i").test(text) ||
    /\b\d{4}-\d{2}-\d{2}\b/.test(text) ||
    /\b20\d{2}\b/.test(text)
  );
}

function hasSource(text) {
  return (
    /https?:\/\//i.test(text) ||
    /\b(?:rwa\.xyz|DefiLlama|RedStone|Horizon|XOXNO|WhaleHub|SDF|Dealroom|Securities Finance Times|Stellar\.expert|WisdomTree|Franklin Templeton|Spiko|Cointelegraph|The Block|Defiant|Blend)\b/i.test(
      text,
    ) ||
    /\bsource\b/i.test(text)
  );
}

function isAllowedSentence(sentence) {
  return ALLOWED_SENTENCES.find((entry) => entry.match.test(sentence));
}

function loadAcceptedOldLines(reader) {
  const text = reader.read("docs/GATES-notes.md") ?? "";
  const accepted = new Set();
  for (const line of splitLines(text)) {
    let currentFile = null;
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const span = match[1].trim();
      const full = span.match(/^((?:docs\/)?[A-Za-z0-9_./-]+\.md):(\d+)$/);
      if (full) {
        currentFile = full[1];
        accepted.add(`${currentFile}:${full[2]}`);
        continue;
      }
      const continued = span.match(/^:(\d+)$/);
      if (continued && currentFile) accepted.add(`${currentFile}:${continued[1]}`);
    }
  }
  return accepted;
}

function checkForbiddenSentences(file, line, lineNo, fail) {
  for (const sentence of sentenceRanges(line)) {
    const text = sentence.text;
    if (isAllowedSentence(text)) continue;
    for (const match of text.matchAll(/\bproduction[- ]ready\b/gi)) {
      if (!/\b(?:not|no)\b/i.test(text)) {
        fail(file, lineNo, `uses "${match[0]}" without "not" or "no" in the same sentence`);
      }
    }
    if (/\baudited\b/i.test(text)) {
      if (!/\b(?:not|no)\b/i.test(text)) {
        fail(file, lineNo, `uses "audited" without "not" or "no" in the same sentence`);
      }
    }
    if (/\bguaranteed\b/i.test(text) && !deniesGuarantee(text) && !isAllowedSentence(text)) {
      fail(file, lineNo, `uses a forbidden guarantee word ("guaranteed")`);
    }
    if (/\brisk[ -]?free\b/i.test(text)) {
      fail(file, lineNo, `uses a forbidden risk-free claim`);
    }
    const negated = /\b(?:not|no|never|without|cannot)\b/i.test(text);
    const exclusivity =
      /\b(?:the\s+)?(?:first|only)\s+(?:and\s+only\s+)?(?:covered[- ]loan\s+)?(?:market|protocol|project|fork|platform|lender|lending\s+market|design|product|solution)\b/i.test(
        text,
      ) ||
      /\b(?:is|are|was|were)\s+the\s+(?:first|only)\s+(?:to|that|which|market|protocol|project|fork|platform|design)\b/i.test(
        text,
      ) ||
      /\b(?:first|only)\s+(?:competitor|rival|among\s+(?:competitors|rivals|projects|protocols))\b/i.test(
        text,
      ) ||
      /\bonly\s+Perihelion\b|\bPerihelion\s+is\s+the\s+(?:first|only)\b/i.test(text);
    if (exclusivity && !negated) {
      fail(file, lineNo, `claims a first or only position about competitors`);
    }
    const participant =
      /\b(?:issuer|buyer|lender|borrower|partner)s?\b/i.test(text) &&
      /\b(?:joined|signed\s+up|onboarded|has\s+joined|have\s+joined|is\s+participating|are\s+participating)\b/i.test(
        text,
      );
    const strongParticipant =
      /\b(?:real|outside|regulated|actual)\s+(?:issuer|buyer|lender|borrower|partner)s?\b/i.test(text) &&
      /\b(?:joined|signed\s+up|onboarded|committed|participating)\b/i.test(text);
    if ((participant || strongParticipant) && !/\b(?:no|not|never|none|zero)\b/i.test(text)) {
      fail(file, lineNo, `claims a real issuer, buyer or lender has joined`);
    }
  }
}

function checkMarketFigures(file, line, lineNo, fail, isTableRow) {
  if (!/^\s*[|#`-]/m.test(line) && /^\s*$/.test(line)) return;
  if (/^\s*#/.test(line)) return;
  if (/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(line)) return;
  if ("docs/market.md" !== file) return;
  if (!isMarketFigure(line)) return;
  if (file === "docs/market.md" && /\blocal\s+(?:experiment|demo|test)|demo\b/i.test(line) && !/\b(?:market|Stellar|fund|RWA|Blend)\b/i.test(line)) return;
  if (!hasDate(line)) {
    fail(file, lineNo, `market figure has no date in the same ${isTableRow ? "row" : "paragraph"}`);
  }
  if (!hasSource(line)) {
    fail(file, lineNo, `market figure has no source in the same ${isTableRow ? "row" : "paragraph"}`);
  }
}

function checkWasmMentions(file, line, lineNo, wasm, hashCellIndex, fail) {
  const lower = line.toLowerCase();
  const cells = line.includes("|")
    ? line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|")
    : [];
  const hashText = hashCellIndex >= 0 && cells[hashCellIndex] ? cells[hashCellIndex] : line;
  for (const match of hashText.matchAll(/\b[0-9a-f]{64}\b/gi)) {
    const prefix = hashText.slice(Math.max(0, match.index - 90), match.index).toLowerCase();
    const lastWasm = Math.max(
      prefix.lastIndexOf("wasm"),
      prefix.lastIndexOf("fixture"),
      prefix.lastIndexOf("sha-256"),
      prefix.lastIndexOf("sha256"),
      prefix.lastIndexOf(" hash"),
    );
    const lastTx = prefix.lastIndexOf("tx ");
    const isWasmContext =
      hashCellIndex >= 0 ||
      (lastWasm >= 0 && lastWasm > lastTx) ||
      /\.wasm\b/.test(hashText);
    if (!isWasmContext) continue;
    const hash = match[0].toLowerCase();
    if (!wasm.allowed.has(hash)) {
      fail(file, lineNo, `wasm or hash value ${match[0]} does not match deployments/release.json or any wasm file`);
      continue;
    }
    const currentFixture = /\bcurrent\b/i.test(line) && !/\bhistorical\b|\bdeployed\b/i.test(line);
    const nearbyPath = line.match(/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.wasm\b/)?.[0];
    if (currentFixture && nearbyPath && wasm.fileHashes.has(nearbyPath)) {
      const expected = wasm.fileHashes.get(nearbyPath);
      if (hash !== expected) {
        fail(file, lineNo, `hash ${match[0]} does not match file ${nearbyPath} (${expected})`);
      }
    }
  }
  if (/\bwasm\b|\.wasm\b|\bfixture\b|\bcontract size\b/i.test(lower)) {
    for (const match of line.matchAll(/(\d[\d,]*)\s*(bytes?|KiB|KB)\b/gi)) {
      const amount = Number(match[1].replace(/,/g, ""));
      const unit = match[2].toLowerCase();
      const wasmName = line.match(/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.wasm\b/)?.[0];
      if (!wasmName || !wasm.fileSizes.has(wasmName)) continue;
      const actual = wasm.fileSizes.get(wasmName);
      const stated = unit.startsWith("byte") ? amount : amount * 1024;
      const ok = unit.startsWith("byte")
        ? stated === actual
        : [Math.floor(actual / 1024), Math.round(actual / 1024), Math.ceil(actual / 1024)].includes(amount);
      if (!ok) {
        fail(file, lineNo, `size ${match[0]} does not match file ${wasmName} (${actual} bytes)`);
      }
    }
  }
}

export async function checkDocs(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const fileOverrides = options.files ?? {};
  const reader = makeReader(repoRoot, fileOverrides);
  const failures = [];
  const acceptedFindings = [];
  const acceptedOldLines = loadAcceptedOldLines(reader);
  const seen = new Set();
  const fail = (file, line, message) => {
    const entry = `${file}${line ? `:${line}` : ""}: ${message}`;
    if (seen.has(entry)) return;
    seen.add(entry);
    if (
      (file === "docs/GATES.md" || /^docs\/testnet\/gate-[a-z]+\.md$/.test(file)) &&
      acceptedOldLines.has(`${file}:${line}`)
    ) {
      acceptedFindings.push(entry);
      return;
    }
    failures.push(entry);
  };
  const docs = listDocs(repoRoot, reader, fileOverrides);
  const evidenceMap = buildEvidenceMap(repoRoot, reader, {
    freshEvidenceDir: options.freshEvidenceDir ?? null,
    files: fileOverrides,
  });
  const testData = loadSourceTestData(repoRoot, reader, fileOverrides);
  const makeTargets = loadMakeTargets(repoRoot, reader);
  const repoOptions = loadRepoScriptOptions(repoRoot);
  const wasm = getWasmFacts(repoRoot, reader);
  const loanEvidence = readLoanEvidence(reader);
  const anchorCache = new Map();
  const allFullFiles = walkFiles(repoRoot, ".");
  const basenames = new Set(allFullFiles.map((rel) => path.basename(rel)));
  for (const key of Object.keys(fileOverrides)) basenames.add(path.basename(key));

  if (loanEvidence.error) {
    fail("deployments/loan-evidence.json", 1, `not valid JSON (${loanEvidence.error})`);
  }

  // Validate the release manifest against the actual fixture files too.
  for (const [name, entry] of Object.entries(wasm.release.templates ?? {})) {
    if (!entry?.fixture) continue;
    const full = path.join(repoRoot, entry.fixture);
    if (!existsSync(full)) {
      fail("deployments/release.json", 1, `template ${name} fixture ${entry.fixture} is missing`);
      continue;
    }
    const actual = sha256File(full);
    if (actual !== entry.sha256) {
      fail(
        "deployments/release.json",
        1,
        `template ${name} sha256 ${entry.sha256} does not match file ${entry.fixture} (${actual})`,
      );
    }
  }

  // Source counts for per-file and crate checks.
  const cargoTestPackages = new Map();
  for (const rel of [
    ...walkFiles(repoRoot, "contracts").filter((f) => f.endsWith("Cargo.toml")),
    ...walkFiles(repoRoot, "gates").filter((f) => f.endsWith("Cargo.toml")),
    ...walkFiles(repoRoot, "sandbox-gates").filter((f) => f.endsWith("Cargo.toml")),
  ]) {
    const text = reader.read(rel);
    if (!text) continue;
    const pkg = text.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    if (pkg) {
      const dir = rel.replace(/\/Cargo\.toml$/, "");
      cargoTestPackages.set(pkg, dir);
    }
  }

  for (const file of docs) {
    const text = reader.read(file);
    if (text === null) continue;
    const lines = splitLines(text);
    let inFence = false;
    let tableHeaderCells = null;
    let tableHashColumn = -1;
    let lastHeading = "";
    const sectionTestHeading = () => /\btests?\b/i.test(lastHeading);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const lineNo = idx + 1;
      if (/^\s*(?:```|~~~)/.test(line)) {
        inFence = !inFence;
        tableHeaderCells = null;
        continue;
      }
      const isTableLine = /^\s*\|/.test(line);
      if (!inFence) {
        const heading = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
        if (heading) lastHeading = heading[2];
      }
      const isSeparator = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(line);
      if (isTableLine && !isSeparator && idx + 1 < lines.length) {
        const next = lines[idx + 1];
        if (/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(next)) {
          tableHeaderCells = line
            .split("|")
            .slice(1, -1)
            .map((c) => c.trim());
          tableHashColumn = tableHeaderCells.findIndex((c) => /sha-?256|wasm|artifact/i.test(c));
        }
      }
      if (!isTableLine && line.trim() !== "") {
        tableHeaderCells = null;
        tableHashColumn = -1;
      }
      const isTableRow = isTableLine && !isSeparator && tableHeaderCells !== null && !(idx + 1 < lines.length && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(lines[idx + 1]));

      // 1. Identifiers against recorded evidence.
      if (!inFence) {
        const sentences = sentenceRanges(line);
        for (const match of line.matchAll(/\b(?:[0-9a-fA-F]{64}|[CG][A-Z2-7]{55})\b/g)) {
          const raw = match[0];
          const key = /^[0-9a-fA-F]{64}$/.test(raw) ? raw.toLowerCase() : raw;
          const recorded = evidenceMap.get(key);
          const sentence = sentences.find((s) => match.index >= s.start && match.index < s.end)?.text ?? line;
          const textNets = detectNetworks(sentence);
          if (!recorded) {
            const kind = /^[0-9a-fA-F]{64}$/.test(raw)
              ? "transaction or wasm hash"
              : raw.startsWith("C")
                ? "contract address"
                : "account";
            fail(file, lineNo, `${kind} ${raw} is not in any recorded evidence file`);
          } else if (
            textNets.size > 0 &&
            !recorded.has("*") &&
            ![...textNets].some((n) => recorded.has(n))
          ) {
            fail(
              file,
              lineNo,
              `${key} is recorded on ${[...recorded].join("/")} but the text names ${[...textNets].join("/")}`,
            );
          }
        }
      }

      // 2. Links, anchors, named files, make targets, script options, test names.
      if (!inFence) {
        const masked = stripInlineCode(line);
        for (const match of masked.matchAll(/!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
          const target = match[2].trim();
          if (/^(?:https?:|mailto:|tel:|data:|\/\/)/i.test(target)) continue;
          const [rawPath, rawAnchor] = target.split("#");
          const pathPart = decodeURIComponent(rawPath);
          const anchor = rawAnchor ? decodeURIComponent(rawAnchor) : null;
          let targetFile;
          if (!pathPart) targetFile = file;
          else {
            const combined = path.posix.normalize(
              path.posix.join(path.posix.dirname(file), pathPart),
            );
            targetFile = combined.startsWith("..") ? combined : combined.replace(/^\.\//, "");
          }
          let exists = false;
          if (!pathPart) exists = true;
          else if (targetFile.startsWith("..")) exists = existsSync(path.resolve(repoRoot, path.posix.dirname(file), pathPart));
          else exists = reader.exists(targetFile) || reader.isDir(targetFile);
          if (!exists) {
            fail(file, lineNo, `relative link ${target} does not exist`);
            continue;
          }
          if (anchor && targetFile.endsWith(".md") && !targetFile.startsWith("..")) {
            if (!anchorCache.has(targetFile)) anchorCache.set(targetFile, getAnchors(reader, targetFile));
            const anchors = anchorCache.get(targetFile);
            const normalized = anchor.toLowerCase();
            if (!anchors.has(normalized)) {
              fail(file, lineNo, `heading link ${target} does not match a heading in ${targetFile}`);
            }
          }
        }
        for (const match of masked.matchAll(/<img\b[^>]*\ssrc="([^"]+)"/g)) {
          const target = match[1];
          if (/^(?:https?:|data:|\/\/)/i.test(target)) continue;
          const pictureFile = path.posix.normalize(path.posix.join(path.posix.dirname(file), target));
          if (!reader.exists(pictureFile)) fail(file, lineNo, `picture ${target} does not exist`);
        }
        for (const match of line.matchAll(/\[`(\w+)`\]\(([^)\s#]+)#L(\d+)\)/g)) {
          const [, name, link, number] = match;
          const source = reader.read(path.posix.join(path.posix.dirname(file), link));
          if (source === null) continue;
          if (!new RegExp(`\\b${name}\\b`).test(splitLines(source)[Number(number) - 1] ?? "")) {
            fail(file, lineNo, `line link ${link}#L${number} does not show ${name}`);
          }
        }
      }
      if (!inFence) {
        for (const match of line.matchAll(/`([^`\n]+)`/g)) {
          const span = match[1].trim();
          if (!span || /https?:\/\/|@/.test(span)) continue;
          if (/[*<>?$]/.test(span) || span.includes("...")) {
            // Placeholders and shell variables are not fixed repository names.
          } else {
            const tokens = [];
            if (/^[A-Za-z0-9_./:-]+$/.test(span)) tokens.push(span);
            else {
              for (const t of span.matchAll(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+(?::\d+(?:-\d+)?)?/g)) {
                tokens.push(t[0]);
              }
            }
            for (let token of tokens) {
              token = token.replace(/:\d+(?:-\d+)?$/, "");
              if (!token || token.includes("://") || token.startsWith(".") || /^v\d/.test(token)) continue;
              const hasSlash = token.includes("/");
              const extension = token.match(/\.([A-Za-z0-9]+)$/)?.[1]?.toLowerCase();
              const isRoot = ROOT_FILES.has(token);
              if (!hasSlash && !isRoot) {
                if (!extension || !["rs", "md", "json", "sh", "py", "mjs", "js", "ts", "tsx", "wasm", "toml", "lock", "txt", "env", "txs", "log", "jsonl"].includes(extension)) continue;
              }
              if (/[*<>?]/.test(token) || token.startsWith("/")) continue;
              let rel = token.replace(/^\.\//, "");
              if (token.startsWith("../") || token.startsWith("./")) {
                rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), token));
              }
              const first = rel.split("/")[0];
              if (hasSlash && !token.startsWith("..") && !REPO_TOP_DIRS.has(first)) continue;
              if (GENERATED_PATH_PATTERNS.some((re) => re.test(rel))) continue;
              const context = line;
              if (/\bgitignored\b/i.test(context)) continue;
              if (
                /\b(?:absent|not kept|does not exist|not in this repository|not in the repository|lives in)\b/i.test(
                  context,
                ) &&
                !/\b(?:is recorded|are recorded|deployed|gate \(f\))\b/i.test(context)
              ) {
                continue;
              }
              if (
                /\b(?:writes?|written|produces?|creates?|generates?)\b/i.test(context) &&
                !/\b(?:write-only|written record)\b/i.test(context)
              ) {
                continue;
              }
              let exists;
              if (hasSlash) {
                exists = token.startsWith("..")
                  ? existsSync(path.resolve(repoRoot, path.posix.dirname(file), token))
                  : reader.exists(rel) || reader.isDir(rel);
              } else {
                exists = ROOT_FILES.has(rel) || basenames.has(rel);
              }
              if (!exists) {
                fail(file, lineNo, `named file ${token} does not exist`);
              }
            }
          }
          for (const m of span.matchAll(/\bmake\s+([a-z][a-z0-9_.-]*)/g)) {
            if (!makeTargets.has(m[1])) {
              fail(file, lineNo, `make target ${m[1]} does not exist`);
            }
          }
        }
      }
      if (inFence) {
        const command = line.trim().replace(/^\$\s*/, "");
        if (/^(?:[A-Z_]+=\S+\s+)*make\s+([a-z][a-z0-9_.-]*)/.test(command)) {
          const target = command.match(/^(?:[A-Z_]+=\S+\s+)*make\s+([a-z][a-z0-9_.-]*)/)[1];
          if (!makeTargets.has(target)) {
            fail(file, lineNo, `make target ${target} does not exist`);
          }
        }
      }
      {
        const optionLine = inFence ? stripInlineCode(line) : line;
        for (const match of optionLine.matchAll(/(?<![A-Za-z0-9_-])(--[A-Za-z][A-Za-z0-9_-]+)/g)) {
          const option = match[1];
          const trimmed = option.replace(/[.,;)]+$/, "");
          if (!repoOptions.has(trimmed) && !EXTERNAL_OPTIONS.has(trimmed)) {
            fail(file, lineNo, `script option ${trimmed} does not exist`);
          }
        }
      }

      // Test names in test columns of tables.
      if (!inFence && isTableLine && tableHeaderCells) {
        const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
        if (cells.length === tableHeaderCells.length) {
          for (let c = 0; c < tableHeaderCells.length; c += 1) {
            if (!/\btest\b/i.test(tableHeaderCells[c])) continue;
            const isTitleColumn = /^test name$/i.test(tableHeaderCells[c].trim());
            const cell = cells[c] ?? "";
            for (const match of cell.matchAll(/`([^`]+)`/g)) {
              for (const part of match[1].split(";").map((s) => s.trim()).filter(Boolean)) {
                if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(part)) {
                  if (!testData.testNames.has(part) && !testData.sourceText.includes(part)) {
                    fail(file, lineNo, `test name ${part} does not exist`);
                  }
                } else if (isTitleColumn && /^[A-Za-z][^.]* [^.]*$/.test(part) && !/[()=<>]/.test(part)) {
                  if (!testData.jsTitles.has(part)) {
                    fail(file, lineNo, `test name ${part} does not exist`);
                  }
                }
              }
            }
          }
        }
      }
      if (!inFence && !isTableLine) {
        const testContext = /\btests?\b/i.test(line) || sectionTestHeading();
        if (testContext) {
          for (const match of line.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+){2,})`/g)) {
            const token = match[1];
            if (testData.testNames.has(token)) continue;
            if (testData.sourceText.includes(token)) continue;
            const inEvidence = [...evidenceMap.keys()].some((k) => k.includes(token));
            if (inEvidence) continue;
            fail(file, lineNo, `test name ${token} does not exist`);
          }
        }
      }

      // 3. Test counts.
      if (!inFence) {
        const countLine = line;
        const consumed = [];
        const scopeFor = (token) => {
          let clean = token.replace(/`/g, "").replace(/:\d+(?:-\d+)?$/, "").replace(/^\.\.\//, "");
          if (clean === "gates/" || clean === "gates/src/" || clean === "gates/src") {
            return { expected: testData.totalGates, name: "gates" };
          }
          if (clean === "contracts/" || clean === "contracts") {
            return { expected: testData.totalContracts, name: "contracts" };
          }
          const rel = path.posix.normalize(clean);
          if (testData.byFile.has(rel)) return { expected: testData.byFile.get(rel), name: rel };
          if (testData.byCrate.has(rel)) return { expected: testData.byCrate.get(rel), name: rel };
          if (testData.byPackage.has(clean)) return { expected: testData.byPackage.get(clean), name: clean };
          if (cargoTestPackages.has(clean)) {
            const dir = cargoTestPackages.get(clean);
            if (testData.byCrate.has(dir)) return { expected: testData.byCrate.get(dir), name: clean };
          }
          for (const [file, count] of testData.byFile) {
            if (path.posix.basename(file) === clean) return { expected: count, name: file };
          }
          for (const [crate, count] of testData.byCrate) {
            if (path.posix.basename(crate) === clean) return { expected: count, name: crate };
          }
          return null;
        };
        const sentenceAt = (index) => {
          const range = sentenceRanges(countLine).find((s) => index >= s.start && index < s.end);
          return (range?.text ?? countLine).trim();
        };
        const record = (start, end, stated, scope) => {
          consumed.push([start, end]);
          if (stated !== scope.expected) {
            fail(
              file,
              lineNo,
              `test count ${stated} for ${scope.name} differs from source (${scope.expected}); change the sentence: "${sentenceAt(start)}"`,
            );
          }
        };
        const parseParenCount = (content) => {
          const decompose = content.match(/^\s*(\d+)\s+unit(?:\s+tests?)?\s+plus\s+(\d+)\s+property/i);
          if (decompose) return Number(decompose[1]) + Number(decompose[2]);
          const lead = content.match(/^\s*(\d+)\b/);
          if (lead) return Number(lead[1]);
          if (/tests?|total/i.test(content)) {
            const later = content.match(/\b(\d+)\b/);
            if (later) return Number(later[1]);
          }
          return null;
        };

        // cargo test -p <pkg> (N tests)
        for (const m of countLine.matchAll(/cargo\s+test\b[^\n]{0,100}?-p\s+([a-z][a-z0-9-]*)[^\n]{0,70}?\((\d+)\s+tests?\)/g)) {
          const pkg = m[1];
          const expected = testData.byPackage.get(pkg) ?? testData.byCrate.get(cargoTestPackages.get(pkg) ?? "");
          if (expected !== undefined) {
            record(m.index, m.index + m[0].length, Number(m[2]), { expected, name: pkg });
          }
        }
        // `path` tests (N) or `path` (N tests) or `path` (unit tests, N total)
        for (const m of countLine.matchAll(/`([^`]+)`\s*(?:tests?\s*)?\(([^)]*?)\)/g)) {
          if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
          const scope = scopeFor(m[1]);
          if (!scope) continue;
          const num = parseParenCount(m[2]);
          if (num === null) continue;
          record(m.index, m.index + m[0].length, num, scope);
        }
        // Markdown link to a directory or file followed by "(N tests)".
        for (const m of countLine.matchAll(/\]\(([^)]+)\)\s*\(([^)]*?)\)/g)) {
          if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
          const scope = scopeFor(m[1]);
          if (!scope) continue;
          const num = parseParenCount(m[2]);
          if (num === null) continue;
          record(m.index, m.index + m[0].length, num, scope);
        }
        // N-test suite.
        for (const m of countLine.matchAll(/(\d+)-test\s+(?:gate\s+)?suite\b/gi)) {
          if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
          record(m.index, m.index + m[0].length, Number(m[1]), { expected: testData.totalGates, name: "gates" });
        }
        // N ... tests immediately in `path` (skip if the path has its own per-file count after it)
        for (const m of countLine.matchAll(/(\d+)\s+(?:[A-Za-z0-9-]+\s+){0,5}tests?\s+(?:are\s+|live\s+|is\s+)?in\s+`([^`]+)`/gi)) {
          if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
          const after = countLine.slice(m.index + m[0].length);
          if (/^\s*\(\s*\d+/.test(after)) continue;
          const scope = scopeFor(m[2]);
          if (!scope) continue;
          record(m.index, m.index + m[0].length, Number(m[1]), scope);
        }
        // N ... tests ... (`path`)
        for (const m of countLine.matchAll(/(\d+)\s+(?:[A-Za-z0-9-]+\s+){0,5}tests?\b[^.;\n]{0,60}?\(`([^`]+)`\)/gi)) {
          if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
          const scope = scopeFor(m[2]);
          if (!scope) continue;
          record(m.index, m.index + m[0].length, Number(m[1]), scope);
        }
        // `path` ... N tests (tree layout basename)
        for (const m of countLine.matchAll(/\b([A-Za-z0-9_.-]+\.rs)\s+(\d+)\s+[^.;\n]{0,45}?tests?\b/gi)) {
          if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
          const scope = scopeFor(m[1]);
          if (!scope) continue;
          record(m.index, m.index + m[0].length, Number(m[2]), scope);
        }
        // "N unit tests plus M property tests" decomposition
        for (const m of countLine.matchAll(/(\d+)\s+unit\s+tests?\s+plus\s+(\d+)\s+property\s+tests?/gi)) {
          if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
          const after = countLine.slice(m.index + m[0].length);
          const pathMatch = after.match(/in\s+`([^`]+)`/);
          if (!pathMatch) continue;
          const scope = scopeFor(pathMatch[1]);
          if (!scope) continue;
          record(m.index, m.index + m[0].length, Number(m[1]) + Number(m[2]), scope);
        }
        // Property plus deterministic word counts.
        const numberWordRe = "(no|zero|one|two|three|four|five|six|seven|eight|nine|ten|\\d+)";
        for (const m of countLine.matchAll(new RegExp(`${numberWordRe}\\s+property\\s+tests?\\s+plus\\s+${numberWordRe}\\s+deterministic\\s+cases?\\s+in\\s+\`([^\`]+)\``, "gi"))) {
          if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
          const scope = scopeFor(m[3]);
          if (!scope) continue;
          record(m.index, m.index + m[0].length, parseNumberWord(m[1]) + parseNumberWord(m[2]), scope);
        }
        // Totals without a path.
        for (const m of countLine.matchAll(/(\d+)\s+gate\s+tests?\b/gi)) {
          if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
          record(m.index, m.index + m[0].length, Number(m[1]), { expected: testData.totalGates, name: "gates" });
        }
        for (const m of countLine.matchAll(/(\d+)\s+contract(?:\s+unit)?\s+tests?\b/gi)) {
          if (consumed.some(([s, e]) => m.index >= s && m.index < e)) continue;
          record(m.index, m.index + m[0].length, Number(m[1]), { expected: testData.totalContracts, name: "contracts" });
        }
        if (/\b(?:web|keeper)\b[^.\n]{0,40}\b\d+\s+(?:[a-z]+\s+)?tests?\b|\b\d+\s+(?:web|keeper|vitest)\s+tests?\b/i.test(countLine)) {
          fail(file, lineNo, `web or keeper test count is written down; it must not be`);
        }
      }

      // Forbidden wording.
      if (!inFence) checkForbiddenSentences(file, line, lineNo, fail);

      // Wasm hashes and sizes.
      if (!inFence) checkWasmMentions(file, line, lineNo, wasm, isTableRow ? tableHashColumn : -1, fail);

      // Market figures.
      if (!inFence && file === "docs/market.md") {
        checkMarketFigures(file, line, lineNo, fail, isTableRow);
      }

      // Covered and paid loan claims.
      if (!inFence) {
        for (const claim of extractLoanClaims(line)) {
          const expected = loanEvidence[claim.kind];
          if (claim.count !== expected) {
            fail(
              file,
              lineNo,
              `${claim.kind} loan count ${claim.count} differs from deployments/loan-evidence.json (${expected})`,
            );
          }
        }
      }
    }
  }

  let onlineChecked = 0;
  if (options.online) {
    const txs = new Set();
    for (const rel of ["scripts/testnet/gate_a.txs", "scripts/testnet/gate_f.txs", "scripts/testnet/gate_ctl.txs"]) {
      const text = reader.read(rel);
      if (!text) continue;
      for (const line of splitLines(text)) {
        const hash = line.match(/\b[0-9a-f]{64}\b/i)?.[0];
        if (hash) txs.add(hash.toLowerCase());
      }
    }
    for (const rel of ["docs/testnet/gate-a.md", "docs/testnet/gate-f.md", "docs/testnet/gate-ctl.md"]) {
      const text = reader.read(rel);
      if (!text) continue;
      for (const match of text.matchAll(/\btx\s+`?([0-9a-f]{64})`?/gi)) {
        txs.add(match[1].toLowerCase());
      }
    }
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const horizonUrl = (options.horizonUrl ?? HORIZON_TESTNET).replace(/\/$/, "");
    const hashes = [...txs].sort();
    onlineChecked = hashes.length;
    let next = 0;
    const workers = Array.from({ length: Math.min(8, hashes.length) }, async () => {
      while (next < hashes.length) {
        const hash = hashes[next];
        next += 1;
        const url = `${horizonUrl}/transactions/${hash}`;
        try {
          const response = await fetchImpl(url, {
            headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
            signal: AbortSignal.timeout(20000),
          });
          if (response.status === 404) {
            fail("online", 0, `transaction ${hash} is missing on Horizon (404)`);
            continue;
          }
          if (!response.ok) {
            fail("online", 0, `transaction ${hash} lookup failed with HTTP ${response.status}`);
            continue;
          }
          const data = await response.json();
          if (data?.successful !== true) {
            fail("online", 0, `transaction ${hash} failed on Horizon (successful=${String(data?.successful)})`);
          }
        } catch (error) {
          fail(
            "online",
            0,
            `transaction ${hash} lookup failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    });
    await Promise.all(workers);
  }

  return {
    filesChecked: docs.length,
    onlineChecked,
    failures,
    accepted: acceptedFindings,
    acceptedOldLines: [...acceptedOldLines].sort(),
  };
}

export function formatFailureLines(failures, { maxPerFile = 20 } = {}) {
  const groups = new Map();
  for (const line of failures) {
    const file = line.match(/^([^:]+):/)?.[1] ?? "";
    if (!groups.has(file)) groups.set(file, []);
    groups.get(file).push(line);
  }
  const out = [];
  for (const [file, lines] of groups) {
    out.push(...lines.slice(0, maxPerFile));
    if (lines.length > maxPerFile) {
      out.push(`${file}: and ${lines.length - maxPerFile} more`);
    }
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  let online = false;
  for (const arg of args) {
    if (arg === "--online") online = true;
    else {
      console.error(`Usage: node scripts/release/check-docs.mjs [--online] (unknown argument: ${arg})`);
      process.exit(2);
    }
  }
  const result = await checkDocs({ online });
  if (result.failures.length > 0) {
    for (const line of formatFailureLines(result.failures)) console.error(line);
    process.exit(1);
  }
  console.log(
    `OK docs: ${result.filesChecked} files checked${online ? `, ${result.onlineChecked} testnet transactions verified online` : ""}`,
  );
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  await main();
}
