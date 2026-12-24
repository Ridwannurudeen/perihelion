#!/usr/bin/env bash
# End-to-end test for the Perihelion site deploy against a throwaway nginx
# container on this PC.
#
# Usage: bash scripts/release/test-deploy.sh
#
# Builds fresh release bundles, creates a throwaway git fixture whose HEAD is
# on main, starts one throwaway nginx container named perihelion-golive on its
# own port using the nginx example adapted with placeholders, and proves:
# nginx headers, HTTPS redirect, certificate renewal path, routing for every
# route, asset, share file, deployment file, the 404 and denied paths; a good
# deploy with normalized permissions; a second deploy; a failed public check
# with automatic return; rollback; dry run changes nothing; every refusal gate;
# lock handling; interrupted-state recovery; rollback from pending; the
# MARKET=fresh build with four-loan evidence; the build with the judge sandbox
# at /try and its return when the public check fails; and a stand-in ssh that
# drops each possible call in turn while the public page stays 200 and checked.
#
# Every bundle is built in a temporary copy, from made-up market files where the
# case needs one. Nothing in this checkout changes, so the test also runs on a
# release commit that already holds the real market files.

set -u -o pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
DEPLOY_SCRIPT="$SCRIPT_DIR/deploy-site.sh"
CHECK_SITE="$SCRIPT_DIR/check-site.mjs"
NGINX_CONF_SOURCE="$ROOT/deploy/nginx/perihelion.conf.example"
CONTAINER=perihelion-golive
PORT=${TEST_PORT:-18080}
HTTP_PORT=${TEST_HTTP_PORT:-18081}
IMAGE=${NGINX_IMAGE:-nginx:alpine}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/perihelion-golive-test.XXXXXX")
SERVER_DIR="$WORK/server"
FIXTURE="$WORK/fixture"
SOURCE="$WORK/source"
PASSED=0
FAILED=0

cleanup() {
  if [ -n "${MONITOR_PID:-}" ] && kill -0 "$MONITOR_PID" 2>/dev/null; then
    kill "$MONITOR_PID" 2>/dev/null || true
    wait "$MONITOR_PID" 2>/dev/null || true
  fi
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

pass() {
  PASSED=$((PASSED + 1))
  printf 'PASS %s\n' "$1"
}

fail() {
  FAILED=$((FAILED + 1))
  printf 'FAIL %s\n' "$1"
}

die() {
  printf 'test-deploy: %s\n' "$1" >&2
  exit 1
}

for tool in node npm git docker openssl; do
  command -v "$tool" >/dev/null 2>&1 || die "missing required tool: $tool"
done

printf 'Memory before container:\n'
free -m | head -n 2 || true

[ -d "$ROOT/web/node_modules" ] || die "web/node_modules is missing; run npm ci in web first"

# The copy starts with the first testnet market alone: no fresh market, no loan
# evidence and no sandbox, whatever this checkout holds.
mkdir -p "$SOURCE"
tar -C "$ROOT" --exclude=web/node_modules --exclude=web/dist --exclude=deployments/runs \
  --exclude=deployments/runs-fresh -cf - web deployments | tar -C "$SOURCE" -xf - \
  || die "could not copy the site source"
rm -f "$SOURCE"/deployments/{fresh,local,evidence,loan-evidence}.json "$SOURCE"/web/src/sandbox/market.*.json
ln -s "$ROOT/web/node_modules" "$SOURCE/web/node_modules"
git -C "$SOURCE" init -q -b main
git -C "$SOURCE" -c user.name="Perihelion Test" -c user.email=test@example.invalid -c commit.gpgsign=false \
  commit -q --allow-empty -m "site source copy"

# build_release <dist-copy> <market>
build_release() {
  ( cd "$SOURCE/web" && rm -rf dist && \
    MARKET="$2" RELEASE_BUILD=1 SITE_URL=https://release.example npm run build ) >"$1.log" 2>&1 || return 1
  cp -a "$SOURCE/web/dist" "$1"
}

echo "== building the release bundle in a temporary copy"
if ! build_release "$WORK/dist-default" testnet; then
  tail -n 40 "$WORK/dist-default.log"
  die "web release build failed"
fi
[ -f "$WORK/dist-default/.release-build.json" ] || die "release build did not write .release-build.json"
[ -f "$WORK/dist-default/deployments/testnet.json" ] || die "release build did not write deployments/testnet.json"

# Fixture repository whose HEAD is on main; web/dist is ignored like the real repo.
mkdir -p "$FIXTURE"
printf 'web/dist/\n' >"$FIXTURE/.gitignore"
cd "$FIXTURE" || die "cannot enter fixture"
git init -q -b main
git config user.name "Perihelion Test"
git config user.email "test@example.invalid"
git config commit.gpgsign false
git add .gitignore
git commit -qm "release fixture base"
BASE=$(git rev-parse HEAD)

patch_marker_commit() {
  node -e '
const fs = require("node:fs");
const file = process.argv[1];
const marker = JSON.parse(fs.readFileSync(file, "utf8"));
marker.commit = process.argv[2];
fs.writeFileSync(file, JSON.stringify(marker) + "\n");
' "$1" "$2"
}

set_fixture_dist() {
  mkdir -p "$FIXTURE/web"
  rm -rf "$FIXTURE/web/dist"
  cp -a "$1" "$FIXTURE/web/dist"
  patch_marker_commit "$FIXTURE/web/dist/.release-build.json" "$BASE"
}

set_fixture_dist "$WORK/dist-default"

# shellcheck disable=SC2016
MARKER_VALUES=$(node -e '
const fs = require("node:fs");
const marker = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const deployment = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const keys = ["release", "origin", "commit", "market", "poolId", "coverId", "builtAt"].sort().join(",");
const ok = keys === Object.keys(marker).sort().join(",")
  && marker.release === true
  && /^https:\/\/release\.example$/.test(marker.origin)
  && marker.market === "testnet"
  && marker.poolId === deployment.contracts.pool
  && marker.coverId === deployment.contracts.cover
  && /^[0-9a-f]{40}$/.test(marker.commit)
  && !Number.isNaN(Date.parse(marker.builtAt));
process.stdout.write(ok ? "ok" : `bad:${JSON.stringify(marker)}`);
' "$FIXTURE/web/dist/.release-build.json" "$FIXTURE/web/dist/deployments/testnet.json")
if [ "$MARKER_VALUES" = "ok" ]; then
  pass "build marker records commit, market, pool id, cover id and build time"
else
  fail "build marker is missing fields or has wrong values: $MARKER_VALUES"
fi

if grep -q -- '--no-same-owner --no-same-permissions' "$DEPLOY_SCRIPT" && \
   grep -q 'chown -R --reference' "$DEPLOY_SCRIPT" && \
   grep -q 'chmod -R u=rwX,go=rX' "$DEPLOY_SCRIPT"; then
  pass "deploy script strips build ownership and modes and normalizes permissions, with a root chown path"
else
  fail "deploy script is missing the ownership or permission normalization"
fi

mkdir -p "$WORK/certs" "$WORK/acme/.well-known/acme-challenge" "$WORK/bin"
printf 'acme-ok\n' >"$WORK/acme/.well-known/acme-challenge/renewal-test"
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$WORK/certs/key.pem" -out "$WORK/certs/cert.pem" \
  -days 2 -subj "/CN=release.example" \
  -addext "subjectAltName=IP:127.0.0.1,DNS:release.example" >/dev/null 2>&1 \
  || die "could not create a test certificate"
export NODE_EXTRA_CA_CERTS="$WORK/certs/cert.pem"

cat >"$WORK/bin/ssh" <<'EOF'
#!/usr/bin/env bash
# Local stand-in for ssh used by test-deploy.sh. It runs the remote command
# locally and can fail at a chosen call with exit 255 like a dropped connection:
# either before the command runs, or after it ran with the reply lost. It can
# also pause before or after a command whose text matches a pattern.
set -u
parent=$PPID
if [ -n "${FAKE_SSH_ARGS_FILE:-}" ]; then
  recorded=${*//$'\n'/ }
  printf '%s\n' "$recorded" >>"$FAKE_SSH_ARGS_FILE"
fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -o) shift; shift || true ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift || true
cmd=${1:-}
pause_before=0
pause_after=0
if [ -n "${FAKE_SSH_PAUSE_BEFORE_MATCH:-}" ]; then
  case "$cmd" in *"$FAKE_SSH_PAUSE_BEFORE_MATCH"*) pause_before=1 ;; esac
fi
if [ -n "${FAKE_SSH_PAUSE_AFTER_MATCH:-}" ]; then
  case "$cmd" in *"$FAKE_SSH_PAUSE_AFTER_MATCH"*) pause_after=1 ;; esac
fi
if [ -n "${FAKE_SSH_LOST_REPLY_MATCH:-}" ]; then
  case "$cmd" in
    *"$FAKE_SSH_LOST_REPLY_MATCH"*)
      bash -c "$cmd" >/dev/null 2>&1 || true
      echo "fake ssh: command ran, reply lost matching call" >&2
      exit 255
      ;;
  esac
fi
count_file=${FAKE_SSH_COUNT_FILE:-}
if [ -n "$count_file" ]; then
  n=$(cat "$count_file" 2>/dev/null || echo 0)
  n=$((n + 1))
  printf '%s\n' "$n" >"$count_file"
  if [ -n "${FAKE_SSH_FAIL_AT:-}" ] && [ "$n" = "$FAKE_SSH_FAIL_AT" ]; then
    echo "fake ssh: dropped call $n" >&2
    exit 255
  fi
  if [ -n "${FAKE_SSH_LOST_REPLY_AT:-}" ] && [ "$n" = "$FAKE_SSH_LOST_REPLY_AT" ]; then
    bash -c "$cmd" >/dev/null 2>&1 || true
    echo "fake ssh: command ran, reply lost on call $n" >&2
    exit 255
  fi
fi
if [ "$pause_before" = 1 ]; then
  if [ -n "${FAKE_SSH_PAUSE_MARKER:-}" ]; then : >"$FAKE_SSH_PAUSE_MARKER"; fi
  sleep "${FAKE_SSH_PAUSE_SECONDS:-1}"
  kill -0 "$parent" 2>/dev/null || exit 255
fi
if [ "$pause_after" = 1 ]; then
  bash -c "$cmd"
  rc=$?
  if [ -n "${FAKE_SSH_PAUSE_MARKER:-}" ]; then : >"$FAKE_SSH_PAUSE_MARKER"; fi
  sleep "${FAKE_SSH_PAUSE_SECONDS:-1}"
  exit "$rc"
fi
exec bash -c "$cmd"
EOF
chmod +x "$WORK/bin/ssh"

cp "$NGINX_CONF_SOURCE" "$WORK/perihelion.conf"
sed -i \
  -e 's|__PERIHELION_HOST__|release.example|g' \
  -e 's|__SSL_CERTIFICATE__|/etc/nginx/certs/cert.pem|g' \
  -e 's|__SSL_CERTIFICATE_KEY__|/etc/nginx/certs/key.pem|g' \
  -e 's|__ACME_WEBROOT__|/var/www/perihelion-acme|g' \
  "$WORK/perihelion.conf"

cat >"$WORK/nginx.conf" <<'EOF'
worker_processes 1;
error_log /dev/stderr warn;
pid /tmp/nginx.pid;
events { worker_connections 256; }
http {
  include /etc/nginx/mime.types;
  default_type application/octet-stream;
  access_log off;
  sendfile on;
  include /etc/nginx/conf.d/perihelion.conf;
}
EOF

reset_server_with_dist() {
  rm -rf "$SERVER_DIR/releases" "$SERVER_DIR/current" "$SERVER_DIR/previous" "$SERVER_DIR/pending" "$SERVER_DIR/.deploy-lock"
  mkdir -p "$SERVER_DIR/releases"
  cp -a "$1" "$SERVER_DIR/releases/initial"
  ln -s releases/initial "$SERVER_DIR/current"
}

reset_server_with_dist "$WORK/dist-default"

docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
echo "== starting throwaway nginx container $CONTAINER on 127.0.0.1:$PORT (https) and 127.0.0.1:$HTTP_PORT (http)"
if ! docker run -d --name "$CONTAINER" \
  -p "127.0.0.1:${PORT}:443" \
  -p "127.0.0.1:${HTTP_PORT}:80" \
  -v "$SERVER_DIR:/srv/perihelion:ro" \
  -v "$WORK/certs:/etc/nginx/certs:ro" \
  -v "$WORK/acme:/var/www/perihelion-acme:ro" \
  -v "$WORK/nginx.conf:/etc/nginx/nginx.conf:ro" \
  -v "$WORK/perihelion.conf:/etc/nginx/conf.d/perihelion.conf:ro" \
  "$IMAGE" >/dev/null; then
  die "could not start nginx container $IMAGE"
fi
BODY_URL="https://127.0.0.1:${PORT}"
HTTP_URL="http://127.0.0.1:${HTTP_PORT}"
ready=0
for _ in $(seq 1 240); do
  if node -e '
const https = require("node:https");
https.get(process.argv[1], { rejectUnauthorized: false }, (res) => { res.resume(); process.exit(res.statusCode === 404 ? 0 : 1); })
  .on("error", () => process.exit(1));
setTimeout(() => process.exit(1), 1000);
' "$BODY_URL/__ready_probe__" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.25
done
if [ "$ready" != 1 ]; then
  docker logs "$CONTAINER" >&2 || true
  die "nginx container did not answer"
fi
pass "throwaway nginx container started"

if grep -q '__PERIHELION_HOST__' "$NGINX_CONF_SOURCE" && \
   ! grep -q 'server_name _;' "$NGINX_CONF_SOURCE" && \
   grep -q 'listen 443 ssl;' "$NGINX_CONF_SOURCE" && \
   grep -q 'ssl_certificate __SSL_CERTIFICATE__;' "$NGINX_CONF_SOURCE" && \
   grep -q 'ssl_certificate_key __SSL_CERTIFICATE_KEY__;' "$NGINX_CONF_SOURCE" && \
   grep -q 'location \^~ /.well-known/acme-challenge/' "$NGINX_CONF_SOURCE" && \
   grep -q 'return 301 https://' "$NGINX_CONF_SOURCE"; then
  pass "nginx example is a host placeholder block with HTTPS and certificate renewal lines"
else
  fail "nginx example is missing host placeholder, HTTPS, certificate or renewal lines"
fi

if ! grep -qF 'listen [::]' "$NGINX_CONF_SOURCE"; then
  pass "nginx example has no listen [::] lines, so other sites keep their IPv6 traffic"
else
  fail "nginx example still has a listen [::] line that can take over other sites' IPv6 traffic"
fi

if grep -qF 'max_ranges 0;' "$NGINX_CONF_SOURCE"; then
  pass "nginx example sets max_ranges 0 so headers are not doubled on a bad range"
else
  fail "nginx example is missing max_ranges 0;"
fi

cat >"$WORK/verify-site.mjs" <<'EOF'
import http from "node:http";
import https from "node:https";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const base = new URL(process.argv[2]);
const dist = path.resolve(process.argv[3]);
const httpBase = process.argv[4] ? new URL(process.argv[4]) : null;
const repo = process.env.REPO_ROOT;
const moduleUrl = pathToFileURL(path.join(repo, "scripts/release/check-site.mjs")).href;
const { readExpectedSecurityHeaders, ROUTES, SANDBOX_ROUTE } = await import(moduleUrl);
const sandboxBuilt = existsSync(path.join(dist, "try", "index.html"));
const routes = sandboxBuilt ? [...ROUTES, SANDBOX_ROUTE] : ROUTES;
const expected = [...readExpectedSecurityHeaders().values()];
const failures = [];

function getOn(targetBase, pathname, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const lib = targetBase.protocol === "https:" ? https : http;
    const req = lib.request(
      new URL(pathname, targetBase),
      { method: "GET", headers: { accept: "*/*", ...extraHeaders } },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const headers = new Map();
          const raw = res.rawHeaders ?? [];
          for (let i = 0; i + 1 < raw.length; i += 2) {
            const key = raw[i].toLowerCase();
            const values = headers.get(key) ?? [];
            values.push(raw[i + 1]);
            headers.set(key, values);
          }
          resolve({
            status: res.statusCode,
            headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.setTimeout(10000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

function get(pathname, extraHeaders = {}) {
  return getOn(base, pathname, extraHeaders);
}

function checkHeaders(label, res) {
  for (const { name, value } of expected) {
    const values = res.headers.get(name.toLowerCase()) ?? [];
    if (values.length === 0) failures.push(`${label}: missing header ${name}`);
    else if (values.length > 1) failures.push(`${label}: header ${name} appears ${values.length} times`);
    else if (values[0].trim() !== value) failures.push(`${label}: header ${name} has wrong value ${JSON.stringify(values[0])}`);
  }
}

function cacheHeader(res) {
  return (res.headers.get("cache-control") ?? [""])[0];
}

function expectNoCache(label, res) {
  const value = cacheHeader(res);
  if (!/no-cache|no-store/i.test(value)) failures.push(`${label}: expected no-cache, got Cache-Control ${JSON.stringify(value)}`);
}

function walk(dir, prefix = "") {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full, rel));
    else if (entry.isFile()) files.push(rel);
  }
  return files;
}

const hashedAsset =
  /^\/assets\/.+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?|png|svg|jpe?g|gif|webp|ico|wasm)$/;

for (const [route] of routes) {
  const res = await get(route);
  const label = `route ${route}`;
  if (res.status !== 200) failures.push(`${label}: expected 200, got ${res.status}`);
  if (!/<title[^>]*>[\s\S]*?<\/title>/i.test(res.body)) failures.push(`${label}: missing title`);
  if (!(res.headers.get("content-type") ?? [""])[0].includes("text/html")) failures.push(`${label}: not html`);
  expectNoCache(label, res);
  checkHeaders(label, res);
}

const assets = walk(path.join(dist, "assets"));
if (assets.length === 0) failures.push("dist has no assets");
let gzipCandidate = null;
let jsCandidate = null;
let licenseSeen = false;
for (const rel of assets) {
  const pathname = `/assets/${rel}`;
  const res = await get(pathname);
  const label = `asset ${pathname}`;
  if (res.status !== 200) failures.push(`${label}: expected 200, got ${res.status}`);
  checkHeaders(label, res);
  if (hashedAsset.test(pathname)) {
    const value = cacheHeader(res);
    if (!/max-age=31536000/.test(value)) failures.push(`${label}: expected long cache, got ${JSON.stringify(value)}`);
    if (rel.endsWith(".js")) {
      if (statSync(path.join(dist, "assets", rel)).size > 1024 && !gzipCandidate) gzipCandidate = pathname;
      if (!jsCandidate) jsCandidate = pathname;
    }
  } else {
    expectNoCache(label, res);
    if (pathname === "/assets/font-licenses.txt") licenseSeen = true;
  }
}
if (licenseSeen) {
  const res = await get("/assets/font-licenses.txt");
  if (/max-age=31536000/.test(cacheHeader(res))) failures.push("asset /assets/font-licenses.txt: must not get the one-year cache");
}

for (const prefix of ["share", "deployments"]) {
  for (const rel of walk(path.join(dist, prefix), prefix)) {
    const pathname = `/${rel}`;
    const res = await get(pathname);
    const label = `file ${pathname}`;
    if (res.status !== 200) failures.push(`${label}: expected 200, got ${res.status}`);
    expectNoCache(label, res);
    checkHeaders(label, res);
  }
}

for (const pathname of ["/favicon.svg", "/robots.txt", "/sitemap.xml"]) {
  const res = await get(pathname);
  const label = `file ${pathname}`;
  if (res.status !== 200) failures.push(`${label}: expected 200, got ${res.status}`);
  expectNoCache(label, res);
  checkHeaders(label, res);
}

if (gzipCandidate) {
  const res = await get(gzipCandidate, { "accept-encoding": "gzip" });
  const encoding = (res.headers.get("content-encoding") ?? [""])[0];
  if (!/gzip/i.test(encoding)) failures.push(`asset ${gzipCandidate}: expected gzip encoding, got ${JSON.stringify(encoding)}`);
} else {
  failures.push("no hashed JavaScript asset large enough to test gzip");
}

if (jsCandidate) {
  const partial = await get(jsCandidate, { range: "bytes=0-15" });
  if (partial.status !== 200) failures.push(`asset ${jsCandidate}: range request with max_ranges 0 expected 200, got ${partial.status}`);
  checkHeaders(`asset ${jsCandidate} range ignored`, partial);
  const badRange = await get(jsCandidate, { range: "bytes=999999999-" });
  if (badRange.status !== 200) failures.push(`asset ${jsCandidate}: bad range expected 200 with max_ranges 0, got ${badRange.status}`);
  checkHeaders(`asset ${jsCandidate} bad range`, badRange);
}

const missing = await get("/__nginx_missing_page__");
if (missing.status !== 404) failures.push(`404 page: expected 404, got ${missing.status}`);
if (!/Page not found/i.test(missing.body)) failures.push("404 page: body does not contain Page not found");
if (!/<title>Page not found · Perihelion<\/title>/i.test(missing.body)) failures.push("404 page: wrong title");
expectNoCache("404 page", missing);
checkHeaders("404 page", missing);

for (const pathname of [
  ...(sandboxBuilt ? [] : [SANDBOX_ROUTE[0], "/deployments/sandbox.json"]),
  "/_headers",
  "/_redirects",
  "/.release-build.json",
  "/.deploy-passed.json",
  "/deployments/local.json",
  "/assets/missing.js.map",
]) {
  const res = await get(pathname);
  if (res.status !== 404) failures.push(`denied ${pathname}: expected 404, got ${res.status}`);
  checkHeaders(`denied ${pathname}`, res);
}

if (httpBase) {
  const redirect = await getOn(httpBase, "/app", { host: "release.example" });
  if (redirect.status !== 301) failures.push(`http /app: expected 301, got ${redirect.status}`);
  const location = (redirect.headers.get("location") ?? [""])[0];
  if (location !== "https://release.example/app") failures.push(`http /app: expected redirect to https://release.example/app, got ${JSON.stringify(location)}`);
  checkHeaders("http redirect", redirect);
  const acme = await getOn(httpBase, "/.well-known/acme-challenge/renewal-test", { host: "release.example" });
  if (acme.status !== 200) failures.push(`acme challenge: expected 200, got ${acme.status}`);
  if (!acme.body.includes("acme-ok")) failures.push("acme challenge: wrong body");
  checkHeaders("acme challenge", acme);
}

if (failures.length > 0) {
  for (const line of failures) console.error(line);
  process.exit(1);
}
console.log(`OK nginx site checks: ${routes.length} routes, ${assets.length} assets, 404, denied, http redirect and ACME`);
EOF

run_deploy() {
  local log=$1
  shift
  (
    cd "$FIXTURE" && \
      PATH="$WORK/bin:$PATH" \
      DEPLOY_TRANSPORT=ssh \
      PUBLIC_URL="${DEPLOY_PUBLIC_URL:-$BODY_URL}" \
      FAKE_SSH_COUNT_FILE="${FAKE_SSH_COUNT_FILE:-}" \
      FAKE_SSH_FAIL_AT="${FAKE_SSH_FAIL_AT:-}" \
      FAKE_SSH_LOST_REPLY_AT="${FAKE_SSH_LOST_REPLY_AT:-}" \
      FAKE_SSH_LOST_REPLY_MATCH="${FAKE_SSH_LOST_REPLY_MATCH:-}" \
      FAKE_SSH_ARGS_FILE="${FAKE_SSH_ARGS_FILE:-}" \
      FAKE_SSH_PAUSE_BEFORE_MATCH="${FAKE_SSH_PAUSE_BEFORE_MATCH:-}" \
      FAKE_SSH_PAUSE_AFTER_MATCH="${FAKE_SSH_PAUSE_AFTER_MATCH:-}" \
      FAKE_SSH_PAUSE_SECONDS="${FAKE_SSH_PAUSE_SECONDS:-}" \
      FAKE_SSH_PAUSE_MARKER="${FAKE_SSH_PAUSE_MARKER:-}" \
      "$DEPLOY_SCRIPT" "$@"
  ) >"$log" 2>&1
}

run_verify() {
  local dist=${1:-$FIXTURE/web/dist}
  ( cd "$FIXTURE" && REPO_ROOT="$ROOT" node "$WORK/verify-site.mjs" "$BODY_URL" "$dist" "$HTTP_URL" )
}

snapshot() {
  ( cd "$SERVER_DIR" && {
    find . -maxdepth 6 -printf '%y %p %l\n' | sort
    find . -type f -exec sha256sum {} + 2>/dev/null | sort
  } )
}

reset_fixture() {
  git -C "$FIXTURE" reset -q --hard "$BASE"
  git -C "$FIXTURE" clean -qfd
  set_fixture_dist "$WORK/dist-default"
}

release_count() {
  find "$SERVER_DIR/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' '
}

# 1. Good deploy normalizes permissions on the new release.
chmod 777 "$FIXTURE/web/dist/index.html"
if run_deploy "$WORK/deploy1.log" --market testnet test-host "$SERVER_DIR"; then
  pass "good deploy exited 0"
else
  fail "good deploy exited nonzero"
  tail -n 40 "$WORK/deploy1.log"
fi
TARGET1=$(readlink "$SERVER_DIR/current" 2>/dev/null || true)
REL1=${TARGET1#releases/}
if [[ "$TARGET1" == releases/* ]] && [ -f "$SERVER_DIR/current/index.html" ] && [ "$TARGET1" != "releases/initial" ]; then
  pass "good deploy created and selected releases/$REL1"
else
  fail "good deploy did not select a new release folder (current=$TARGET1)"
fi
if grep -q "deployed release" "$WORK/deploy1.log"; then
  pass "good deploy logged the deployed release"
else
  fail "good deploy log is missing the deployed release line"
fi
if [ -f "$SERVER_DIR/$TARGET1/.deploy-passed.json" ]; then
  pass "good deploy marked the release as passed"
else
  fail "good deploy did not write the passed marker"
fi
MODE_FILE=$(stat -c '%a' "$SERVER_DIR/$TARGET1/index.html" 2>/dev/null || true)
MODE_DIR=$(stat -c '%a' "$SERVER_DIR/$TARGET1" 2>/dev/null || true)
OWNER_SERVER=$(stat -c '%u:%g' "$SERVER_DIR")
OWNER_RELEASE=$(stat -c '%u:%g' "$SERVER_DIR/$TARGET1")
if [ "$MODE_FILE" = "644" ] && [ "$MODE_DIR" = "755" ] && [ "$OWNER_SERVER" = "$OWNER_RELEASE" ]; then
  pass "deployed release has owner matching the server folder and files 644, folders 755"
else
  fail "deployed release permissions or owner are wrong (file=$MODE_FILE dir=$MODE_DIR owner=$OWNER_RELEASE expected=$OWNER_SERVER)"
fi
if run_verify >"$WORK/verify1.log" 2>&1; then
  pass "nginx serves all routes, assets and 404 with the five headers, cache policy, HTTPS redirect and ACME renewal"
else
  fail "nginx site verification failed"
  cat "$WORK/verify1.log"
fi
if [ ! -e "$SERVER_DIR/.deploy-lock" ]; then
  pass "deploy removed its lock folder when done"
else
  fail "deploy left its lock folder behind"
fi

# 2. Second good deploy gives rollback a previous folder.
if run_deploy "$WORK/deploy2.log" --market testnet test-host "$SERVER_DIR"; then
  pass "second good deploy exited 0"
else
  fail "second good deploy exited nonzero"
  tail -n 40 "$WORK/deploy2.log"
fi
TARGET2=$(readlink "$SERVER_DIR/current" 2>/dev/null || true)
if [[ "$TARGET2" == releases/* ]] && [ "$TARGET2" != "$TARGET1" ] && [ -d "$SERVER_DIR/$TARGET1" ]; then
  pass "second deploy switched to a new folder and kept the first"
else
  fail "second deploy did not keep the first folder (current=$TARGET2)"
fi
if [ "$(release_count)" = "3" ]; then
  pass "three release folders exist after two deploys plus initial"
else
  fail "expected 3 release folders, found $(release_count)"
fi
if [ "$(readlink "$SERVER_DIR/previous" 2>/dev/null || true)" = "$TARGET1" ]; then
  pass "previous pointer records the first release"
else
  fail "previous pointer does not record the first release"
fi

# 3. Failed public check switches back automatically.
DEPLOY_PUBLIC_URL="http://127.0.0.1:1" run_deploy "$WORK/deploy3.log" --market testnet test-host "$SERVER_DIR"
RC3=$?
if [ "$RC3" -ne 0 ]; then
  pass "failed public check exited nonzero"
else
  fail "failed public check exited 0"
fi
if [ "$(readlink "$SERVER_DIR/current" 2>/dev/null || true)" = "$TARGET2" ]; then
  pass "failed public check restored current to the previous folder"
else
  fail "failed public check did not restore current (got $(readlink "$SERVER_DIR/current" 2>/dev/null || true))"
fi
if grep -q "switching current back" "$WORK/deploy3.log"; then
  pass "failed public check logged the automatic return"
else
  fail "failed public check log is missing the automatic return"
fi
if [ "$(release_count)" = "4" ]; then
  pass "failed deploy kept its uploaded folder and deleted nothing"
else
  fail "failed deploy changed the release folder count to $(release_count)"
fi
if [ "$(readlink "$SERVER_DIR/previous" 2>/dev/null || true)" = "$TARGET1" ]; then
  pass "failed deploy left the previous pointer unchanged"
else
  fail "failed deploy changed the previous pointer"
fi
if run_verify >"$WORK/verify3.log" 2>&1; then
  pass "nginx still serves the restored release"
else
  fail "nginx verification failed after automatic return"
  cat "$WORK/verify3.log"
fi

# 4. Rollback returns to the previous release and prints Restored only after the checks.
if ( cd "$FIXTURE" && PATH="$WORK/bin:$PATH" PUBLIC_URL="$BODY_URL" "$DEPLOY_SCRIPT" --rollback test-host "$SERVER_DIR" ) >"$WORK/rollback.log" 2>&1; then
  pass "rollback exited 0"
else
  fail "rollback exited nonzero"
  cat "$WORK/rollback.log"
fi
if [ "$(readlink "$SERVER_DIR/current" 2>/dev/null || true)" = "$TARGET1" ]; then
  pass "rollback switched current back to the first release"
else
  fail "rollback did not switch current to the first release (got $(readlink "$SERVER_DIR/current" 2>/dev/null || true))"
fi
if grep -q "Restored current -> $TARGET1 after reading the link back and checking the public page" "$WORK/rollback.log"; then
  pass "rollback printed Restored only after reading the link back and checking the public page"
else
  fail "rollback did not print the verified Restored line"
  cat "$WORK/rollback.log"
fi
if [ "$(release_count)" = "4" ] && [ -d "$SERVER_DIR/$TARGET2" ]; then
  pass "rollback deleted no release folder"
else
  fail "rollback changed release folders"
fi
if run_verify >"$WORK/verify4.log" 2>&1; then
  pass "nginx serves the rolled-back release"
else
  fail "nginx verification failed after rollback"
  cat "$WORK/verify4.log"
fi

# 5. Dry run prints every step and changes nothing.
BEFORE=$(snapshot)
if run_deploy "$WORK/dryrun.log" --dry-run --market testnet test-host "$SERVER_DIR"; then
  pass "dry run exited 0"
else
  fail "dry run exited nonzero"
  tail -n 40 "$WORK/dryrun.log"
fi
AFTER=$(snapshot)
if [ "$BEFORE" = "$AFTER" ]; then
  pass "dry run changed nothing on the server"
else
  fail "dry run changed the server tree"
fi
if grep -q "would upload" "$WORK/dryrun.log" && \
   grep -q "would create the new release folder" "$WORK/dryrun.log" && \
   grep -q "would link" "$WORK/dryrun.log" && \
   grep -q "was $TARGET1" "$WORK/dryrun.log" && \
   grep -q "public check: would run" "$WORK/dryrun.log" && \
   grep -q "on failure: would restore" "$WORK/dryrun.log"; then
  pass "dry run printed every step and named the existing current link"
else
  fail "dry run did not print every step"
  cat "$WORK/dryrun.log"
fi

# 6. Dirty tree refused.
touch "$FIXTURE/untracked-dirty-file.txt"
BEFORE=$(snapshot)
if run_deploy "$WORK/dirty.log" --market testnet test-host "$SERVER_DIR"; then
  fail "dirty tree was accepted"
else
  pass "dirty tree refused"
fi
if grep -qi "dirty" "$WORK/dirty.log"; then
  pass "dirty tree refusal explains the reason"
else
  fail "dirty tree refusal has no dirty reason"
fi
if [ "$BEFORE" = "$(snapshot)" ]; then
  pass "dirty tree refusal changed nothing"
else
  fail "dirty tree refusal changed the server tree"
fi
rm -f "$FIXTURE/untracked-dirty-file.txt"

# 7. Commit not on main refused.
git -C "$FIXTURE" checkout -q -b side-branch
git -C "$FIXTURE" commit -q --allow-empty -m "side commit"
BEFORE=$(snapshot)
if run_deploy "$WORK/notmain.log" --market testnet test-host "$SERVER_DIR"; then
  fail "commit not on main was accepted"
else
  pass "commit not on main refused"
fi
if grep -q "is not on main" "$WORK/notmain.log"; then
  pass "not-on-main refusal explains the reason"
else
  fail "not-on-main refusal is unclear"
fi
if [ "$BEFORE" = "$(snapshot)" ]; then
  pass "not-on-main refusal changed nothing"
else
  fail "not-on-main refusal changed the server tree"
fi
git -C "$FIXTURE" checkout -q main
git -C "$FIXTURE" branch -q -D side-branch

# 8. Build without RELEASE_BUILD marker refused.
rm -f "$FIXTURE/web/dist/.release-build.json"
BEFORE=$(snapshot)
if run_deploy "$WORK/nomarker.log" --market testnet test-host "$SERVER_DIR"; then
  fail "bundle without RELEASE_BUILD marker was accepted"
else
  pass "bundle without RELEASE_BUILD marker refused"
fi
if grep -q "RELEASE_BUILD=1" "$WORK/nomarker.log"; then
  pass "release marker refusal names RELEASE_BUILD=1"
else
  fail "release marker refusal is unclear"
fi
if [ "$BEFORE" = "$(snapshot)" ]; then
  pass "release marker refusal changed nothing"
else
  fail "release marker refusal changed the server tree"
fi
reset_fixture

# 9. Marker from another commit, market or market contracts refused.
node -e '
const fs = require("node:fs");
const f = process.argv[1];
const m = JSON.parse(fs.readFileSync(f, "utf8"));
m.commit = "0".repeat(40);
fs.writeFileSync(f, JSON.stringify(m) + "\n");
' "$FIXTURE/web/dist/.release-build.json"
BEFORE=$(snapshot)
if run_deploy "$WORK/wrongcommit.log" --market testnet test-host "$SERVER_DIR"; then
  fail "marker from another commit was accepted"
else
  pass "marker from another commit refused"
fi
if grep -q "does not match current HEAD" "$WORK/wrongcommit.log" && [ "$BEFORE" = "$(snapshot)" ]; then
  pass "wrong-commit refusal names the commit check and changed nothing"
else
  fail "wrong-commit refusal is unclear or changed the server"
  cat "$WORK/wrongcommit.log"
fi
reset_fixture

if run_deploy "$WORK/wrongmarket.log" --market fresh test-host "$SERVER_DIR"; then
  fail "marker for another market was accepted"
else
  pass "marker for another market refused"
fi
if grep -q "does not match requested market fresh" "$WORK/wrongmarket.log"; then
  pass "wrong-market refusal names the requested market"
else
  fail "wrong-market refusal is unclear"
fi

node -e '
const fs = require("node:fs");
const f = process.argv[1];
const m = JSON.parse(fs.readFileSync(f, "utf8"));
m.poolId = "C" + "A".repeat(55);
fs.writeFileSync(f, JSON.stringify(m) + "\n");
' "$FIXTURE/web/dist/.release-build.json"
if run_deploy "$WORK/wrongpool.log" --market testnet test-host "$SERVER_DIR"; then
  fail "marker with another pool id was accepted"
else
  pass "marker with another pool id refused"
fi
if grep -q "pool id .* does not match" "$WORK/wrongpool.log"; then
  pass "wrong-pool refusal names the pool mismatch"
else
  fail "wrong-pool refusal is unclear"
  cat "$WORK/wrongpool.log"
fi
reset_fixture

# 10. Bundle holding a local file refused.
printf '{"network":"local","rpcUrl":"http://localhost:8000/soroban/rpc"}\n' \
  >"$FIXTURE/web/dist/deployments/local.json"
BEFORE=$(snapshot)
if run_deploy "$WORK/localfile.log" --market testnet test-host "$SERVER_DIR"; then
  fail "bundle holding a local file was accepted"
else
  pass "bundle holding a local file refused"
fi
if grep -qi "local file" "$WORK/localfile.log"; then
  pass "local file refusal explains the reason"
else
  fail "local file refusal is unclear"
  cat "$WORK/localfile.log"
fi
if [ "$BEFORE" = "$(snapshot)" ]; then
  pass "local file refusal changed nothing"
else
  fail "local file refusal changed the server tree"
fi
reset_fixture

# 11. Failed local check refused before upload.
printf '<!doctype html><html><head><title>Broken</title></head><body>Broken</body></html>\n' \
  >"$FIXTURE/web/dist/404.html"
BEFORE=$(snapshot)
if run_deploy "$WORK/localcheck.log" --market testnet test-host "$SERVER_DIR"; then
  fail "bundle failing local check-site was accepted"
else
  pass "failed local check-site refused"
fi
if grep -q "check-site.mjs failed against the local copy" "$WORK/localcheck.log"; then
  pass "failed local check-site explains the reason"
else
  fail "failed local check-site log is unclear"
  cat "$WORK/localcheck.log"
fi
if [ "$BEFORE" = "$(snapshot)" ]; then
  pass "failed local check-site changed nothing"
else
  fail "failed local check-site changed the server tree"
fi
reset_fixture

# 12. Links, unknown files, dotfiles, source maps and secret patterns refused.
ln -s /etc/passwd "$FIXTURE/web/dist/pw.txt"
BEFORE=$(snapshot)
if run_deploy "$WORK/linkbundle.log" --market testnet test-host "$SERVER_DIR"; then
  fail "bundle holding a link was accepted"
else
  pass "bundle holding a link refused"
fi
if grep -q "link in bundle: pw.txt" "$WORK/linkbundle.log" && [ "$BEFORE" = "$(snapshot)" ]; then
  pass "link refusal names the link and changed nothing"
else
  fail "link refusal is unclear or changed the server"
  cat "$WORK/linkbundle.log"
fi
rm -f "$FIXTURE/web/dist/pw.txt"

printf 'extra\n' >"$FIXTURE/web/dist/extra.txt"
if run_deploy "$WORK/unknownbundle.log" --market testnet test-host "$SERVER_DIR"; then
  fail "bundle with an unknown top-level file was accepted"
else
  pass "unknown top-level file refused"
fi
if grep -q "unknown file or folder in bundle: extra.txt" "$WORK/unknownbundle.log"; then
  pass "unknown file refusal names the file"
else
  fail "unknown file refusal is unclear"
  cat "$WORK/unknownbundle.log"
fi
rm -f "$FIXTURE/web/dist/extra.txt"

printf 'SECRET=1\n' >"$FIXTURE/web/dist/.env"
if run_deploy "$WORK/dotbundle.log" --market testnet test-host "$SERVER_DIR"; then
  fail "bundle with a dotfile was accepted"
else
  pass "dotfile in bundle refused"
fi
if grep -qiE "dotfile|environment file|unknown file" "$WORK/dotbundle.log"; then
  pass "dotfile refusal explains the reason"
else
  fail "dotfile refusal is unclear"
  cat "$WORK/dotbundle.log"
fi
rm -f "$FIXTURE/web/dist/.env"

printf '{"version":3}\n' >"$FIXTURE/web/dist/assets/app.js.map"
if run_deploy "$WORK/mapbundle.log" --market testnet test-host "$SERVER_DIR"; then
  fail "bundle with a source map was accepted"
else
  pass "source map in bundle refused"
fi
if grep -qi "map" "$WORK/mapbundle.log"; then
  pass "source map refusal explains the reason"
else
  fail "source map refusal is unclear"
  cat "$WORK/mapbundle.log"
fi
rm -f "$FIXTURE/web/dist/assets/app.js.map"

SECRET_CASES=(
  "Stellar secret key|S$(printf 'A%.0s' $(seq 1 55))"
  "private key block|-----BEGIN OPENSSH PRIVATE KEY-----"
  "GitHub token|ghp_$(printf 'a%.0s' $(seq 1 24))"
  "home folder path|/home/coordinator/site"
)
for entry in "${SECRET_CASES[@]}"; do
  label=${entry%%|*}
  value=${entry#*|}
  printf 'ok\n%s\n' "$value" >"$FIXTURE/web/dist/robots.txt"
  if run_deploy "$WORK/secret.log" --market testnet test-host "$SERVER_DIR"; then
    fail "bundle with a $label was accepted"
  else
    pass "bundle with a $label refused"
  fi
  if grep -q "$label in bundle: robots.txt" "$WORK/secret.log"; then
    pass "$label refusal names the pattern and file"
  else
    fail "$label refusal did not name the pattern and file"
    cat "$WORK/secret.log"
  fi
done
reset_fixture

# 13. Lock folder refuses a second run, and the clear command is documented and works.
mkdir -p "$SERVER_DIR/.deploy-lock"
printf 'other-user@other-host pid=1\n' >"$SERVER_DIR/.deploy-lock/owner"
printf '2026-12-23T17:00:00Z\n' >"$SERVER_DIR/.deploy-lock/time"
printf 'other-token\n' >"$SERVER_DIR/.deploy-lock/token"
BEFORE=$(readlink "$SERVER_DIR/current")
if run_deploy "$WORK/locked.log" --market testnet test-host "$SERVER_DIR"; then
  fail "deploy ignored an existing lock folder"
else
  pass "deploy refused while the lock folder exists"
fi
if grep -q "another deploy holds the lock" "$WORK/locked.log" && \
   grep -q "rm -f .*\.deploy-lock/owner" "$WORK/locked.log"; then
  pass "lock refusal names the owner folder and the clear command"
else
  fail "lock refusal is unclear"
  cat "$WORK/locked.log"
fi
if [ "$(readlink "$SERVER_DIR/current")" = "$BEFORE" ]; then
  pass "lock refusal did not change current"
else
  fail "lock refusal changed current"
fi
bash -c "rm -f '$SERVER_DIR/.deploy-lock/owner' '$SERVER_DIR/.deploy-lock/time' '$SERVER_DIR/.deploy-lock/token' && rmdir '$SERVER_DIR/.deploy-lock'"
if [ ! -e "$SERVER_DIR/.deploy-lock" ]; then
  pass "documented lock clear command removes the lock folder"
else
  fail "documented lock clear command did not remove the lock folder"
fi

# Remote directory validation refuses relative, home-relative, bare and .. paths.
# shellcheck disable=SC2088
for bad_dir in '~/site' 'site' '//srv/perihelion' '/srv/../perihelion' '/srv'; do
  if ( cd "$FIXTURE" && PATH="$WORK/bin:$PATH" "$DEPLOY_SCRIPT" --dry-run --market testnet test-host "$bad_dir" ) >"$WORK/baddir.log" 2>&1; then
    fail "deploy accepted bad remote directory $bad_dir"
  else
    pass "deploy refused bad remote directory $bad_dir"
  fi
  if grep -q "remote directory must be an absolute path with at least two parts" "$WORK/baddir.log"; then
    pass "bad remote directory refusal explains the rule for $bad_dir"
  else
    fail "bad remote directory refusal is unclear for $bad_dir"
    cat "$WORK/baddir.log"
  fi
done

# 14. First deploy with no current link refused; current is never removed.
mkdir -p "$WORK/no-current/releases"
BEFORE=$(snapshot)
if ( cd "$FIXTURE" && PATH="$WORK/bin:$PATH" PUBLIC_URL="$BODY_URL" "$DEPLOY_SCRIPT" --market testnet test-host "$WORK/no-current" ) >"$WORK/nocurrent.log" 2>&1; then
  fail "deploy without an existing current link was accepted"
else
  pass "deploy without an existing current link refused"
fi
if grep -q "no existing current symlink" "$WORK/nocurrent.log" && [ ! -e "$WORK/no-current/current" ]; then
  pass "no-current refusal explains the reason and creates no current link"
else
  fail "no-current refusal is unclear or created a link"
  cat "$WORK/nocurrent.log"
fi
if [ "$BEFORE" = "$(snapshot)" ]; then
  pass "no-current refusal changed nothing on the live server"
else
  fail "no-current refusal changed the live server"
fi

# 15. Interrupted state: unchecked current goes back, passed current goes forward.
cp -a "$WORK/dist-default" "$WORK/bad-release"
reset_server_with_dist "$WORK/dist-default"
ln -s releases/bad-release "$SERVER_DIR/current" 2>/dev/null || true
# Build a proper bad release folder and pending state.
rm -rf "$SERVER_DIR/releases/bad-release"
cp -a "$WORK/dist-default" "$SERVER_DIR/releases/bad-release"
rm -f "$SERVER_DIR/releases/bad-release/.deploy-passed.json"
ln -sfn releases/bad-release "$SERVER_DIR/current"
ln -sfn releases/initial "$SERVER_DIR/pending"
if run_deploy "$WORK/recover-back.log" --market testnet test-host "$SERVER_DIR"; then
  pass "next run recovered from an interrupted deploy with an unchecked current"
else
  fail "next run failed to recover from an interrupted deploy"
  cat "$WORK/recover-back.log"
fi
if grep -q "found an interrupted deploy" "$WORK/recover-back.log" && \
   grep -q "has no passed check; going back to releases/initial" "$WORK/recover-back.log" && \
   grep -q "Restored current -> releases/initial" "$WORK/recover-back.log"; then
  pass "next run reported the server state and went back to the last good release"
else
  fail "recovery did not report and go back safely"
  cat "$WORK/recover-back.log"
fi
if [ "$(readlink "$SERVER_DIR/current")" = releases/initial ] || [ -f "$SERVER_DIR/current/.deploy-passed.json" ]; then
  pass "recovered deploy ended on a checked release"
else
  fail "recovered deploy ended on an unchecked release"
fi

# Passed current with a pending link goes forward cleanly.
cp -a "$WORK/dist-default" "$WORK/good-release"
printf '{"release":"good","checkedAt":"2026-12-23T17:00:00Z"}\n' >"$WORK/good-release/.deploy-passed.json"
reset_server_with_dist "$WORK/dist-default"
cp -a "$WORK/good-release" "$SERVER_DIR/releases/good-release"
ln -sfn releases/good-release "$SERVER_DIR/current"
ln -sfn releases/initial "$SERVER_DIR/pending"
if run_deploy "$WORK/recover-forward.log" --market testnet test-host "$SERVER_DIR"; then
  pass "next run recovered forward from an interrupted deploy with a checked current"
else
  fail "next run failed to recover forward"
  cat "$WORK/recover-forward.log"
fi
if grep -q "passed its check before the interruption; going forward" "$WORK/recover-forward.log"; then
  pass "next run said the checked current would be kept and pending completed"
else
  fail "recovery forward did not explain the state"
  cat "$WORK/recover-forward.log"
fi
if [ "$(readlink "$SERVER_DIR/previous")" = releases/good-release ] && [ ! -e "$SERVER_DIR/pending" ]; then
  pass "recovery forward recorded the previous release and cleared pending"
else
  fail "recovery forward did not finish previous and pending"
fi

# Signal interruption: terminate during the public check and verify the return.
reset_server_with_dist "$WORK/dist-default"
cat >"$WORK/slow-server.mjs" <<'EOF'
import http from "node:http";
const server = http.createServer((req, res) => {
  setTimeout(() => {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end("<!doctype html><html><head><title>Slow</title></head><body>slow</body></html>");
  }, 500);
});
server.listen(0, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${server.address().port}`);
});
EOF
node "$WORK/slow-server.mjs" >"$WORK/slow-server.log" 2>&1 &
SLOW_PID=$!
for _ in $(seq 1 50); do
  if grep -q '^http://127\.0\.0\.1:[0-9]\+$' "$WORK/slow-server.log" 2>/dev/null; then break; fi
  sleep 0.1
done
SLOW_URL=$(head -n 1 "$WORK/slow-server.log")
SLOW_TARGET_BEFORE=$(readlink "$SERVER_DIR/current")
(
  cd "$FIXTURE" && PATH="$WORK/bin:$PATH" PUBLIC_URL="$SLOW_URL" exec "$DEPLOY_SCRIPT" --market testnet test-host "$SERVER_DIR"
) >"$WORK/signal.log" 2>&1 &
DEPLOY_PID=$!
switched=0
for _ in $(seq 1 200); do
  if [ "$(readlink "$SERVER_DIR/current" 2>/dev/null || true)" != "$SLOW_TARGET_BEFORE" ]; then
    switched=1
    break
  fi
  if ! kill -0 "$DEPLOY_PID" 2>/dev/null; then break; fi
  sleep 0.05
done
if [ "$switched" = 1 ] && [ -s "$SERVER_DIR/.deploy-lock/owner" ] && [ -s "$SERVER_DIR/.deploy-lock/time" ]; then
  pass "live deploy lock folder has non-empty owner and time files"
else
  fail "live deploy lock folder is missing owner or time (switched=$switched)"
fi
if [ "$switched" = 1 ]; then
  kill -TERM "$DEPLOY_PID" 2>/dev/null || true
fi
wait "$DEPLOY_PID" 2>/dev/null || true
kill "$SLOW_PID" 2>/dev/null || true
wait "$SLOW_PID" 2>/dev/null || true
if [ ! -e "$SERVER_DIR/.deploy-lock" ]; then
  pass "signal recovery removed the deploy lock folder"
else
  fail "signal recovery left the deploy lock folder behind"
fi
if [ "$switched" = 1 ] && [ "$(readlink "$SERVER_DIR/current")" = "$SLOW_TARGET_BEFORE" ]; then
  pass "SIGTERM during the public check restored current after checking the public page"
else
  fail "SIGTERM during the public check did not restore current (switched=$switched current=$(readlink "$SERVER_DIR/current" 2>/dev/null || true))"
  cat "$WORK/signal.log"
fi
if grep -q "Restored current -> $SLOW_TARGET_BEFORE" "$WORK/signal.log"; then
  pass "signal recovery printed Restored only after reading the link back and checking the page"
else
  fail "signal recovery did not print the verified Restored line"
  cat "$WORK/signal.log"
fi

# 16. --rollback uses pending first.
cp -a "$WORK/good-release" "$WORK/pending-target"
reset_server_with_dist "$WORK/dist-default"
cp -a "$WORK/pending-target" "$SERVER_DIR/releases/pending-target"
cp -a "$WORK/dist-default" "$SERVER_DIR/releases/unchecked-current"
rm -f "$SERVER_DIR/releases/unchecked-current/.deploy-passed.json"
ln -sfn releases/pending-target "$SERVER_DIR/pending"
ln -sfn releases/unchecked-current "$SERVER_DIR/current"
ln -sfn releases/initial "$SERVER_DIR/previous"
if ( cd "$FIXTURE" && PATH="$WORK/bin:$PATH" PUBLIC_URL="$BODY_URL" "$DEPLOY_SCRIPT" --rollback test-host "$SERVER_DIR" ) >"$WORK/rollback-pending.log" 2>&1; then
  pass "rollback exit 0 with an interrupted deploy"
else
  fail "rollback failed with an interrupted deploy"
  cat "$WORK/rollback-pending.log"
fi
if [ "$(readlink "$SERVER_DIR/current")" = releases/pending-target ] && [ ! -e "$SERVER_DIR/pending" ]; then
  pass "rollback used pending before previous after an interrupted deploy"
else
  fail "rollback did not use pending first (current=$(readlink "$SERVER_DIR/current" 2>/dev/null || true))"
fi
if grep -q "using pending target releases/pending-target before previous" "$WORK/rollback-pending.log" && \
   grep -q "Restored current -> releases/pending-target" "$WORK/rollback-pending.log"; then
  pass "rollback named pending and printed Restored after verification"
else
  fail "rollback log did not show pending-first and verified restore"
  cat "$WORK/rollback-pending.log"
fi

# 17. Every possible dropped ssh call keeps the public page up and checked.
# Each call is tried twice: dropped before the command runs, and run on the
# server with the reply lost.
reset_fixture
reset_server_with_dist "$WORK/dist-default"
COUNT_FILE="$WORK/ssh-count"
ARGS_FILE="$WORK/ssh-args"
rm -f "$COUNT_FILE" "$ARGS_FILE"
: >"$COUNT_FILE"
if FAKE_SSH_COUNT_FILE="$COUNT_FILE" FAKE_SSH_ARGS_FILE="$ARGS_FILE" FAKE_SSH_FAIL_AT="" run_deploy "$WORK/count.log" --market testnet test-host "$SERVER_DIR"; then
  pass "counting deploy over the ssh stand-in exited 0"
else
  fail "counting deploy over the ssh stand-in failed"
  cat "$WORK/count.log"
fi
MAX_CALLS=$(cat "$COUNT_FILE" 2>/dev/null || echo 0)
if [ "$MAX_CALLS" -ge 10 ]; then
  pass "deploy made $MAX_CALLS ssh calls in a good run"
else
  fail "deploy made unexpectedly few ssh calls: $MAX_CALLS"
fi
args_bad=0
if [ ! -s "$ARGS_FILE" ]; then
  args_bad=1
else
  while IFS= read -r args_line; do
    case "$args_line" in
      *"-o ConnectTimeout=10"*"-o ServerAliveInterval=5"*"-o ServerAliveCountMax=3"*) ;;
      *) args_bad=1 ;;
    esac
  done <"$ARGS_FILE"
  if [ "$(wc -l <"$ARGS_FILE" | tr -d ' ')" != "$MAX_CALLS" ]; then
    args_bad=1
  fi
fi
if [ "$args_bad" = 0 ]; then
  pass "every ssh call sets ConnectTimeout 10, ServerAliveInterval 5 and ServerAliveCountMax 3"
else
  fail "an ssh call is missing the connect or keep-alive timeout options"
  cat "$ARGS_FILE" 2>/dev/null || true
fi

cat >"$WORK/monitor.mjs" <<'EOF'
import https from "node:https";
const base = process.argv[2];
let stop = false;
process.on("SIGTERM", () => { stop = true; });
function once() {
  return new Promise((resolve) => {
    const req = https.get(new URL("/", base), { headers: { accept: "*/*" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.setTimeout(2000, () => req.destroy(new Error("timeout")));
    req.on("error", (error) => resolve(`error:${error.message}`));
  });
}
while (!stop) {
  const status = await once();
  if (status !== 200) {
    console.error(`public page status ${status}`);
    process.exit(2);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}
process.exit(0);
EOF

drop_failures=0
for mode in drop-before ran-reply-lost; do
  for fail_at in $(seq 1 "$MAX_CALLS"); do
    reset_fixture
    reset_server_with_dist "$WORK/dist-default"
    rm -f "$COUNT_FILE"
    : >"$COUNT_FILE"
    log="$WORK/$mode-$fail_at.log"
    node "$WORK/monitor.mjs" "$BODY_URL" >"$WORK/monitor-$mode-$fail_at.log" 2>&1 &
    MONITOR_PID=$!
    sleep 0.1
    if [ "$mode" = "drop-before" ]; then
      FAKE_SSH_COUNT_FILE="$COUNT_FILE" FAKE_SSH_FAIL_AT="$fail_at" run_deploy "$log" --market testnet test-host "$SERVER_DIR"
    else
      FAKE_SSH_COUNT_FILE="$COUNT_FILE" FAKE_SSH_LOST_REPLY_AT="$fail_at" run_deploy "$log" --market testnet test-host "$SERVER_DIR"
    fi
    drop_rc=$?
    sleep 0.1
    kill "$MONITOR_PID" 2>/dev/null || true
    wait "$MONITOR_PID" 2>/dev/null
    monitor_rc=$?
    MONITOR_PID=""
    final_target=$(readlink "$SERVER_DIR/current" 2>/dev/null || true)
    final_ok=0
    if [ -n "$final_target" ] && [ -d "$SERVER_DIR/$final_target" ]; then
      if [ "$final_target" = "releases/initial" ] || [ -f "$SERVER_DIR/$final_target/.deploy-passed.json" ]; then
        final_ok=1
      fi
    fi
    live_named=0
    if grep -qE "Restored current -> |is live at |current is still |current -> " "$log"; then
      live_named=1
    fi
    page_status=$(node -e '
const https = require("node:https");
const req = https.get(process.argv[1], (res) => {
  res.resume();
  res.on("end", () => { process.stdout.write(String(res.statusCode)); process.exit(0); });
});
req.setTimeout(5000, () => req.destroy(new Error("timeout")));
req.on("error", (error) => { process.stdout.write("error:" + error.message); process.exit(0); });
' "$BODY_URL/")
    case_ok=1
    if [ "$monitor_rc" -ne 0 ] || ! grep -q '^200$' <<<"$page_status"; then
      case_ok=0
    fi
    if [ "$final_ok" != 1 ]; then
      if [ "$drop_rc" -eq 0 ] || [ "$live_named" != 1 ]; then
        case_ok=0
      fi
    fi
    if [ "$case_ok" != 1 ]; then
      fail "$mode ssh failure at call $fail_at left the site bad (deploy_rc=$drop_rc monitor_rc=$monitor_rc page=$page_status current=$final_target live_named=$live_named)"
      tail -n 30 "$log"
      cat "$WORK/monitor-$mode-$fail_at.log"
      drop_failures=$((drop_failures + 1))
    fi
    if [ -e "$SERVER_DIR/.deploy-lock" ]; then
      fail "$mode ssh failure at call $fail_at left the deploy lock behind"
      drop_failures=$((drop_failures + 1))
      rm -f "$SERVER_DIR/.deploy-lock/owner" "$SERVER_DIR/.deploy-lock/time" "$SERVER_DIR/.deploy-lock/token" 2>/dev/null || true
      rmdir "$SERVER_DIR/.deploy-lock" 2>/dev/null || true
    fi
  done
done
if [ "$drop_failures" -eq 0 ]; then
  pass "all $MAX_CALLS dropped-before and all $MAX_CALLS ran-reply-lost ssh calls kept public 200 on a checked release or named the live release"
else
  fail "$drop_failures dropped ssh calls left a bad public page or lock"
fi

# 16b. --rollback refuses a previous pointer that equals current.
reset_server_with_dist "$WORK/dist-default"
ln -sfn releases/initial "$SERVER_DIR/previous"
if ( cd "$FIXTURE" && PATH="$WORK/bin:$PATH" PUBLIC_URL="$BODY_URL" "$DEPLOY_SCRIPT" --rollback test-host "$SERVER_DIR" ) >"$WORK/rollback-same.log" 2>&1; then
  fail "rollback accepted a previous pointer equal to current"
else
  pass "rollback refused a previous pointer equal to current"
fi
if grep -q "no release to roll back to" "$WORK/rollback-same.log" && [ "$(readlink "$SERVER_DIR/current")" = releases/initial ]; then
  pass "same-target rollback refusal explains the reason and changes nothing"
else
  fail "same-target rollback refusal is unclear or changed current"
  cat "$WORK/rollback-same.log"
fi

# 16c. A public page that breaks off halfway is not a restored page.
cat >"$WORK/cut-server.mjs" <<'EOF'
import http from "node:http";
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html", "Content-Length": "5000" });
  res.write("<!doctype html><html><head><title>Half</title>", () => req.socket.destroy());
});
server.listen(0, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${server.address().port}`);
});
EOF
node "$WORK/cut-server.mjs" >"$WORK/cut-server.log" 2>&1 &
CUT_PID=$!
for _ in $(seq 1 50); do
  if grep -q '^http://127\.0\.0\.1:[0-9]\+$' "$WORK/cut-server.log" 2>/dev/null; then break; fi
  sleep 0.1
done
cp -a "$WORK/dist-default" "$SERVER_DIR/releases/older"
ln -sfn releases/older "$SERVER_DIR/previous"
if ( cd "$FIXTURE" && PATH="$WORK/bin:$PATH" PUBLIC_URL="$(head -n 1 "$WORK/cut-server.log")" "$DEPLOY_SCRIPT" --rollback test-host "$SERVER_DIR" ) >"$WORK/rollback-cut.log" 2>&1; then
  fail "rollback called a page that breaks off halfway restored"
else
  pass "rollback refused to call a page that breaks off halfway restored"
fi
if grep -q "the public page check failed" "$WORK/rollback-cut.log" && ! grep -q "Restored current" "$WORK/rollback-cut.log"; then
  pass "broken-off page is reported as a failed public page check"
else
  fail "broken-off page is not reported"
  cat "$WORK/rollback-cut.log"
fi
kill "$CUT_PID" 2>/dev/null || true
wait "$CUT_PID" 2>/dev/null || true

# 17b. Lost switch replies and Ctrl-C during a failing public check must not
# leave an unchecked release live, and must leave no lock behind.
cat >"$WORK/bad-server.mjs" <<'EOF'
import http from "node:http";
const server = http.createServer((req, res) => {
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end("<!doctype html><html><head><title>Bad release</title></head><body>bad</body></html>");
});
server.listen(0, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${server.address().port}`);
});
EOF
node "$WORK/bad-server.mjs" >"$WORK/bad-server.log" 2>&1 &
BAD_PID=$!
for _ in $(seq 1 50); do
  if grep -q '^http://127\.0\.0\.1:[0-9]\+$' "$WORK/bad-server.log" 2>/dev/null; then break; fi
  sleep 0.1
done
BAD_URL=$(head -n 1 "$WORK/bad-server.log")

# Lost reply after the switch ran, with a failing public check.
reset_fixture
reset_server_with_dist "$WORK/dist-default"
FAKE_SSH_LOST_REPLY_MATCH='exit 42' run_deploy "$WORK/lost-switch-bad.log" --market testnet test-host "$SERVER_DIR"
LOST_SWITCH_RC=$?
if [ "$LOST_SWITCH_RC" -ne 0 ] && [ "$(readlink "$SERVER_DIR/current" 2>/dev/null || true)" = releases/initial ] && \
   grep -q "Restored current -> releases/initial" "$WORK/lost-switch-bad.log" && [ ! -e "$SERVER_DIR/.deploy-lock" ]; then
  pass "lost switch reply with a failing public check restored the previous release and removed the lock"
else
  fail "lost switch reply with a failing public check left a bad state (rc=$LOST_SWITCH_RC current=$(readlink "$SERVER_DIR/current" 2>/dev/null || true))"
  cat "$WORK/lost-switch-bad.log"
fi
if run_verify >"$WORK/verify-lost-switch.log" 2>&1; then
  pass "nginx serves a checked release after a lost switch reply with a failing public check"
else
  fail "nginx verification failed after a lost switch reply with a failing public check"
  cat "$WORK/verify-lost-switch.log"
fi

# Ctrl-C while the switch call is returning.
reset_fixture
reset_server_with_dist "$WORK/dist-default"
CC_MARKER="$WORK/cc-switch.marker"
rm -f "$CC_MARKER"
(
  cd "$FIXTURE" && PATH="$WORK/bin:$PATH" DEPLOY_TRANSPORT=ssh \
    FAKE_SSH_PAUSE_AFTER_MATCH='exit 42' FAKE_SSH_PAUSE_SECONDS=0.8 \
    FAKE_SSH_PAUSE_MARKER="$CC_MARKER" PUBLIC_URL="$BAD_URL" \
    exec "$DEPLOY_SCRIPT" --market testnet test-host "$SERVER_DIR"
) >"$WORK/cc-switch.log" 2>&1 &
CC_PID=$!
cc_marker_seen=0
for _ in $(seq 1 200); do
  if [ -f "$CC_MARKER" ]; then cc_marker_seen=1; break; fi
  if ! kill -0 "$CC_PID" 2>/dev/null; then break; fi
  sleep 0.05
done
if [ "$cc_marker_seen" = 1 ]; then kill -INT "$CC_PID" 2>/dev/null || true; fi
wait "$CC_PID" 2>/dev/null
CC_RC=$?
if [ "$cc_marker_seen" = 1 ] && [ "$CC_RC" -ne 0 ] && \
   [ "$(readlink "$SERVER_DIR/current" 2>/dev/null || true)" = releases/initial ] && \
   grep -q "Restored current -> releases/initial" "$WORK/cc-switch.log" && [ ! -e "$SERVER_DIR/.deploy-lock" ]; then
  pass "Ctrl-C while the switch call is returning restored current and removed the lock"
else
  fail "Ctrl-C while the switch call is returning left a bad state (marker=$cc_marker_seen rc=$CC_RC current=$(readlink "$SERVER_DIR/current" 2>/dev/null || true))"
  cat "$WORK/cc-switch.log"
fi
if run_verify >"$WORK/verify-cc-switch.log" 2>&1; then
  pass "nginx serves a checked release after Ctrl-C while the switch call is returning"
else
  fail "nginx verification failed after Ctrl-C while the switch call is returning"
  cat "$WORK/verify-cc-switch.log"
fi

# Ctrl-C just after "switching current back".
reset_fixture
reset_server_with_dist "$WORK/dist-default"
CC_MARKER="$WORK/cc-back.marker"
rm -f "$CC_MARKER"
(
  cd "$FIXTURE" && PATH="$WORK/bin:$PATH" DEPLOY_TRANSPORT=ssh \
    FAKE_SSH_PAUSE_BEFORE_MATCH="ln -sfn 'releases/initial' '$SERVER_DIR/current.tmp." \
    FAKE_SSH_PAUSE_SECONDS=0.6 FAKE_SSH_PAUSE_MARKER="$CC_MARKER" \
    PUBLIC_URL="$BAD_URL" exec "$DEPLOY_SCRIPT" --market testnet test-host "$SERVER_DIR"
) >"$WORK/cc-back.log" 2>&1 &
CC_PID=$!
cc_marker_seen=0
for _ in $(seq 1 400); do
  if [ -f "$CC_MARKER" ]; then cc_marker_seen=1; break; fi
  if ! kill -0 "$CC_PID" 2>/dev/null; then break; fi
  sleep 0.05
done
if [ "$cc_marker_seen" = 1 ]; then kill -INT "$CC_PID" 2>/dev/null || true; fi
wait "$CC_PID" 2>/dev/null
CC_RC=$?
if [ "$cc_marker_seen" = 1 ] && [ "$CC_RC" -ne 0 ] && \
   [ "$(readlink "$SERVER_DIR/current" 2>/dev/null || true)" = releases/initial ] && \
   grep -q "switching current back" "$WORK/cc-back.log" && \
   grep -q "Restored current -> releases/initial" "$WORK/cc-back.log" && [ ! -e "$SERVER_DIR/.deploy-lock" ]; then
  pass "Ctrl-C just after switching current back restored current and removed the lock"
else
  fail "Ctrl-C just after switching current back left a bad state (marker=$cc_marker_seen rc=$CC_RC current=$(readlink "$SERVER_DIR/current" 2>/dev/null || true))"
  cat "$WORK/cc-back.log"
fi
if run_verify >"$WORK/verify-cc-back.log" 2>&1; then
  pass "nginx serves a checked release after Ctrl-C just after switching current back"
else
  fail "nginx verification failed after Ctrl-C just after switching current back"
  cat "$WORK/verify-cc-back.log"
fi

# Two Ctrl-C signals 0.1 s apart during the public check.
node "$WORK/slow-server.mjs" >"$WORK/slow-server2.log" 2>&1 &
SLOW_PID2=$!
for _ in $(seq 1 50); do
  if grep -q '^http://127\.0\.0\.1:[0-9]\+$' "$WORK/slow-server2.log" 2>/dev/null; then break; fi
  sleep 0.1
done
SLOW_URL2=$(head -n 1 "$WORK/slow-server2.log")
reset_fixture
reset_server_with_dist "$WORK/dist-default"
(
  cd "$FIXTURE" && PATH="$WORK/bin:$PATH" DEPLOY_TRANSPORT=ssh \
    PUBLIC_URL="$SLOW_URL2" exec "$DEPLOY_SCRIPT" --market testnet test-host "$SERVER_DIR"
) >"$WORK/cc-twice.log" 2>&1 &
CC_PID=$!
cc_checking=0
for _ in $(seq 1 400); do
  if grep -q "checking public address" "$WORK/cc-twice.log" 2>/dev/null && \
     [ "$(readlink "$SERVER_DIR/current" 2>/dev/null || true)" != releases/initial ]; then
    cc_checking=1
    break
  fi
  if ! kill -0 "$CC_PID" 2>/dev/null; then break; fi
  sleep 0.05
done
if [ "$cc_checking" = 1 ]; then
  sleep 0.15
  kill -INT "$CC_PID" 2>/dev/null || true
  sleep 0.1
  kill -INT "$CC_PID" 2>/dev/null || true
fi
wait "$CC_PID" 2>/dev/null
CC_RC=$?
kill "$SLOW_PID2" 2>/dev/null || true
wait "$SLOW_PID2" 2>/dev/null || true
if [ "$cc_checking" = 1 ] && [ "$CC_RC" -ne 0 ] && \
   [ "$(readlink "$SERVER_DIR/current" 2>/dev/null || true)" = releases/initial ] && \
   grep -q "Restored current -> releases/initial" "$WORK/cc-twice.log" && [ ! -e "$SERVER_DIR/.deploy-lock" ]; then
  pass "two Ctrl-C signals 0.1s apart during the public check restored current and removed the lock"
else
  fail "two Ctrl-C signals during the public check left a bad state (checking=$cc_checking rc=$CC_RC current=$(readlink "$SERVER_DIR/current" 2>/dev/null || true))"
  cat "$WORK/cc-twice.log"
fi
if run_verify >"$WORK/verify-cc-twice.log" 2>&1; then
  pass "nginx serves a checked release after two Ctrl-C signals during the public check"
else
  fail "nginx verification failed after two Ctrl-C signals during the public check"
  cat "$WORK/verify-cc-twice.log"
fi
kill "$BAD_PID" 2>/dev/null || true
wait "$BAD_PID" 2>/dev/null || true

# 18. MARKET=fresh with four-loan evidence builds, deploys and checks; the served file must agree.
reset_fixture
node "$SCRIPT_DIR/made-up-markets.mjs" "$ROOT" "$SOURCE" || die "could not write the made-up market files"
mv "$SOURCE/web/src/sandbox/market.testnet.json" "$WORK/sandbox-market.json"
if build_release "$WORK/dist-fresh" fresh; then
  pass "MARKET=fresh build with four-loan evidence succeeded"
else
  fail "MARKET=fresh build with four-loan evidence failed"
  tail -n 40 "$WORK/dist-fresh.log"
fi
if cmp -s "$WORK/dist-fresh/deployments/loan-evidence.json" "$SOURCE/deployments/loan-evidence.json"; then
  pass "MARKET=fresh bundle includes the four-loan evidence file"
else
  fail "MARKET=fresh bundle is missing the four-loan evidence file"
fi
FRESH_MARKET=$(node -e '
const fs = require("node:fs");
const marker = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const deployment = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const ok = marker.market === "fresh"
  && marker.poolId === deployment.contracts.pool
  && marker.coverId === deployment.contracts.cover;
process.stdout.write(ok ? "ok" : JSON.stringify(marker));
' "$WORK/dist-fresh/.release-build.json" "$WORK/dist-fresh/deployments/testnet.json")
if [ "$FRESH_MARKET" = "ok" ]; then
  pass "MARKET=fresh marker records market fresh and the fresh pool and cover ids"
else
  fail "MARKET=fresh marker is wrong: $FRESH_MARKET"
fi

set_fixture_dist "$WORK/dist-fresh"
reset_server_with_dist "$WORK/dist-fresh"
if run_deploy "$WORK/fresh-deploy.log" --market fresh test-host "$SERVER_DIR"; then
  pass "MARKET=fresh deploy with four-loan evidence passed deploy-site.sh"
else
  fail "MARKET=fresh deploy with four-loan evidence failed"
  tail -n 60 "$WORK/fresh-deploy.log"
fi
if run_verify "$WORK/dist-fresh" >"$WORK/verify-fresh.log" 2>&1; then
  pass "nginx serves the MARKET=fresh site and its loan evidence"
else
  fail "nginx verification failed for MARKET=fresh"
  cat "$WORK/verify-fresh.log"
fi
if node "$CHECK_SITE" "$BODY_URL" --dist "$WORK/dist-fresh" >"$WORK/fresh-check.log" 2>&1; then
  pass "check-site.mjs passes fresh site with --dist"
else
  fail "check-site.mjs failed fresh site with --dist"
  cat "$WORK/fresh-check.log"
fi
FRESH_CURRENT="$SERVER_DIR/current"
cp "$FRESH_CURRENT/deployments/loan-evidence.json" "$WORK/loan-evidence-backup.json"
printf '{}\n' >"$FRESH_CURRENT/deployments/loan-evidence.json"
if node "$CHECK_SITE" "$BODY_URL" --dist "$WORK/dist-fresh" >"$WORK/fresh-tamper-dist.log" 2>&1; then
  fail "check-site accepted a served loan evidence file that differs from the build"
else
  pass "check-site refused a served loan evidence file that differs from the build"
fi
if grep -q "public /deployments/loan-evidence.json is not byte for byte the build file" "$WORK/fresh-tamper-dist.log"; then
  pass "byte-for-byte loan evidence refusal names the file"
else
  fail "byte-for-byte loan evidence refusal is unclear"
  cat "$WORK/fresh-tamper-dist.log"
fi
if node "$CHECK_SITE" "$BODY_URL" >"$WORK/fresh-tamper.log" 2>&1; then
  fail "check-site accepted page ids and hashes with an empty served loan evidence file"
else
  pass "check-site refused page ids and hashes when the served loan evidence file disagrees"
fi
if grep -q "is not in any served deployment or evidence file" "$WORK/fresh-tamper.log"; then
  pass "disagreeing loan evidence refusal names the unrecorded id or hash"
else
  fail "disagreeing loan evidence refusal is unclear"
  cat "$WORK/fresh-tamper.log"
fi
cp "$WORK/loan-evidence-backup.json" "$FRESH_CURRENT/deployments/loan-evidence.json"

# 19. The judge sandbox: nine routes, its public market file, and the way back.
mv "$WORK/sandbox-market.json" "$SOURCE/web/src/sandbox/market.testnet.json"
if build_release "$WORK/dist-sandbox" fresh; then
  pass "release build with a deployed sandbox succeeded"
else
  fail "release build with a deployed sandbox failed"
  tail -n 40 "$WORK/dist-sandbox.log"
fi
if [ -f "$WORK/dist-sandbox/try/index.html" ] && \
   cmp -s "$WORK/dist-sandbox/deployments/sandbox.json" "$SOURCE/web/src/sandbox/market.testnet.json" && \
   [ ! -e "$WORK/dist-fresh/try" ] && [ ! -e "$WORK/dist-fresh/deployments/sandbox.json" ]; then
  pass "sandbox bundle holds /try and the public market file, and the bundle without a market holds neither"
else
  fail "sandbox bundle is missing /try or its market file, or the bundle without a market has one"
fi

# Stands between the check and nginx and spoils one sandbox answer.
cat >"$WORK/sandbox-fault.mjs" <<'EOF'
import http from "node:http";
import https from "node:https";
const [target, fault] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  const pathname = fault === "home-for-try" && req.url === "/try" ? "/" : req.url;
  https.get(new URL(pathname, target), (answer) => {
    const chunks = [];
    answer.on("data", (chunk) => chunks.push(chunk));
    answer.on("end", () => {
      let body = Buffer.concat(chunks);
      if (fault === "changed-market" && req.url === "/deployments/sandbox.json" && answer.statusCode === 200) {
        body = Buffer.concat([body, Buffer.from("\n")]);
      }
      const headers = { ...answer.headers, "content-length": body.length };
      delete headers["transfer-encoding"];
      res.writeHead(answer.statusCode, headers);
      res.end(body);
    });
  });
});
server.listen(0, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${server.address().port}`);
});
EOF

set_fixture_dist "$WORK/dist-sandbox"
reset_server_with_dist "$WORK/dist-fresh"
while IFS='|' read -r fault reason; do
  node "$WORK/sandbox-fault.mjs" "$BODY_URL" "$fault" >"$WORK/$fault.url" 2>&1 </dev/null &
  FAULT_PID=$!
  for _ in $(seq 1 50); do
    if grep -q '^http://127\.0\.0\.1:[0-9]\+$' "$WORK/$fault.url" 2>/dev/null; then break; fi
    sleep 0.1
  done
  if DEPLOY_PUBLIC_URL=$(head -n 1 "$WORK/$fault.url") run_deploy "$WORK/$fault.log" --market fresh test-host "$SERVER_DIR" </dev/null; then
    fail "deploy accepted a public sandbox with the fault $fault"
  else
    pass "deploy refused a public sandbox with the fault $fault"
  fi
  kill "$FAULT_PID" 2>/dev/null || true
  wait "$FAULT_PID" 2>/dev/null || true
  # No other line may be there, or the case proves something else.
  if [ "$(sed -n '/checking public address/,/public check failed/p' "$WORK/$fault.log" | sed '1d;$d')" = "$(printf '%b' "$reason")" ]; then
    pass "public check named only the fault $fault"
  else
    fail "public check did not name only the fault $fault"
    cat "$WORK/$fault.log"
  fi
  if [ "$(readlink "$SERVER_DIR/current")" = releases/initial ] && \
     grep -q "Restored current -> releases/initial" "$WORK/$fault.log" && \
     [ ! -e "$SERVER_DIR/pending" ] && [ ! -e "$SERVER_DIR/.deploy-lock" ]; then
    pass "failed sandbox check ($fault) went back to the release without a sandbox"
  else
    fail "failed sandbox check ($fault) did not go back"
    cat "$WORK/$fault.log"
  fi
  if run_verify "$WORK/dist-fresh" >"$WORK/verify-$fault.log" 2>&1 </dev/null; then
    pass "nginx serves the earlier release whole after $fault, with 404 at /try and its market file"
  else
    fail "nginx does not serve the earlier release whole after $fault"
    cat "$WORK/verify-$fault.log"
  fi
done <<'EOF'
changed-market|public /deployments/sandbox.json is not byte for byte the build file deployments/sandbox.json
home-for-try|route /try: expected title "Try to stop a loan · Perihelion", got "Covered loans on Stellar testnet · Perihelion"\nroute /try: title "Covered loans on Stellar testnet · Perihelion" is shared with /
EOF

if run_deploy "$WORK/sandbox-deploy.log" --market fresh test-host "$SERVER_DIR"; then
  pass "deploy with a sandbox passed deploy-site.sh"
else
  fail "deploy with a sandbox failed"
  tail -n 60 "$WORK/sandbox-deploy.log"
fi
if [ "$(grep -c '^OK http.*: 9 routes, ' "$WORK/sandbox-deploy.log")" = 2 ]; then
  pass "check-site.mjs checked nine routes on the local copy and on the public address"
else
  fail "check-site.mjs did not check nine routes twice"
  grep '^OK ' "$WORK/sandbox-deploy.log" || true
fi
if run_verify "$WORK/dist-sandbox" >"$WORK/verify-sandbox.log" 2>&1 && \
   grep -q '^OK nginx site checks: 9 routes' "$WORK/verify-sandbox.log"; then
  pass "nginx serves nine routes and the sandbox market file with the five headers and no cache"
else
  fail "nginx verification failed for the sandbox"
  cat "$WORK/verify-sandbox.log"
fi
if ( cd "$FIXTURE" && PATH="$WORK/bin:$PATH" PUBLIC_URL="$BODY_URL" "$DEPLOY_SCRIPT" --rollback test-host "$SERVER_DIR" ) >"$WORK/sandbox-rollback.log" 2>&1 && \
   [ "$(readlink "$SERVER_DIR/current")" = releases/initial ] && \
   run_verify "$WORK/dist-fresh" >"$WORK/verify-sandbox-rollback.log" 2>&1; then
  pass "rollback from the sandbox release takes /try and its market file away again"
else
  fail "rollback from the sandbox release failed"
  cat "$WORK/sandbox-rollback.log" "$WORK/verify-sandbox-rollback.log" 2>/dev/null || true
fi

printf '\n%d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
