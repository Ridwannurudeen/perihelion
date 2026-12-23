#!/usr/bin/env bash
# End-to-end test for the Perihelion site deploy against a throwaway nginx
# container on this PC.
#
# Usage: bash scripts/release/test-deploy.sh
#
# Builds a release bundle, creates a throwaway git fixture whose HEAD is on
# main, starts one throwaway nginx container named perihelion-golive on its own
# port, and proves: nginx headers and routing for every route, asset and the
# 404; a good deploy; a failed public check with automatic return; rollback;
# dry run changes nothing; and every refusal gate. The container is removed at
# the end.

set -u -o pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
DEPLOY_SCRIPT="$SCRIPT_DIR/deploy-site.sh"
NGINX_CONF_SOURCE="$ROOT/deploy/nginx/perihelion.conf.example"
CONTAINER=perihelion-golive
PORT=${TEST_PORT:-18080}
IMAGE=${NGINX_IMAGE:-nginx:alpine}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/perihelion-golive-test.XXXXXX")
SERVER_DIR="$WORK/server"
FIXTURE="$WORK/fixture"
PASSED=0
FAILED=0

cleanup() {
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

for tool in node npm git docker; do
  command -v "$tool" >/dev/null 2>&1 || die "missing required tool: $tool"
done

printf 'Memory before container:\n'
free -m | head -n 2 || true

cd "$ROOT/web" || die "cannot enter web"
[ -d node_modules ] || die "web/node_modules is missing; run npm ci in web first"
echo "== building release bundle"
if ! RELEASE_BUILD=1 SITE_URL=https://release.example npm run build >"$WORK/build.log" 2>&1; then
  tail -n 40 "$WORK/build.log"
  die "web release build failed"
fi
[ -f "$ROOT/web/dist/.release-build.json" ] || die "release build did not write .release-build.json"

mkdir -p "$FIXTURE/web" "$SERVER_DIR/releases"
cp -a "$ROOT/web/dist" "$FIXTURE/web/dist"
cd "$FIXTURE" || die "cannot enter fixture"
git init -q -b main
git config user.name "Perihelion Test"
git config user.email "test@example.invalid"
git config commit.gpgsign false
git add -A
git commit -qm "release fixture"
BASE=$(git rev-parse HEAD)

cp "$NGINX_CONF_SOURCE" "$WORK/perihelion.conf"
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

docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
echo "== starting throwaway nginx container $CONTAINER on 127.0.0.1:$PORT"
if ! docker run -d --name "$CONTAINER" \
  -p "127.0.0.1:${PORT}:80" \
  -v "$SERVER_DIR:/srv/perihelion:ro" \
  -v "$WORK/nginx.conf:/etc/nginx/nginx.conf:ro" \
  -v "$WORK/perihelion.conf:/etc/nginx/conf.d/perihelion.conf:ro" \
  "$IMAGE" >/dev/null; then
  die "could not start nginx container $IMAGE"
fi
BODY_URL="http://127.0.0.1:${PORT}"
ready=0
for _ in $(seq 1 240); do
  if node -e '
const http = require("node:http");
http.get(process.argv[1], (res) => { res.resume(); process.exit(res.statusCode === 404 ? 0 : 1); })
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

cat >"$WORK/verify-site.mjs" <<'EOF'
import http from "node:http";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const base = new URL(process.argv[2]);
const dist = path.resolve(process.argv[3]);
const repo = process.env.REPO_ROOT;
const moduleUrl = pathToFileURL(path.join(repo, "scripts/release/check-site.mjs")).href;
const { readExpectedSecurityHeaders, ROUTES } = await import(moduleUrl);
const expected = [...readExpectedSecurityHeaders().values()];
const failures = [];

function get(pathname, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      new URL(pathname, base),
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

const hashedAsset = /^\/assets\/.+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;

for (const [route] of ROUTES) {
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
for (const rel of assets) {
  const pathname = `/assets/${rel}`;
  const res = await get(pathname);
  const label = `asset ${pathname}`;
  if (res.status !== 200) failures.push(`${label}: expected 200, got ${res.status}`);
  checkHeaders(label, res);
  if (hashedAsset.test(pathname)) {
    const value = cacheHeader(res);
    if (!/max-age=31536000/.test(value)) failures.push(`${label}: expected long cache, got ${JSON.stringify(value)}`);
    if (!gzipCandidate && rel.endsWith(".js") && statSync(path.join(dist, "assets", rel)).size > 1024) {
      gzipCandidate = pathname;
    }
  } else {
    expectNoCache(label, res);
  }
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

const missing = await get("/__nginx_missing_page__");
if (missing.status !== 404) failures.push(`404 page: expected 404, got ${missing.status}`);
if (!/Page not found/i.test(missing.body)) failures.push("404 page: body does not contain Page not found");
if (!/<title>Page not found · Perihelion<\/title>/i.test(missing.body)) failures.push("404 page: wrong title");
expectNoCache("404 page", missing);
checkHeaders("404 page", missing);

for (const pathname of [
  "/_headers",
  "/_redirects",
  "/.release-build.json",
  "/deployments/local.json",
  "/assets/missing.js.map",
]) {
  const res = await get(pathname);
  if (res.status !== 404) failures.push(`denied ${pathname}: expected 404, got ${res.status}`);
  checkHeaders(`denied ${pathname}`, res);
}

if (failures.length > 0) {
  for (const line of failures) console.error(line);
  process.exit(1);
}
console.log(`OK nginx site checks: ${ROUTES.length} routes, ${assets.length} assets, 404 and denied paths`);
EOF

SITE_URL_BAD="http://127.0.0.1:1"

run_deploy() {
  local log=$1
  shift
  ( cd "$FIXTURE" && DEPLOY_TRANSPORT=local PUBLIC_URL="${DEPLOY_PUBLIC_URL:-$BODY_URL}" \
      "$DEPLOY_SCRIPT" "$@" ) >"$log" 2>&1
}

run_verify() {
  ( cd "$FIXTURE" && REPO_ROOT="$ROOT" node "$WORK/verify-site.mjs" "$BODY_URL" "$FIXTURE/web/dist" )
}

snapshot() {
  ( cd "$SERVER_DIR" && {
    find . -maxdepth 6 -printf '%y %p %l\n' | sort
    find . -type f -exec sha256sum {} + | sort
  } )
}

reset_fixture() {
  git -C "$FIXTURE" reset -q --hard "$BASE"
  git -C "$FIXTURE" clean -qfd
}

release_count() {
  find "$SERVER_DIR/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' '
}

# 1. Good deploy.
if run_deploy "$WORK/deploy1.log" test-host "$SERVER_DIR"; then
  pass "good deploy exited 0"
else
  fail "good deploy exited nonzero"
  tail -n 40 "$WORK/deploy1.log"
fi
TARGET1=$(readlink "$SERVER_DIR/current" 2>/dev/null || true)
REL1=${TARGET1#releases/}
if [[ "$TARGET1" == releases/* ]] && [ -f "$SERVER_DIR/current/index.html" ]; then
  pass "good deploy created and selected releases/$REL1"
else
  fail "good deploy did not select a new release folder (current=$TARGET1)"
fi
if grep -q "deployed release" "$WORK/deploy1.log"; then
  pass "good deploy logged the deployed release"
else
  fail "good deploy log is missing the deployed release line"
fi
if run_verify >"$WORK/verify1.log" 2>&1; then
  pass "nginx serves all routes, assets and 404 with the five headers and cache policy"
else
  fail "nginx site verification failed"
  cat "$WORK/verify1.log"
fi

# 2. Second good deploy gives rollback a previous folder.
if run_deploy "$WORK/deploy2.log" test-host "$SERVER_DIR"; then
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
if [ "$(release_count)" = "2" ]; then
  pass "two release folders exist after two deploys"
else
  fail "expected 2 release folders, found $(release_count)"
fi
if [ "$(readlink "$SERVER_DIR/previous" 2>/dev/null || true)" = "$TARGET1" ]; then
  pass "previous pointer records the first release"
else
  fail "previous pointer does not record the first release"
fi

# 3. Failed public check switches back automatically.
DEPLOY_PUBLIC_URL="$SITE_URL_BAD" run_deploy "$WORK/deploy3.log" test-host "$SERVER_DIR"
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
if [ "$(release_count)" = "3" ]; then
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

# 4. Rollback returns to the previous folder.
if ( cd "$FIXTURE" && DEPLOY_TRANSPORT=local "$DEPLOY_SCRIPT" --rollback test-host "$SERVER_DIR" ) >"$WORK/rollback.log" 2>&1; then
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
if [ "$(release_count)" = "3" ] && [ -d "$SERVER_DIR/$TARGET2" ]; then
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
if run_deploy "$WORK/dryrun.log" --dry-run test-host "$SERVER_DIR"; then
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
   grep -q "public check: would run" "$WORK/dryrun.log" && \
   grep -q "on failure: would restore" "$WORK/dryrun.log"; then
  pass "dry run printed every step"
else
  fail "dry run did not print every step"
  cat "$WORK/dryrun.log"
fi

# 6. Dirty tree refused.
touch "$FIXTURE/untracked-dirty-file.txt"
BEFORE=$(snapshot)
if run_deploy "$WORK/dirty.log" test-host "$SERVER_DIR"; then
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
if run_deploy "$WORK/notmain.log" test-host "$SERVER_DIR"; then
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
git -C "$FIXTURE" add -A
git -C "$FIXTURE" commit -qm "bundle without release marker"
BEFORE=$(snapshot)
if run_deploy "$WORK/nomarker.log" test-host "$SERVER_DIR"; then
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

# 9. Bundle holding a local file refused.
printf '{"network":"local","rpcUrl":"http://localhost:8000/soroban/rpc"}\n' \
  >"$FIXTURE/web/dist/deployments/local.json"
git -C "$FIXTURE" add -A
git -C "$FIXTURE" commit -qm "bundle with local file"
BEFORE=$(snapshot)
if run_deploy "$WORK/localfile.log" test-host "$SERVER_DIR"; then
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

# 10. Failed local check refused before upload.
printf '<!doctype html><html><head><title>Broken</title></head><body>Broken</body></html>\n' \
  >"$FIXTURE/web/dist/404.html"
git -C "$FIXTURE" add -A
git -C "$FIXTURE" commit -qm "bundle with broken 404 page"
BEFORE=$(snapshot)
if run_deploy "$WORK/localcheck.log" test-host "$SERVER_DIR"; then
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

printf '\n%d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
