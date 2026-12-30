#!/usr/bin/env node
// Read-only release check for the built Perihelion site.
// Usage: node scripts/release/check-site.mjs <base-url>
// Node built-ins only. It never writes files and never contacts any origin
// other than the base URL.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const README_PATH = fileURLToPath(new URL("../../web/README.md", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

// Recorded testnet evidence lives in the repository, not in the built site.
// The checker reads it at check time so a hash shown on the site is accepted
// only when it matches a served record or one of these recorded files.
export function readRecordedEvidenceText(repoRoot = REPO_ROOT) {
  const parts = [];
  for (const [dir, extension] of [
    ["scripts/testnet", ".txs"],
    ["docs/testnet", ".md"],
  ]) {
    const fullDir = path.join(repoRoot, dir);
    let names = [];
    try {
      names = readdirSync(fullDir);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!name.endsWith(extension)) continue;
      parts.push(readFileSync(path.join(fullDir, name), "utf8"));
    }
  }
  return parts.join("\n");
}

// The build also writes loans into the app from these run records, see
// readRunLoans in web/vite.config.ts. Only testnet records count.
function readRunRecordsText(repoRoot) {
  const parts = [];
  for (const dir of ["deployments/runs", "deployments/runs-fresh"]) {
    const fullDir = path.join(repoRoot, dir);
    for (const name of existsSync(fullDir) ? readdirSync(fullDir).sort() : []) {
      for (const file of ["run.json", "repay.json"]) {
        const full = path.join(fullDir, name, file);
        if (!existsSync(full)) continue;
        const text = readFileSync(full, "utf8");
        if (JSON.parse(text).network === "testnet") parts.push(text);
      }
    }
  }
  return parts.join("\n");
}

// The app also shows the working-cash markets and their loans from these
// committed records, the same ones check-docs.mjs reads. Only testnet records
// count: a market file names its network under markets, a loans file at the top.
const WORKING_RECORDS = [
  "working.json",
  "working-loans.json",
  "working-3.json",
  "working-3-loans.json",
  "working-4.json",
  "working-4-loans.json",
];

function readWorkingRecordsText(repoRoot) {
  const parts = [];
  for (const name of WORKING_RECORDS) {
    const full = path.join(repoRoot, "deployments", name);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, "utf8");
    const parsed = JSON.parse(text);
    const markets =
      parsed && typeof parsed.markets === "object" && !Array.isArray(parsed.markets)
        ? Object.values(parsed.markets)
        : [];
    const isTestnet =
      parsed?.network === "testnet" ||
      (markets.length > 0 && markets.every((entry) => entry?.network === "testnet"));
    if (isTestnet) parts.push(text);
  }
  return parts.join("\n");
}

// The built routes and their titles come from web/src/routes.ts.
export const ROUTES = [
  ["/", "Covered loans on Stellar testnet · Perihelion"],
  ["/how-it-works", "A covered loan · Perihelion"],
  ["/security", "Security · Perihelion"],
  ["/economics", "Buyer economics · Perihelion"],
  ["/market", "The market for covered loans · Perihelion"],
  ["/docs", "Developer docs · Perihelion"],
  ["/status", "Testnet status · Perihelion"],
  ["/app", "Loan console · Perihelion"],
];

// Two public values that are not deployments of ours. web/src/feed/reference.ts
// uses them to read a reference price: Chainlink's data feed proxy on Stellar
// testnet, and its feed id for "USPC NAV". Only these exact values are allowed.
export const CHAINLINK_PROXY = "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4";
export const USPC_NAV_FEED_ID = "016e06407e000332000000000000000000000000000000000000000000000000";

// Built only with the sandbox's public market file.
export const SANDBOX_ROUTE = ["/try", "Try to stop a loan · Perihelion"];
// With that file /app is the borrow page, without it the console.
export const SANDBOX_APP_TITLE = "Try a loan that survives a take-back · Perihelion";

export const NOT_FOUND_TITLE = "Page not found · Perihelion";

export const OUTDATED_PHRASES = [
  "five-minute verification guide",
  "five-minute check",
  "212 gate tests",
  "87 contract unit tests",
  "two internal reviews",
  "two internal security reviews",
  "not a realized cash loss",
  "not realized cash losses",
  "read-only preview",
  "$97.2M",
  "$97.23M",
  "$4.92 billion",
  "$4.92B",
  // DefiLlama's own record for Blend v2 on 24 Dec 2026 is about $90.9 million.
  "$106.1 million",
  "$106.1M",
  // A classic XAUM asset of another firm, once listed as Matrixdock's XAUm.
  "GC2JDS2F",
  "OZ272IXAUM",
  "xaum.stellarmaster.com",
];

// A page must not say a covered loan ran on testnet unless a verified
// evidence file is served at /deployments/evidence.json.
export const COVERED_LOAN_CLAIM_PATTERNS = [
  /\bcovered\s+loans?\s+(?:has|have)\s+run\s+on\s+(?:public\s+)?(?:Stellar\s+)?testnet\b/i,
  /\bcovered\s+loans?\s+ran\s+on\s+(?:public\s+)?(?:Stellar\s+)?testnet\b/i,
  /\bfour\s+covered\s+loans\s+(?:ran|have\s+run)\b/i,
  /\bone\s+repaid,\s+one\s+liquidated,\s+one\s+frozen\b/i,
];

export const FORBIDDEN_PATHS = [
  "/_headers",
  "/_redirects",
  "/deployments/local.json",
  "/deployments/local-demo.json",
  "/deployments/evidence.local.json",
  "/deployments/evidence-local.json",
  "/deployments/local-evidence.json",
  "/local.json",
];

const DEPLOYMENT_RECORD_PATHS = [
  "/deployments/testnet.json",
  "/deployments/title-history.json",
  "/deployments/evidence.json",
  "/deployments/loan-evidence.json",
  "/deployments/earn-loans.json",
  "/deployments/sandbox.json",
  "/deployments/open.json",
];

const SECURITY_HEADER_NAMES = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
  "permissions-policy",
  "strict-transport-security",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
  "cross-origin-embedder-policy",
]);

export function readExpectedSecurityHeaders(readmePath = README_PATH) {
  const text = readFileSync(readmePath, "utf8");
  const expected = new Map();
  const blocks = text.matchAll(/```[^\n]*\r?\n([\s\S]*?)```/g);
  for (const block of blocks) {
    for (const rawLine of block[1].split(/\r?\n/)) {
      const line = rawLine.trim();
      const add = line.match(
        /^add_header\s+([A-Za-z][A-Za-z0-9-]*)\s+"([^"]+)"\s+always;/,
      );
      if (add) {
        const name = add[1];
        if (SECURITY_HEADER_NAMES.has(name.toLowerCase())) {
          expected.set(name.toLowerCase(), { name, value: add[2].trim() });
        }
        continue;
      }
      const direct = line.match(/^([A-Za-z][A-Za-z0-9-]*):\s+(.+)$/);
      if (direct && SECURITY_HEADER_NAMES.has(direct[1].toLowerCase())) {
        expected.set(direct[1].toLowerCase(), {
          name: direct[1],
          value: direct[2].trim(),
        });
      }
    }
  }
  return expected;
}

// A broken connection is not an answer from the site, so ask again before
// calling the page bad. An HTTP answer of any status is never repeated.
export async function requestUrl(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await requestOnce(url);
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 500));
    }
  }
}

function requestOnce(url, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      url,
      {
        method: "GET",
        // Node gives each address only 250 ms by default, too little on a slow line.
        autoSelectFamilyAttemptTimeout: 4000,
        headers: {
          "user-agent": "http-client/1.0",
          accept: "*/*",
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const headers = new Map();
          const raw = res.rawHeaders ?? [];
          for (let i = 0; i + 1 < raw.length; i += 2) {
            const key = raw[i].toLowerCase();
            const values = headers.get(key) ?? [];
            values.push(raw[i + 1]);
            headers.set(key, values);
          }
          const buffer = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers,
            body: buffer.toString("utf8"),
            buffer,
          });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end();
  });
}

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function extractTitle(html) {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? decodeEntities(match[1].trim()) : null;
}

function stripTags(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  );
}

function pathForRequest(urlPath) {
  const parsed = new URL(urlPath, "https://local.invalid");
  return parsed.pathname + parsed.search;
}

function isHtmlRouteAssetPath(pathname) {
  return (
    pathname.startsWith("/assets/") ||
    /\.(?:js|css|png|svg|woff2?|ttf|ico|txt|xml|json)$/i.test(pathname)
  );
}

function looksLikeJsOrCss(pathname) {
  return /\.(?:js|css)$/i.test(pathname.split("?")[0]);
}

function isNegatedMatch(text, index) {
  const prefix = text.slice(Math.max(0, index - 24), index).toLowerCase();
  return /(?:^|[^a-z])(?:no|not|never|zero|none)\s+(?:[a-z-]+\s+){0,2}$/.test(prefix);
}

function isConditionalBranch(text, index, length) {
  const before = text.slice(Math.max(0, index - 80), index);
  const after = text.slice(index + length, index + length + 80);
  const question = before.lastIndexOf("?");
  if (question < 0) return false;
  if (/[=<>!&|]\s*$/.test(before.slice(0, question + 1))) return false;
  return /:\s*[`"']/.test(after) || /[`"']\s*:/.test(after);
}

function collectHtmlRefs(html, pagePath) {
  const refs = [];
  for (const match of html.matchAll(
    /<([a-zA-Z0-9:-]+)\b[^>]*?\b(href|src|srcset)\s*=\s*("([^"]*)"|'([^']*)')/g,
  )) {
    const tag = match[1].toLowerCase();
    const attr = match[2].toLowerCase();
    const value = decodeEntities(match[4] ?? match[5] ?? "").trim();
    if (!value) continue;
    if (attr === "srcset") {
      for (const part of value.split(",")) {
        const candidate = part.trim().split(/\s+/)[0];
        if (candidate) refs.push({ tag, attr, value: candidate, pagePath });
      }
    } else {
      refs.push({ tag, attr, value, pagePath });
    }
  }
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/(?:property|name)\s*=\s*["'](?:og:(?:image|url)|twitter:image)["']/i.test(tag)) {
      continue;
    }
    const content = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i);
    if (content?.[1]) {
      refs.push({ tag: "meta", attr: "content", value: decodeEntities(content[1]), pagePath });
    }
  }
  return refs;
}

function pageOrigin(html) {
  const canonical = html.match(
    /<link\b[^>]*\brel\s*=\s*["']canonical["'][^>]*\bhref\s*=\s*["']([^"']+)["']/i,
  );
  const href = canonical?.[1];
  if (!href) return null;
  try {
    return new URL(href).origin;
  } catch {
    return null;
  }
}

export function hasVerifiedTestnetEvidence(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (parsed.network !== "testnet") return false;
  const loans = parsed.loans;
  if (!loans || typeof loans !== "object" || Array.isArray(loans)) return false;
  return ["A", "B"].some((name) => {
    const loan = loans[name];
    if (!loan || typeof loan !== "object" || Array.isArray(loan)) return false;
    if (loan.status !== "recorded" || loan.verified !== true) return false;
    return true;
  });
}

function isLocalRecord(parsed, text) {
  if (text.includes("Standalone Network ; February 2017")) return true;
  return Boolean(parsed && typeof parsed === "object" && parsed.network === "local");
}

export async function checkSite(baseUrl, options = {}) {
  const base = new URL(baseUrl);
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error(`base URL must be http or https, got ${baseUrl}`);
  }
  const baseHref = base.toString().replace(/\/$/, "");
  const cache = new Map();
  const failures = [];
  const fail = (message) => failures.push(message);
  const expectedHeaders = options.expectedHeaders ?? readExpectedSecurityHeaders();

  // One page without an answer already fails the release. Asking for the rest
  // on a dead line takes many minutes while the unchecked release is live.
  let lineDown = false;
  async function get(urlPath) {
    const url = new URL(urlPath, baseHref + "/");
    if (url.origin !== base.origin) {
      throw new Error(`refusing non-base origin ${url.origin}`);
    }
    const key = url.toString();
    if (cache.has(key)) return cache.get(key);
    let response;
    try {
      if (lineDown) throw new Error("not asked, an earlier page gave no answer");
      response = await requestUrl(url);
    } catch (error) {
      lineDown = true;
      response = {
        status: 0,
        headers: new Map(),
        body: "",
        buffer: Buffer.alloc(0),
        error: error instanceof Error ? error.message : String(error),
      };
    }
    cache.set(key, response);
    return response;
  }

  // Phase 1: built routes and their titles.
  const routeBodies = new Map();
  const titles = new Map();
  const routeResponses = [];
  const sandboxServed = (await get("/deployments/sandbox.json")).status === 200;
  const routes = sandboxServed
    ? [...ROUTES.map(([route, title]) => [route, route === "/app" ? SANDBOX_APP_TITLE : title]), SANDBOX_ROUTE]
    : ROUTES;
  if (!sandboxServed && (await get(SANDBOX_ROUTE[0])).status === 200) {
    fail(`route ${SANDBOX_ROUTE[0]}: served without /deployments/sandbox.json`);
  }
  for (const [routePath, expectedTitle] of routes) {
    const response = await get(routePath);
    routeResponses.push({ label: `route ${routePath}`, path: routePath, response });
    if (response.status !== 200) {
      fail(`route ${routePath}: expected 200, got ${response.status}${response.error ? ` (${response.error})` : ""}`);
      continue;
    }
    routeBodies.set(routePath, response.body);
    const title = extractTitle(response.body);
    titles.set(routePath, title);
    if (!title) {
      fail(`route ${routePath}: page has no <title>`);
    } else if (title !== expectedTitle) {
      fail(`route ${routePath}: expected title "${expectedTitle}", got "${title}"`);
    }
  }
  const seenTitles = new Map();
  for (const [routePath, title] of titles) {
    if (!title) continue;
    if (seenTitles.has(title)) {
      fail(`route ${routePath}: title "${title}" is shared with ${seenTitles.get(title)}`);
    } else {
      seenTitles.set(title, routePath);
    }
  }

  // Phase 2: unknown path must return a real 404 page.
  const unknownPath = "/__release_check_missing_page__";
  const notFound = await get(unknownPath);
  routeResponses.push({ label: `404 ${unknownPath}`, path: unknownPath, response: notFound, is404: true });
  if (notFound.status !== 404) {
    fail(`unknown path ${unknownPath}: expected 404, got ${notFound.status}`);
  }
  const notFoundTitle = extractTitle(notFound.body);
  if (!notFoundTitle || !/Page not found/i.test(notFoundTitle)) {
    fail(`unknown path ${unknownPath}: 404 response title is "${notFoundTitle ?? ""}", expected "${NOT_FOUND_TITLE}"`);
  }
  if (!/Page not found/i.test(notFound.body) && !/not-found/i.test(notFound.body)) {
    fail(`unknown path ${unknownPath}: 404 response does not contain the 404 page`);
  }

  // Phase 3: security headers on every 200 route and the 404 response.
  for (const { label, response } of routeResponses) {
    for (const [lowerName, { name, value }] of expectedHeaders) {
      const values = response.headers.get(lowerName) ?? [];
      if (values.length === 0) {
        fail(`security header ${name}: missing on ${label}`);
      } else if (values.length > 1) {
        fail(`security header ${name}: appears ${values.length} times on ${label}, expected once`);
      } else if (values[0].trim() !== value) {
        fail(`security header ${name}: on ${label} expected "${value}", got "${values[0]}"`);
      }
    }
  }

  // Phase 4: internal links and assets, with recursive JS/CSS asset discovery.
  const siteOrigin = routeBodies.size > 0 ? pageOrigin(routeBodies.values().next().value) : null;
  const internalRefs = new Map();
  const addRef = (source, value) => {
    if (!value) return;
    if (value.startsWith("#")) return;
    if (/^(?:mailto:|tel:|javascript:|data:)/i.test(value)) return;
    let internalPath;
    if (value.startsWith("/") && !value.startsWith("//")) {
      internalPath = pathForRequest(value);
    } else if (/^https?:\/\//i.test(value)) {
      let parsed;
      try {
        parsed = new URL(value);
      } catch {
        return;
      }
      if (parsed.origin === base.origin || (siteOrigin && parsed.origin === siteOrigin)) {
        internalPath = parsed.pathname + parsed.search;
      } else {
        return;
      }
    } else if (value.startsWith("//")) {
      return;
    } else {
      try {
        internalPath = pathForRequest(new URL(value, `https://local.invalid${source}`).href);
      } catch {
        return;
      }
    }
    const clean = internalPath.split("#")[0];
    if (!clean) return;
    const list = internalRefs.get(clean) ?? [];
    if (!list.includes(source)) list.push(source);
    internalRefs.set(clean, list);
  };

  for (const [routePath, html] of routeBodies) {
    for (const ref of collectHtmlRefs(html, routePath)) {
      addRef(`HTML ${routePath}`, ref.value);
    }
  }

  const assetQueue = new Set();
  const assetBodies = new Map();
  const addAsset = (assetPath) => {
    const clean = assetPath.split("?")[0];
    if (!clean.startsWith("/")) return;
    if (FORBIDDEN_PATHS.includes(clean)) return;
    if (!isHtmlRouteAssetPath(clean)) return;
    if (!assetQueue.has(clean)) assetQueue.add(clean);
  };

  for (const internalPath of internalRefs.keys()) {
    if (isHtmlRouteAssetPath(internalPath)) addAsset(internalPath);
  }

  while (assetQueue.size > 0) {
    const assetPath = assetQueue.values().next().value;
    assetQueue.delete(assetPath);
    if (assetBodies.has(assetPath)) continue;
    const response = await get(assetPath);
    if (response.status !== 200) {
      fail(`asset ${assetPath}: expected 200, got ${response.status}`);
      assetBodies.set(assetPath, "");
      continue;
    }
    assetBodies.set(assetPath, response.body);
    if (assetPath.endsWith(".js")) {
      for (const match of response.body.matchAll(
        /(["'`])((?:\.{1,2}\/|\/assets\/|assets\/)[A-Za-z0-9_./-]+\.(?:js|css))\1/g,
      )) {
        const raw = match[2];
        const resolved =
          raw.startsWith("assets/")
            ? `/${raw}`
            : raw.startsWith("/assets/")
              ? raw
              : new URL(raw, `https://local.invalid${assetPath}`).pathname;
        addAsset(resolved);
      }
      for (const match of response.body.matchAll(
        /(?:href|to|action)\s*:\s*(["'`])([^"'`]+)\1/g,
      )) {
        addRef(`JS ${assetPath}`, match[2]);
      }
      for (const match of response.body.matchAll(/fetch\(\s*(["'`])([^"'`]+)\1/g)) {
        addRef(`JS ${assetPath}`, match[2]);
      }
    }
    if (assetPath.endsWith(".css")) {
      for (const match of response.body.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
        addRef(`CSS ${assetPath}`, match[1].trim());
      }
    }
  }

  // Resolve every internal link and asset once.
  for (const [internalPath, sources] of internalRefs) {
    if (FORBIDDEN_PATHS.includes(internalPath.split("?")[0])) continue;
    const response = await get(internalPath);
    if (response.status !== 200) {
      fail(`internal link ${internalPath} from ${sources.join(", ")}: expected 200, got ${response.status}`);
    }
  }

  // Phase 5: forbidden files, local-network records and source maps.
  for (const forbidden of FORBIDDEN_PATHS) {
    const response = await get(forbidden);
    if (response.status !== 404) {
      fail(`forbidden file ${forbidden}: expected 404, got ${response.status}`);
    }
  }
  // Phase 4b: when a built dist directory is supplied, the public page,
  // deployment file, loan evidence, earning loans and practice markets must be byte for byte the
  // build's files.
  if (options.distDir) {
    const expectedFiles = [
      { urlPath: "/", file: "index.html" },
      { urlPath: "/deployments/testnet.json", file: "deployments/testnet.json" },
    ];
    for (const file of ["deployments/loan-evidence.json", "deployments/earn-loans.json", "deployments/sandbox.json", "deployments/open.json"]) {
      if (existsSync(path.join(options.distDir, file))) {
        expectedFiles.push({ urlPath: `/${file}`, file });
      }
    }
    for (const { urlPath, file } of expectedFiles) {
      const expected = readFileSync(path.join(options.distDir, file));
      const response = await get(urlPath);
      if (response.status !== 200) {
        fail(`public ${urlPath}: expected 200 to compare with build ${file}, got ${response.status}`);
        continue;
      }
      if (!response.buffer || Buffer.compare(response.buffer, expected) !== 0) {
        fail(`public ${urlPath} is not byte for byte the build file ${file}`);
      }
    }
  }

  const sourceMapPaths = new Set();
  for (const assetPath of assetBodies.keys()) {
    if (looksLikeJsOrCss(assetPath)) sourceMapPaths.add(`${assetPath.split("?")[0]}.map`);
  }
  for (const [assetPath, body] of assetBodies) {
    for (const match of body.matchAll(/sourceMappingURL=([^\s*]+)/g)) {
      const raw = match[1].trim();
      if (!raw || raw.startsWith("data:")) continue;
      const resolved =
        raw.startsWith("/")
          ? raw
          : new URL(raw, `https://local.invalid${assetPath}`).pathname;
      sourceMapPaths.add(resolved);
    }
  }
  for (const mapPath of sourceMapPaths) {
    const response = await get(mapPath);
    if (response.status !== 404) {
      fail(`source map ${mapPath}: expected 404, got ${response.status}`);
    }
  }

  const deploymentTexts = [];
  let evidenceParsed = null;
  let evidenceText = null;
  for (const recordPath of DEPLOYMENT_RECORD_PATHS) {
    const response = await get(recordPath);
    if (response.status === 404) continue;
    if (response.status !== 200) {
      fail(`deployment record ${recordPath}: expected 200 or 404, got ${response.status}`);
      continue;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      fail(`deployment record ${recordPath}: not valid JSON`);
      continue;
    }
    if (isLocalRecord(parsed, response.body)) {
      fail(`local-network record served at ${recordPath}`);
    }
    deploymentTexts.push(response.body);
    if (recordPath === "/deployments/evidence.json") {
      evidenceParsed = parsed;
      evidenceText = response.body;
    }
  }
  for (const extra of ["/deployments/local.json", "/deployments/local-demo.json"]) {
    const response = await get(extra);
    if (response.status === 200) {
      let parsed = null;
      try {
        parsed = JSON.parse(response.body);
      } catch {
        parsed = null;
      }
      if (isLocalRecord(parsed, response.body)) {
        fail(`local-network deployment served at ${extra}`);
      }
    }
  }
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const allowedCorpus = [
    ...deploymentTexts,
    readRunRecordsText(repoRoot),
    readWorkingRecordsText(repoRoot),
  ]
    .join("\n")
    .toLowerCase();
  const recordedEvidenceCorpus = readRecordedEvidenceText(repoRoot).toLowerCase();
  const allowedHashCorpus = `${allowedCorpus}\n${recordedEvidenceCorpus}`;
  const verifiedEvidence = hasVerifiedTestnetEvidence(evidenceParsed);

  // Phase 6: shown contract ids and transaction hashes must be backed by a
  // served deployment or evidence record.
  const textSources = [];
  for (const [routePath, html] of routeBodies) {
    textSources.push({ label: `HTML ${routePath}`, text: html, kind: "html" });
  }
  for (const [assetPath, body] of assetBodies) {
    textSources.push({ label: `asset ${assetPath}`, text: body, kind: "asset" });
  }
  if (evidenceText) {
    textSources.push({ label: "evidence /deployments/evidence.json", text: evidenceText, kind: "json" });
  }

  const contractLocations = new Map();
  const hashLocations = new Map();
  for (const source of textSources) {
    if (source.kind === "json") continue;
    for (const match of source.text.matchAll(/\bC[A-Z2-7]{55}\b/g)) {
      const token = match[0];
      if (token === CHAINLINK_PROXY) continue;
      if (allowedCorpus.includes(token.toLowerCase())) continue;
      const list = contractLocations.get(token) ?? [];
      if (!list.includes(source.label)) list.push(source.label);
      contractLocations.set(token, list);
    }
    for (const match of source.text.matchAll(/\b[0-9a-fA-F]{64}\b/g)) {
      const token = match[0].toLowerCase();
      if (token === USPC_NAV_FEED_ID) continue;
      if (allowedHashCorpus.includes(token)) continue;
      const before = source.text
        .slice(Math.max(0, (match.index ?? 0) - 60), match.index ?? 0)
        .toLowerCase();
      if (/(?:current\s+build|build\s+is|wasm\s+hash|compiled)/.test(before)) {
        continue;
      }
      const list = hashLocations.get(token) ?? [];
      if (!list.includes(source.label)) list.push(source.label);
      hashLocations.set(token, list);
    }
  }
  for (const [token, labels] of contractLocations) {
    fail(`contract id ${token} shown in ${labels.join(", ")} is not in any served deployment or evidence file`);
  }
  for (const [token, labels] of hashLocations) {
    fail(`transaction hash ${token} shown in ${labels.join(", ")} is not in any served deployment or evidence file or recorded testnet evidence`);
  }

  // Phase 7: testnet explorer links. Asset pages of real assets are on the main network.
  const badExplorer = new Map();
  for (const source of textSources) {
    for (const match of source.text.matchAll(/https?:\/\/stellar\.expert\/[A-Za-z0-9._~\/$-]*/g)) {
      const found = match[0];
      if (
        !found.startsWith("https://stellar.expert/explorer/testnet") &&
        !found.startsWith("https://stellar.expert/explorer/public/asset/")
      ) {
        const list = badExplorer.get(found) ?? [];
        if (!list.includes(source.label)) list.push(source.label);
        badExplorer.set(found, list);
      }
    }
  }
  for (const [url, labels] of badExplorer) {
    fail(`explorer link ${url} in ${labels.join(", ")} does not point to the Stellar testnet explorer`);
  }

  // Phase 8: no claim of a covered testnet loan unless verified evidence is served.
  if (!verifiedEvidence) {
    for (const source of textSources) {
      for (const pattern of COVERED_LOAN_CLAIM_PATTERNS) {
        const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
        for (const match of source.text.matchAll(new RegExp(pattern.source, flags))) {
          const index = match.index ?? 0;
          if (isNegatedMatch(source.text, index)) continue;
          if (isConditionalBranch(source.text, index, match[0].length)) continue;
          fail(`claim without verified evidence: "${match[0]}" in ${source.label}`);
        }
      }
    }
  }

  // Phase 9: no em dash in visible text.
  for (const source of textSources) {
    if (source.text.includes("\u2014") || /\\u2014/i.test(source.text)) {
      fail(`em dash in visible text in ${source.label}`);
    }
  }
  // Also check the readable text of each route's HTML, so an em dash in a
  // text node is reported even when it came from a source asset already.
  for (const [routePath, html] of routeBodies) {
    if (stripTags(html).includes("\u2014")) {
      fail(`em dash in visible text on route ${routePath}`);
    }
  }

  // Phase 10: outdated wording, in one list above.
  const outdatedReported = new Set();
  for (const phrase of OUTDATED_PHRASES) {
    for (const source of textSources) {
      if (source.text.toLowerCase().includes(phrase.toLowerCase())) {
        const key = `${phrase}\u0000${source.label}`;
        if (!outdatedReported.has(key)) {
          outdatedReported.add(key);
          fail(`outdated wording "${phrase}" in ${source.label}`);
        }
      }
    }
  }

  // De-duplicate identical failure lines while preserving order.
  const uniqueFailures = [];
  const seenFailures = new Set();
  for (const line of failures) {
    if (!seenFailures.has(line)) {
      seenFailures.add(line);
      uniqueFailures.push(line);
    }
  }

  return {
    baseUrl: baseHref,
    routesChecked: routes.length,
    assetsChecked: assetBodies.size,
    linksChecked: internalRefs.size,
    verifiedEvidence,
    failures: uniqueFailures,
  };
}

async function main() {
  let raw = null;
  let distDir = null;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--dist") {
      distDir = args[i + 1] ?? null;
      if (!distDir) {
        console.error("--dist needs a directory");
        process.exit(2);
      }
      i += 1;
    } else if (raw === null) {
      raw = args[i];
    } else {
      console.error(`Unexpected argument: ${args[i]}`);
      process.exit(2);
    }
  }
  if (!raw) {
    console.error("Usage: node scripts/release/check-site.mjs <base-url> [--dist <dir>]");
    process.exit(2);
  }
  let base;
  try {
    base = new URL(raw);
  } catch {
    console.error(`Not a valid base URL: ${raw}`);
    process.exit(2);
  }
  let result;
  try {
    result = await checkSite(base.toString(), { distDir: distDir ?? undefined });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  if (result.failures.length > 0) {
    for (const line of result.failures) {
      console.error(line);
    }
    process.exit(1);
  }
  console.log(
    `OK ${result.baseUrl}: ${result.routesChecked} routes, ${result.assetsChecked} assets, ${result.linksChecked} internal links`,
  );
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  await main();
}
