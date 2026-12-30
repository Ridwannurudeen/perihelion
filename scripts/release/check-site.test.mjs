import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CHAINLINK_PROXY,
  checkSite,
  readExpectedSecurityHeaders,
  ROUTES,
  SANDBOX_APP_TITLE,
  SANDBOX_ROUTE,
  USPC_NAV_FEED_ID,
} from "./check-site.mjs";

const VALID_ID = `C${"A".repeat(55)}`;
const UNKNOWN_ID = `C${"B".repeat(55)}`;
const VALID_HASH = "a".repeat(64);
const UNKNOWN_HASH = "b".repeat(64);
const SITE_ORIGIN = "https://release.example";
const CHECK_SCRIPT = fileURLToPath(new URL("./check-site.mjs", import.meta.url));

function defaultHtml(routePath) {
  const title = [...ROUTES, SANDBOX_ROUTE].find(([route]) => route === routePath)?.[1] ?? "";
  return `<!doctype html>
<html lang="en">
<head>
<title>${title}</title>
<link rel="canonical" href="${SITE_ORIGIN}${routePath}" />
<meta property="og:image" content="${SITE_ORIGIN}/share/home.png" />
<link rel="stylesheet" href="/assets/app.css" />
<script type="module" src="/assets/app.js"></script>
</head>
<body><main><h1>Page content</h1></main></body>
</html>`;
}

function defaultAppJs() {
  return `const routes = ${JSON.stringify(ROUTES.map(([route]) => route))};
const href = "/status#trace";
const docLink = "/docs#addresses";
fetch("/deployments/testnet.json");
const contractId = "${VALID_ID}";
const txHash = "${VALID_HASH}";
const text = "The first covered loan is next.";
`;
}

const defaultDeployment = JSON.stringify({
  network: "testnet",
  contracts: { pool: VALID_ID },
  noteReserve: { queueTx: VALID_HASH },
});

function default404() {
  return `<!doctype html><html lang="en"><head><title>Page not found · Perihelion</title><meta name="robots" content="noindex" /></head><body><main class="not-found"><h1>Page not found</h1></main></body></html>`;
}

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".map": "application/json; charset=utf-8",
};

function contentTypeFor(filePath) {
  return types[path.extname(filePath)] ?? "application/octet-stream";
}

async function startSite(options = {}) {
  const expected = readExpectedSecurityHeaders();
  const baseHeaders = [...expected.values()].map(({ name, value }) => [name, value]);
  const routePaths = new Set(ROUTES.map(([route]) => route));
  const files = new Map();
  files.set("/assets/app.js", {
    body: options.appJs ?? defaultAppJs(),
    type: "text/javascript; charset=utf-8",
  });
  files.set("/assets/app.css", {
    body: "body { color: #111; }\n",
    type: "text/css; charset=utf-8",
  });
  files.set("/share/home.png", { body: "PNG", type: "image/png" });
  files.set("/deployments/testnet.json", {
    body: options.deploymentJson ?? defaultDeployment,
    type: "application/json; charset=utf-8",
  });
  if (options.evidenceJson !== undefined) {
    files.set("/deployments/evidence.json", {
      body: options.evidenceJson,
      type: "application/json; charset=utf-8",
    });
  }
  for (const [filePath, entry] of Object.entries(options.extraFiles ?? {})) {
    files.set(filePath, entry);
  }

  const breaks = new Map(Object.entries(options.breaks ?? {}));
  const server = createServer((req, res) => {
    const rawPath = (req.url ?? "/").split("?")[0] ?? "/";
    const left = breaks.get(rawPath) ?? 0;
    if (left > 0) {
      breaks.set(rawPath, left - 1);
      if (left % 2 === 0) {
        res.writeHead(200, { "Content-Length": "1000" });
        res.write("half an answer", () => req.socket.destroy());
      } else {
        req.socket.destroy();
      }
      return;
    }
    let urlPath;
    try {
      urlPath = decodeURIComponent(rawPath);
    } catch {
      urlPath = rawPath;
    }
    const send = (status, body, filePath = urlPath) => {
      let pairs = baseHeaders.map(([name, value]) => [name, value]);
      if (options.headersFor) {
        pairs = options.headersFor({ status, path: filePath, defaults: pairs });
      }
      res.statusCode = status;
      res.setHeader("Content-Type", contentTypeFor(filePath));
      for (const [name, value] of pairs) {
        res.appendHeader(name, value);
      }
      res.end(body);
    };

    if (files.has(urlPath)) {
      const entry = files.get(urlPath);
      const status = entry.status ?? 200;
      send(status, entry.body, urlPath);
      return;
    }
    if (routePaths.has(urlPath)) {
      const status = options.routeStatus?.(urlPath) ?? 200;
      if (status !== 200) {
        send(status, "<!doctype html><title>Error</title>", `${urlPath}/index.html`);
        return;
      }
      const html = options.routeHtml?.(urlPath, defaultHtml(urlPath)) ?? defaultHtml(urlPath);
      send(200, html, `${urlPath === "/" ? "" : urlPath}/index.html`);
      return;
    }
    if (urlPath === "/__release_check_missing_page__" || urlPath.startsWith("/__")) {
      const override = options.unknownPath;
      if (override) {
        send(override.status ?? 404, override.body ?? "", "/404.html");
        return;
      }
      send(404, default404(), "/404.html");
      return;
    }
    send(404, default404(), "/404.html");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function run(options = {}) {
  const site = await startSite(options);
  try {
    return await checkSite(site.url, { distDir: options.distDir, repoRoot: options.repoRoot });
  } finally {
    await site.close();
  }
}

function assertFailure(result, pattern) {
  assert.ok(
    result.failures.some((line) => pattern.test(line)),
    `expected a failure matching ${pattern}, got:\n${result.failures.join("\n")}`,
  );
}

function rm(value, name) {
  const lower = name.toLowerCase();
  return value.filter(([header]) => header.toLowerCase() !== lower);
}

function runCli(url) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHECK_SCRIPT, url], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("passes a clean site", async () => {
  const result = await run();
  assert.deepEqual(result.failures, []);
  assert.equal(result.verifiedEvidence, false);
  assert.equal(result.routesChecked, ROUTES.length);
});

test("asks again when the connection breaks before or during an answer", async () => {
  const result = await run({ breaks: { "/app": 2, "/assets/app.js": 1 } });
  assert.deepEqual(result.failures, []);
});

test("fails a page whose connection breaks every time", async () => {
  const result = await run({ breaks: { "/app": 100 } });
  assertFailure(result, /route \/app: expected 200, got 0 \(.+\)/);
});

test("stops asking once a page gave no answer three times, so a dead line does not hold up the way back", async () => {
  let asked = 0;
  const server = createServer((req) => {
    asked += 1;
    req.socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await checkSite(`http://127.0.0.1:${server.address().port}`);
    assertFailure(result, /route \/: expected 200, got 0 \(.+\)/);
    assert.equal(asked, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("accepts a loan only from a committed testnet run record", async () => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "check-site-runs-"));
  const folder = path.join(repoRoot, "deployments", "runs-fresh", "testnet-1");
  const file = path.join(folder, "run.json");
  mkdirSync(folder, { recursive: true });
  const options = {
    repoRoot,
    routeHtml: (route, html) =>
      route === "/app" ? html.replace("</body>", `<p>${UNKNOWN_ID} ${UNKNOWN_HASH}</p></body>`) : html,
  };
  const record = (network) =>
    writeFileSync(file, JSON.stringify({ network, loanK: { escrow: UNKNOWN_ID, openTx: UNKNOWN_HASH } }));
  try {
    record("testnet");
    assert.deepEqual((await run(options)).failures, []);
    record("local");
    const local = await run(options);
    assertFailure(local, /contract id CB{55} shown in HTML \/app/);
    assertFailure(local, /transaction hash b{64} shown in HTML \/app/);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test("accepts the working-cash markets' contracts and transactions only from testnet records", async () => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "check-site-working-"));
  const folder = path.join(repoRoot, "deployments");
  mkdirSync(folder, { recursive: true });
  const marketFile = path.join(folder, "working-4.json");
  const loansFile = path.join(folder, "working-4-loans.json");
  const options = {
    repoRoot,
    routeHtml: (route, html) =>
      route === "/app" ? html.replace("</body>", `<p>${UNKNOWN_ID} ${UNKNOWN_HASH}</p></body>`) : html,
  };
  const writeMarket = (network) =>
    writeFileSync(
      marketFile,
      JSON.stringify({ schemaVersion: 1, markets: { working: { network, contracts: { working: UNKNOWN_ID }, transactions: { ask: UNKNOWN_HASH } } } }),
    );
  const writeLoans = (network) =>
    writeFileSync(
      loansFile,
      JSON.stringify({ schemaVersion: 1, network, loans: { a: { escrow: UNKNOWN_ID, transactions: { open: UNKNOWN_HASH } } } }),
    );
  try {
    writeMarket("testnet");
    assert.deepEqual((await run(options)).failures, []);
    writeMarket("local");
    const localMarket = await run(options);
    assertFailure(localMarket, /contract id CB{55} shown in HTML \/app/);
    assertFailure(localMarket, /transaction hash b{64} shown in HTML \/app/);
    rmSync(marketFile);
    writeLoans("testnet");
    assert.deepEqual((await run(options)).failures, []);
    writeLoans("local");
    const localLoans = await run(options);
    assertFailure(localLoans, /contract id CB{55} shown in HTML \/app/);
    assertFailure(localLoans, /transaction hash b{64} shown in HTML \/app/);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test("CLI exits 0 and 1 with clear lines", async () => {
  const good = await startSite();
  try {
    const ok = await runCli(good.url);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /^OK http:\/\/127\.0\.0\.1:\d+/);
  } finally {
    await good.close();
  }
  const bad = await startSite({
    headersFor: ({ defaults }) => rm(defaults, "Content-Security-Policy"),
  });
  try {
    const failed = await runCli(bad.url);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /security header Content-Security-Policy: missing/);
  } finally {
    await bad.close();
  }
});

test("fails a route that does not answer 200", async () => {
  const result = await run({
    routeStatus: (route) => (route === "/app" ? 500 : 200),
  });
  assertFailure(result, /route \/app: expected 200, got 500/);
});

test("fails a route with the wrong title", async () => {
  const result = await run({
    routeHtml: (route, html) =>
      route === "/docs" ? html.replace(/<title>.*?<\/title>/, "<title>Wrong title</title>") : html,
  });
  assertFailure(result, /route \/docs: expected title "Developer docs · Perihelion", got "Wrong title"/);
});

test("fails an unknown path answered with 200", async () => {
  const result = await run({
    unknownPath: { status: 200, body: defaultHtml("/") },
  });
  assertFailure(result, /unknown path \/__release_check_missing_page__: expected 404, got 200/);
});

test("fails a 404 response without the 404 page", async () => {
  const result = await run({
    unknownPath: {
      status: 404,
      body: "<!doctype html><html><head><title>Missing</title></head><body>gone</body></html>",
    },
  });
  assertFailure(result, /404 response title is "Missing"/);
  assertFailure(result, /404 response does not contain the 404 page/);
});

test("fails when /_headers is served", async () => {
  const result = await run({
    extraFiles: { "/_headers": { body: "/*\n  X-Test: 1\n", type: "text/plain" } },
  });
  assertFailure(result, /forbidden file \/_headers: expected 404, got 200/);
});

test("fails when /_redirects is served", async () => {
  const result = await run({
    extraFiles: { "/_redirects": { body: "/ /index.html 200\n", type: "text/plain" } },
  });
  assertFailure(result, /forbidden file \/_redirects: expected 404, got 200/);
});

test("fails when a source map is served", async () => {
  const result = await run({
    extraFiles: { "/assets/app.js.map": { body: "{}", type: "application/json" } },
  });
  assertFailure(result, /source map \/assets\/app\.js\.map: expected 404, got 200/);
});

test("fails when local.json is served", async () => {
  const result = await run({
    extraFiles: {
      "/deployments/local.json": {
        body: JSON.stringify({ network: "local", rpcUrl: "http://localhost:8000/soroban/rpc" }),
        type: "application/json",
      },
    },
  });
  assertFailure(result, /forbidden file \/deployments\/local\.json: expected 404, got 200/);
});

test("fails when a local-network evidence file is served", async () => {
  const result = await run({
    evidenceJson: JSON.stringify({
      schemaVersion: 1,
      network: "local",
      loans: { A: { status: "recorded", verified: true } },
    }),
  });
  assertFailure(result, /local-network record served at \/deployments\/evidence\.json/);
});

test("fails when a security header is missing on 200", async () => {
  const result = await run({
    headersFor: ({ status, defaults }) =>
      status === 200 ? rm(defaults, "Content-Security-Policy") : defaults,
  });
  assertFailure(result, /security header Content-Security-Policy: missing on route \//);
});

test("fails when a security header is duplicated", async () => {
  const result = await run({
    headersFor: ({ status, defaults }) => {
      if (status !== 200) return defaults;
      const csp = defaults.find(([name]) => name === "Content-Security-Policy");
      return csp ? [...defaults, csp] : defaults;
    },
  });
  assertFailure(result, /security header Content-Security-Policy: appears 2 times on route \//);
});

test("fails when a security header has the wrong value", async () => {
  const result = await run({
    headersFor: ({ status, defaults }) =>
      status === 200
        ? defaults.map(([name, value]) =>
            name === "Content-Security-Policy" ? [name, "default-src 'none'"] : [name, value],
          )
        : defaults,
  });
  assertFailure(result, /security header Content-Security-Policy: on route \/ expected/);
});

test("fails when one of the other documented security headers is missing", async () => {
  const result = await run({
    headersFor: ({ status, defaults }) =>
      status === 200 ? rm(defaults, "X-Content-Type-Options") : defaults,
  });
  assertFailure(result, /security header X-Content-Type-Options: missing on route \//);
});

test("fails when one of the other documented security headers has the wrong value", async () => {
  const result = await run({
    headersFor: ({ status, defaults }) =>
      status === 200
        ? defaults.map(([name, value]) =>
            name === "Referrer-Policy" ? [name, "unsafe-url"] : [name, value],
          )
        : defaults,
  });
  assertFailure(result, /security header Referrer-Policy: on route \/ expected/);
});

test("fails when a security header is missing on 404", async () => {
  const result = await run({
    headersFor: ({ status, defaults }) =>
      status === 404 ? rm(defaults, "Content-Security-Policy") : defaults,
  });
  assertFailure(
    result,
    /security header Content-Security-Policy: missing on 404 \/__release_check_missing_page__/,
  );
});

test("fails when an internal link does not resolve", async () => {
  const result = await run({
    appJs: `${defaultAppJs()}\nconst broken = { href: "/missing-page" };\n`,
  });
  assertFailure(result, /internal link \/missing-page from JS \/assets\/app\.js: expected 200, got 404/);
});

test("fails when an asset does not resolve", async () => {
  const result = await run({
    routeHtml: (route, html) =>
      route === "/"
        ? html.replace("/assets/app.css", "/assets/missing.css")
        : html,
  });
  assertFailure(result, /asset \/assets\/missing\.css: expected 200, got 404/);
});

test("fails when a shown contract id is not in the served deployment or evidence file", async () => {
  const result = await run({
    appJs: `${defaultAppJs()}\nconst contractId = "${UNKNOWN_ID}";\n`,
  });
  assertFailure(result, /contract id CBBBB+ shown in .* is not in any served deployment or evidence file/);
});

test("fails when a shown transaction hash is not in the served deployment or evidence file", async () => {
  const result = await run({
    appJs: `${defaultAppJs()}\nconst txHash = "${UNKNOWN_HASH}";\n`,
  });
  assertFailure(result, /transaction hash b{64} shown in .* is not in any served deployment or evidence file or recorded testnet evidence/);
});

test("accepts a transaction hash recorded in scripts/testnet or docs/testnet", async () => {
  const recordedHash = "896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405";
  const result = await run({
    appJs: `${defaultAppJs()}\nconst recordedHash = "${recordedHash}";\n`,
  });
  assert.deepEqual(result.failures, []);
});

test("accepts the Chainlink price feed reference, and only its exact values", async () => {
  const withValues = (contract, feedId) =>
    run({
      appJs: `${defaultAppJs()}\nconst proxy = "${contract}"; const feedId = "${feedId}";\n`,
    });
  const exact = await withValues(CHAINLINK_PROXY, USPC_NAV_FEED_ID);
  assert.deepEqual(exact.failures, []);
  const near = await withValues(
    CHAINLINK_PROXY.replace(/4$/, "5"),
    USPC_NAV_FEED_ID.replace(/0$/, "1"),
  );
  assertFailure(near, /contract id CBUF6IAD\w+5 shown in .* is not in any served deployment or evidence file/);
  assertFailure(near, /transaction hash 016e06407e\w+1 shown in .* is not in any served deployment or evidence file/);
});

const loanEvidenceBody = JSON.stringify({
  schemaVersion: 1,
  kind: "loan-evidence",
  network: "testnet",
  contracts: { pool: VALID_ID },
  loans: {
    repaid: {
      steps: [{ txHash: VALID_HASH }],
    },
  },
});

test("accepts loan evidence ids and hashes when the page and served file agree", async () => {
  const dist = mkdtempSync(path.join(tmpdir(), "check-site-dist-"));
  try {
    mkdirSync(path.join(dist, "deployments"), { recursive: true });
    writeFileSync(path.join(dist, "index.html"), defaultHtml("/"));
    writeFileSync(path.join(dist, "deployments", "testnet.json"), defaultDeployment);
    writeFileSync(path.join(dist, "deployments", "loan-evidence.json"), loanEvidenceBody);
    const result = await run({
      extraFiles: {
        "/deployments/loan-evidence.json": {
          body: loanEvidenceBody,
          type: "application/json; charset=utf-8",
        },
      },
      distDir: dist,
    });
    assert.deepEqual(result.failures, []);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("fails when the served loan evidence is not byte for byte the build file", async () => {
  const dist = mkdtempSync(path.join(tmpdir(), "check-site-dist-"));
  try {
    mkdirSync(path.join(dist, "deployments"), { recursive: true });
    writeFileSync(path.join(dist, "index.html"), defaultHtml("/"));
    writeFileSync(path.join(dist, "deployments", "testnet.json"), defaultDeployment);
    writeFileSync(path.join(dist, "deployments", "loan-evidence.json"), loanEvidenceBody);
    const result = await run({
      extraFiles: {
        "/deployments/loan-evidence.json": {
          body: `${loanEvidenceBody}\n`,
          type: "application/json; charset=utf-8",
        },
      },
      distDir: dist,
    });
    assertFailure(result, /public \/deployments\/loan-evidence\.json is not byte for byte the build file/);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("accepts the earning loans' record as the build has it, and only that way", async () => {
  const dist = mkdtempSync(path.join(tmpdir(), "check-site-dist-"));
  try {
    const hash = "ea".repeat(32);
    const contract = `C${"F".repeat(55)}`;
    const appJs = `${defaultAppJs()}\nconst earning = ["${contract}", "${hash}"];\n`;
    const body = JSON.stringify({
      schemaVersion: 1,
      network: "testnet",
      contracts: { window: contract },
      loans: { A: { transactions: { settle: { hash } } } },
    });
    mkdirSync(path.join(dist, "deployments"), { recursive: true });
    writeFileSync(path.join(dist, "index.html"), defaultHtml("/"));
    writeFileSync(path.join(dist, "deployments", "testnet.json"), defaultDeployment);
    writeFileSync(path.join(dist, "deployments", "earn-loans.json"), body);
    const serve = (text) => ({
      appJs,
      distDir: dist,
      extraFiles: { "/deployments/earn-loans.json": { body: text, type: "application/json; charset=utf-8" } },
    });
    assert.deepEqual((await run(serve(body))).failures, []);
    assertFailure(
      await run(serve(`${body}\n`)),
      /public \/deployments\/earn-loans\.json is not byte for byte the build file/,
    );
    const without = await run({ appJs, distDir: dist });
    assertFailure(without, /public \/deployments\/earn-loans\.json: expected 200/);
    assertFailure(without, new RegExp(`transaction hash ${hash}`));
    assertFailure(
      await run(serve(body.replace("testnet", "local"))),
      /local-network record served at \/deployments\/earn-loans\.json/,
    );
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

const sandboxId = `C${"D".repeat(55)}`;
const sandboxBody = JSON.stringify({ network: "testnet", contracts: { desk: sandboxId } });
const tryPage = { body: defaultHtml("/try"), type: "text/html; charset=utf-8" };
const sandboxFile = { body: sandboxBody, type: "application/json; charset=utf-8" };
const borrowHtml = (route, html) =>
  route === "/app" ? html.replace(/<title>.*?<\/title>/, `<title>${SANDBOX_APP_TITLE}</title>`) : html;

test("checks the sandbox page and accepts its contracts when its market file is served", async () => {
  const result = await run({
    appJs: `${defaultAppJs()}\nconst desk = "${sandboxId}";\n`,
    routeHtml: borrowHtml,
    extraFiles: { "/try": tryPage, "/deployments/sandbox.json": sandboxFile },
  });
  assert.deepEqual(result.failures, []);
  assert.equal(result.routesChecked, ROUTES.length + 1);
});

test("expects the borrow page at /app with the sandbox and the console without it", async () => {
  assertFailure(
    await run({ extraFiles: { "/try": tryPage, "/deployments/sandbox.json": sandboxFile } }),
    /route \/app: expected title "Try a loan that survives a take-back · Perihelion", got "Loan console · Perihelion"/,
  );
  assertFailure(
    await run({ routeHtml: borrowHtml }),
    /route \/app: expected title "Loan console · Perihelion", got "Try a loan that survives a take-back · Perihelion"/,
  );
});

test("fails a sandbox market file without its page, and the page without its file", async () => {
  assertFailure(await run({ extraFiles: { "/deployments/sandbox.json": sandboxFile } }), /route \/try/);
  assertFailure(
    await run({ extraFiles: { "/try": tryPage } }),
    /route \/try: served without \/deployments\/sandbox\.json/,
  );
});

test("accepts the practice markets' contracts and transactions only when their record is served", async () => {
  const openId = `C${"E".repeat(55)}`;
  const hash = "5e".repeat(32);
  const appJs = `${defaultAppJs()}\nconst practice = ["${openId}", "${hash}"];\n`;
  const body = JSON.stringify({
    schemaVersion: 1,
    markets: { open: { network: "testnet", contracts: { desk: openId }, transactions: { ask: hash } } },
  });
  const record = { body, type: "application/json; charset=utf-8" };
  assert.deepEqual((await run({ appJs, extraFiles: { "/deployments/open.json": record } })).failures, []);
  const without = await run({ appJs });
  assertFailure(without, new RegExp(`contract id ${openId}`));
  assertFailure(without, new RegExp(`transaction hash ${hash}`));
});

test("fails when the served sandbox market is not byte for byte the build file", async () => {
  const dist = mkdtempSync(path.join(tmpdir(), "check-site-dist-"));
  try {
    mkdirSync(path.join(dist, "deployments"), { recursive: true });
    writeFileSync(path.join(dist, "index.html"), defaultHtml("/"));
    writeFileSync(path.join(dist, "deployments", "testnet.json"), defaultDeployment);
    writeFileSync(path.join(dist, "deployments", "sandbox.json"), `${sandboxBody}\n`);
    const result = await run({
      extraFiles: { "/try": tryPage, "/deployments/sandbox.json": sandboxFile },
      distDir: dist,
    });
    assertFailure(result, /public \/deployments\/sandbox\.json is not byte for byte the build file/);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("does not count ids and hashes from a disagreeing loan evidence file", async () => {
  const evidenceHash = "c".repeat(64);
  const result = await run({
    appJs: `${defaultAppJs()}\nconst evidenceHash = "${evidenceHash}";\n`,
    extraFiles: {
      "/deployments/loan-evidence.json": {
        body: JSON.stringify({
          schemaVersion: 1,
          kind: "loan-evidence",
          network: "testnet",
          contracts: { pool: VALID_ID },
          loans: { repaid: { steps: [{ txHash: evidenceHash }] } },
        }),
        type: "application/json; charset=utf-8",
      },
    },
  });
  assert.deepEqual(result.failures, []);
  const disagreeing = await run({
    appJs: `${defaultAppJs()}\nconst evidenceHash = "${evidenceHash}";\n`,
    extraFiles: {
      "/deployments/loan-evidence.json": {
        body: JSON.stringify({
          schemaVersion: 1,
          kind: "loan-evidence",
          network: "testnet",
          contracts: { pool: VALID_ID },
          loans: { repaid: { steps: [] } },
        }),
        type: "application/json; charset=utf-8",
      },
    },
  });
  assertFailure(
    disagreeing,
    /transaction hash c{64} shown in .* is not in any served deployment or evidence file/,
  );
});

test("fails when the public page or deployment file is not byte for byte the build file", async () => {
  const dist = mkdtempSync(path.join(tmpdir(), "check-site-dist-"));
  try {
    mkdirSync(path.join(dist, "deployments"), { recursive: true });
    writeFileSync(path.join(dist, "index.html"), defaultHtml("/"));
    writeFileSync(path.join(dist, "deployments", "testnet.json"), defaultDeployment);
    const page = await run({
      routeHtml: (route, html) =>
        route === "/" ? `${html}\n<!-- old site -->` : html,
      distDir: dist,
    });
    assertFailure(page, /public \/ is not byte for byte the build file index\.html/);
    const deployment = await run({
      deploymentJson: `${defaultDeployment}\n`,
      distDir: dist,
    });
    assertFailure(
      deployment,
      /public \/deployments\/testnet\.json is not byte for byte the build file deployments\/testnet\.json/,
    );
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("fails when a testnet explorer link uses the public explorer", async () => {
  const result = await run({
    appJs: `${defaultAppJs()}\nconst bad = "https://stellar.expert/explorer/public/tx/${VALID_HASH}";\n`,
  });
  assertFailure(result, /explorer link https:\/\/stellar\.expert\/explorer\/public\/tx\/.* does not point to the Stellar testnet explorer/);
});

test("allows a main-network explorer link to an asset page only", async () => {
  const asset = await run({
    appJs: `${defaultAppJs()}\nconst asset = "https://stellar.expert/explorer/public/asset/SPX-";\n`,
  });
  assert.deepEqual(asset.failures, []);
  const contract = await run({
    appJs: `${defaultAppJs()}\nconst bad = "https://stellar.expert/explorer/public/contract/";\n`,
  });
  assertFailure(contract, /does not point to the Stellar testnet explorer/);
});

test("fails a covered-loan claim without verified evidence", async () => {
  const result = await run({
    routeHtml: (route, html) =>
      route === "/"
        ? html.replace("Page content", "Four covered loans ran on public Stellar testnet.")
        : html,
  });
  assertFailure(result, /claim without verified evidence: "covered loans ran on public Stellar testnet"/);
});

test("allows a covered-loan claim when verified testnet evidence is served", async () => {
  const result = await run({
    routeHtml: (route, html) =>
      route === "/"
        ? html.replace("Page content", "Four covered loans ran on public Stellar testnet.")
        : html,
    evidenceJson: JSON.stringify({
      schemaVersion: 1,
      network: "testnet",
      loans: { A: { status: "recorded", verified: true, cells: {} } },
    }),
  });
  assert.deepEqual(result.failures, []);
  assert.equal(result.verifiedEvidence, true);
});

test("does not flag a negated statement about a covered loan", async () => {
  const result = await run({
    routeHtml: (route, html) =>
      route === "/"
        ? html.replace("Page content", "No covered loan has run on Stellar testnet yet.")
        : html,
  });
  assert.deepEqual(result.failures, []);
});

test("does not flag a conditional branch string in bundled JavaScript", async () => {
  const result = await run({
    appJs: `${defaultAppJs()}
function label(count) {
  return count > 0 ? "Covered loans have run on Stellar testnet." : "The four loans have not run yet.";
}
`,
  });
  assert.deepEqual(result.failures, []);
});

test("fails an em dash in visible text", async () => {
  const result = await run({
    routeHtml: (route, html) =>
      route === "/"
        ? html.replace("Page content", "Frozen \u2014 repaid.")
        : html,
  });
  assertFailure(result, /em dash in visible text/);
});

test("fails outdated wording", async () => {
  const result = await run({
    appJs: `${defaultAppJs()}\nconst old = "The live app is a read-only preview.";\n`,
  });
  assertFailure(result, /outdated wording "read-only preview" in asset \/assets\/app\.js/);
});

test("fails the old Blend total and the account once listed as Matrixdock's XAUm", async () => {
  const result = await run({
    appJs: `${defaultAppJs()}\nconst tvl = "About $106.1 million locked in Blend v2";\nconst xaum = "GC2JDS2F...OZ272IXAUM";\n`,
  });
  assertFailure(result, /outdated wording "\$106\.1 million" in asset \/assets\/app\.js/);
  assertFailure(result, /outdated wording "GC2JDS2F" in asset \/assets\/app\.js/);
  assertFailure(result, /outdated wording "OZ272IXAUM" in asset \/assets\/app\.js/);
});
