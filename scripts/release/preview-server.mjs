#!/usr/bin/env node
// Local static preview server for a built Perihelion bundle.
// Usage: node scripts/release/preview-server.mjs <dist-dir>
// Prints one line "http://127.0.0.1:<port>" and serves until SIGINT/SIGTERM.
// It mirrors the production nginx config: clean routes, the real 404 page
// with status 404, the five security headers on every response, denied
// deployment config files, long cache for hashed assets and no cache for HTML
// and /deployments/*.json.

import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { readExpectedSecurityHeaders } from "./check-site.mjs";

const distArg = process.argv[2];
if (!distArg) {
  console.error("Usage: node scripts/release/preview-server.mjs <dist-dir>");
  process.exit(2);
}
const distRoot = path.resolve(distArg);
if (!existsSync(distRoot) || !statSync(distRoot).isDirectory()) {
  console.error(`Not a directory: ${distRoot}`);
  process.exit(2);
}

const HEADERS = [...readExpectedSecurityHeaders().values()].map(({ name, value }) => [
  name,
  value,
]);

const TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".woff2", "font/woff2"],
  [".txt", "text/plain; charset=utf-8"],
  [".xml", "application/xml; charset=utf-8"],
]);

const HASHED_ASSET =
  /^\/assets\/.+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?|png|svg|jpe?g|gif|webp|ico|wasm)$/;

function isDenied(pathname) {
  if (pathname === "/_headers" || pathname === "/_redirects") return true;
  if (/\/\./u.test(pathname) || pathname.startsWith("/.")) return true;
  if (/\.map$/i.test(pathname)) return true;
  if (pathname === "/local.json") return true;
  if (/^\/deployments\/.*local.*\.json$/i.test(pathname)) return true;
  return false;
}

function safePath(relative) {
  const resolved = path.resolve(distRoot, `.${relative}`);
  if (resolved !== distRoot && !resolved.startsWith(distRoot + path.sep)) return null;
  return resolved;
}

function fileFor(pathname) {
  const clean = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  const candidates =
    clean === ""
      ? ["/index.html"]
      : [`${clean}/index.html`, clean];
  for (const candidate of candidates) {
    const target = safePath(candidate);
    if (target && existsSync(target) && statSync(target).isFile()) return target;
  }
  return null;
}

const notFoundFile = path.join(distRoot, "404.html");
const server = createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
  } catch {
    pathname = "";
  }
  let status = 200;
  let file = null;
  if (!isDenied(pathname)) {
    file = fileFor(pathname);
    if (!file) status = 404;
  } else {
    status = 404;
  }
  if (status === 404) file = existsSync(notFoundFile) ? notFoundFile : null;
  const body = file ? readFileSync(file) : "Not found\n";
  const extension = path.extname(file ?? "404.html");
  res.statusCode = status;
  res.setHeader("Content-Type", TYPES.get(extension) ?? "application/octet-stream");
  res.setHeader(
    "Cache-Control",
    HASHED_ASSET.test(pathname) ? "public, max-age=31536000, immutable" : "no-cache",
  );
  for (const [name, value] of HEADERS) res.setHeader(name, value);
  res.end(body);
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  console.log(`http://127.0.0.1:${port}`);
});

function stop() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
