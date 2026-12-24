#!/usr/bin/env bash
# Rehearse the first deployment exactly as scripts/release/README.md says.
#
# Usage: bash scripts/release/test-first-deploy.sh
#
# Takes the marked command blocks out of the README and runs them, in order,
# against one throwaway Ubuntu server: nginx, a real ssh login, a second site,
# and the rules the live site had on 24 December 2026 (one folder, four of the
# five security headers, unknown paths answered with the home page). Only the
# values in the two settings blocks and the hand edit of step 3 are filled in
# here. It also breaks steps 3 and 6 halfway and goes all the way back.
#
# The site is built from made-up market files in a temporary copy. OLD_SITE may
# name a folder with the old site's files; without it a small made-up one is used.

set -u -o pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
README="$SCRIPT_DIR/README.md"
CONTAINER=perihelion-first-deploy
IMAGE=perihelion-first-deploy:1
SITE=perihelion.test
OTHER=other.test
WORK=$(mktemp -d "${TMPDIR:-/tmp}/perihelion-first-deploy.XXXXXX")
SOURCE="$WORK/source"
CHECKOUT="$WORK/home/perihelion-release"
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
  printf 'test-first-deploy: %s\n' "$1" >&2
  exit 1
}

# check <name> <log> <command...>: pass when the command succeeds.
check() {
  local name=$1 log=$2
  shift 2
  if "$@"; then
    pass "$name"
  else
    fail "$name"
    sed 's/^/    /' "$log" | tail -n 60
  fi
}

for tool in node npm git docker openssl ssh scp ssh-keygen curl unshare; do
  command -v "$tool" >/dev/null 2>&1 || die "missing required tool: $tool"
done

# --- The README's blocks -----------------------------------------------------

block() {
  local text
  text=$(awk -v mark="<!-- run: $1 -->" '
    $0 == mark { wanted = 1; next }
    wanted && /^```bash$/ { inside = 1; next }
    inside && /^```$/ { exit }
    inside { print }
  ' "$README")
  [ -n "$text" ] || die "README has no block named '$1'"
  printf '%s\n' "$text"
}

# settings <block name> NAME=value...: the block with this test's values.
settings() {
  local text pair
  text=$(block "$1")
  shift
  for pair in "$@"; do
    grep -q "^${pair%%=*}=" <<<"$text" || die "README settings have no ${pair%%=*}"
    text=$(sed "s|^${pair%%=*}=.*|$pair|" <<<"$text")
  done
  printf '%s\n' "$text"
}

SERVER_SETTINGS=$(settings "server settings" HOST=$SITE CONF=/etc/nginx/sites-available/$SITE \
  OLD_ROOT=/opt/perihelion/web CERT=/etc/letsencrypt/live/$SITE/fullchain.pem \
  KEY=/etc/letsencrypt/live/$SITE/privkey.pem ACME_ROOT=/var/www/letsencrypt \
  NEW=/srv/perihelion DEPLOY_USER=deploy BACKUP=/root/perihelion-nginx-backup) || exit 1
COMPUTER_SETTINGS=$(settings "computer settings" "SOURCE=$SOURCE" SSH_HOST=site-server HOST=$SITE \
  NEW=/srv/perihelion MARKET=fresh) || exit 1

# On the server, as a person with sudo.
server_shell() {
  docker exec -i -u owner "$CONTAINER" bash -c 'cat >/tmp/step.sh && bash /tmp/step.sh </dev/null'
}

server() {
  local log=$1 text
  text=$(block "$2") || exit 1
  printf '%s\n%s\n' "$SERVER_SETTINGS" "$text" | server_shell >"$log" 2>&1
}

# On the computer. The site's public name leads to the container inside this
# mount namespace only, so the commands use the same addresses as in real life.
computer_shell() {
  cat >"$WORK/step.sh"
  # shellcheck disable=SC2016
  HOME="$WORK/home" npm_config_cache="$NPM_CACHE" PATH="$WORK/bin:$PATH" \
    NODE_EXTRA_CA_CERTS="$WORK/ca.pem" CURL_CA_BUNDLE="$WORK/ca.pem" \
    unshare --map-root-user --mount bash -c \
    'mount --bind "$1/hosts" /etc/hosts && exec bash "$1/step.sh" </dev/null' _ "$WORK"
}

computer() {
  local log=$1 text
  text=$(block "$2") || exit 1
  { printf '%s\n' "$COMPUTER_SETTINGS"
    [ ! -d "$CHECKOUT" ] || echo 'cd ~/perihelion-release || exit 1'
    printf '%s\n' "$text"; } | computer_shell >"$log" 2>&1
}

# --- The server as it is before the first deployment --------------------------

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "== building the throwaway server image (downloads Ubuntu packages)"
  docker build -q -t "$IMAGE" - >"$WORK/image.log" 2>&1 <<'EOF' || { cat "$WORK/image.log"; die "could not build the server image"; }
FROM ubuntu:24.04
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      nginx openssh-server sudo curl ca-certificates procps >/dev/null \
 && rm -rf /var/lib/apt/lists/* && mkdir -p /run/sshd
EOF
fi

NPM_CACHE=$(npm config get cache)
mkdir -p "$WORK/bin" "$WORK/home" "$WORK/server"
ssh-keygen -q -t ed25519 -N '' -f "$WORK/key"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$SITE" \
  -keyout "$WORK/server/key.pem" -out "$WORK/ca.pem" \
  -addext "subjectAltName=DNS:$SITE,DNS:$OTHER" >/dev/null 2>&1 || die "could not create a test certificate"
cp "$WORK/ca.pem" "$WORK/server/cert.pem"
cp "$WORK/key.pub" "$WORK/server/"

if [ -n "${OLD_SITE:-}" ]; then
  cp -a "$OLD_SITE" "$WORK/server/old"
else
  mkdir -p "$WORK/server/old"/{app,assets,deployments}
  printf '<!doctype html><html><head><title>Old home</title></head><body>old</body></html>\n' >"$WORK/server/old/index.html"
  printf '<!doctype html><html><head><title>Old console</title></head><body>old</body></html>\n' >"$WORK/server/old/app/index.html"
  printf 'console.log("old");\n' >"$WORK/server/old/assets/index-AAAAAAAA.js"
  printf '{"network":"testnet"}\n' >"$WORK/server/old/deployments/testnet.json"
fi

cat >"$WORK/server/site.conf" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name $SITE;
    location ^~ /.well-known/acme-challenge/ { root /var/www/letsencrypt; }
    location / { return 301 https://\$host\$request_uri; }
}
server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name $SITE;
    ssl_certificate /etc/letsencrypt/live/$SITE/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/$SITE/privkey.pem; # managed by Certbot
    include /etc/letsencrypt/options-ssl-nginx.conf; # managed by Certbot
    access_log /var/log/nginx/$SITE.log;
    root /opt/perihelion/web;
    index index.html;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
    add_header Permissions-Policy "geolocation=(), microphone=(), camera=()" always;
    location /assets/ { expires 1y; try_files \$uri =404; }
    location /deployments/ { expires -1; try_files \$uri =404; }
    location / { try_files \$uri \$uri/index.html /index.html; }
}
EOF
cat >"$WORK/server/other.conf" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name $OTHER;
    return 301 https://\$host\$request_uri;
}
server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name $OTHER;
    ssl_certificate /etc/letsencrypt/live/$SITE/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$SITE/privkey.pem;
    root /var/www/other;
}
EOF

docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
echo "== starting the throwaway server $CONTAINER"
docker run -d --init --name "$CONTAINER" --sysctl net.ipv6.conf.all.disable_ipv6=0 \
  --add-host "$SITE:127.0.0.1" --add-host "$OTHER:127.0.0.1" "$IMAGE" sleep infinity >/dev/null \
  || die "could not start $IMAGE"
docker cp -q "$WORK/server" "$CONTAINER:/setup"
docker exec -i "$CONTAINER" bash -s >"$WORK/setup.log" 2>&1 <<EOF || { cat "$WORK/setup.log"; die "could not set up the server"; }
set -e
useradd -m -s /bin/bash owner
useradd -m -s /bin/bash deploy
echo 'owner ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/owner
install -d -o deploy -g deploy -m 700 /home/deploy/.ssh
install -o deploy -g deploy -m 600 /setup/key.pub /home/deploy/.ssh/authorized_keys
install -d /etc/letsencrypt/live/$SITE /var/www/letsencrypt /var/www/other /opt/perihelion
install -m 644 /setup/cert.pem /etc/letsencrypt/live/$SITE/fullchain.pem
install -m 600 /setup/key.pem /etc/letsencrypt/live/$SITE/privkey.pem
echo 'ssl_protocols TLSv1.2 TLSv1.3;' >/etc/letsencrypt/options-ssl-nginx.conf
cp /setup/cert.pem /usr/local/share/ca-certificates/test.crt
update-ca-certificates
cp -r /setup/old /opt/perihelion/web
chown -R root:root /opt/perihelion
echo '<!doctype html><title>Another project</title>' >/var/www/other/index.html
rm /etc/nginx/sites-enabled/default
sed -i 's/# server_tokens off;/server_tokens off;/' /etc/nginx/nginx.conf
cp /setup/site.conf /etc/nginx/sites-available/$SITE
cp /setup/other.conf /etc/nginx/sites-available/$OTHER
ln -s /etc/nginx/sites-available/$SITE /etc/nginx/sites-enabled/$SITE
ln -s /etc/nginx/sites-available/$OTHER /etc/nginx/sites-enabled/$OTHER
rm -rf /setup
nginx
/usr/sbin/sshd
EOF
ADDRESS=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$CONTAINER")
printf '127.0.0.1 localhost\n%s %s %s\n' "$ADDRESS" "$SITE" "$OTHER" >"$WORK/hosts"
cat >"$WORK/ssh_config" <<EOF
Host site-server
  HostName $ADDRESS
  User deploy
  IdentityFile $WORK/key
  IdentitiesOnly yes
  StrictHostKeyChecking accept-new
  UserKnownHostsFile $WORK/known_hosts
  LogLevel ERROR
EOF
for tool in ssh scp; do
  printf '#!/bin/sh\nexec %s -F %s "$@"\n' "$(command -v $tool)" "$WORK/ssh_config" >"$WORK/bin/$tool"
  chmod +x "$WORK/bin/$tool"
done

on_server() {
  docker exec "$CONTAINER" bash -c "$1"
}

# Everything a visitor can see of the old site and the other site, over IPv4 and
# IPv6: status, headers and a hash of the body. Only the clock is left out.
visible() {
  docker exec "$CONTAINER" bash -c '
    for address in 127.0.0.1 "[::1]"; do
      for url in https://'$SITE'/{,app,try,no-such-page,404.html,_headers,.release-build.json,deployments/testnet.json,deployments/sandbox.json,assets/no.js} \
                 http://'$SITE'/{app,.well-known/acme-challenge/none} https://'$OTHER'/{,none} http://'$OTHER'/; do
        host=${url#*//}; host=${host%%/*}
        echo "== $address $url"
        curl -sS -m 10 -D - -o /tmp/body --resolve "$host:443:$address" --resolve "$host:80:$address" "$url" | tr -d "\r" | grep -viE "^(date|expires):"
        sha256sum </tmp/body
      done
    done' 2>&1
}

live() { on_server 'readlink /srv/perihelion/current'; }
status_of() { on_server "curl -s -o /dev/null -w '%{http_code}' https://$SITE$1"; }
title_of() { on_server "curl -s https://$SITE$1 | grep -o '<title>[^<]*'"; }
LOG="$WORK/log"
OLD_TITLE=$(title_of /)

visible >"$WORK/visible.before"
check "the server starts like the live site: home page for unknown paths, four headers, no content policy, 404 for renewal over http" \
  "$WORK/visible.before" test "$(status_of /no-such-page) $(title_of /try) $(on_server "curl -sI https://$SITE/ | grep -ciE '^(strict-transport|x-content-type|referrer-policy|permissions-policy)'; curl -sI https://$SITE/ | grep -ci content-security; curl -s -o /dev/null -w '%{http_code}' http://$SITE/.well-known/acme-challenge/none" | tr '\n' ' ')" \
  = "200 $OLD_TITLE 4 0 404"

# --- Server preparation --------------------------------------------------------

server "$LOG" "find out"
check "step 1 names the site's file so that readlink -f gives CONF" "$LOG" test \
  "$(on_server "readlink -f '$(awk -v site="$SITE;" '$NF == site {print $1; exit}' "$LOG")'")" = "/etc/nginx/sites-available/$SITE"
check "step 1 shows the four old header lines" "$LOG" test "$(grep -cE '^[0-9]+: +add_header ' "$LOG")" = 4
server "$LOG" 1
check "step 1 keeps a copy of the server block and lists the sites" "$LOG" grep -q '^COPY KEPT$' "$LOG"
check "step 1 lists the other site and an unknown name on IPv4 and IPv6" "$LOG" \
  test "$(grep -cE "^($OTHER|unknown.invalid) https (127.0.0.1|\[::1\]) .*<title>.* 200" "$LOG")" = 4

server "$LOG" 2
server "$LOG" 2
check "step 2 makes the release folder, also when it is run twice" "$LOG" \
  grep -qz 'releases/initial.NGINX CAN READ IT' "$LOG"
check "step 2 copied the old site and gave it to the deploy user" "$LOG" on_server \
  '! diff -r /opt/perihelion/web /srv/perihelion/current/ | grep . && test "$(stat -c %U /srv/perihelion /srv/perihelion/releases/initial/index.html | sort -u)" = deploy'

scp_line=$(grep -E '^scp deploy/nginx/perihelion.conf.example ' "$README") || die "README does not say how the server block reaches the server"
printf 'cd %q\n%s\n' "$ROOT" "${scp_line//<ssh-host>/site-server}" | computer_shell >"$LOG" 2>&1
check "the server block reaches the server" "$LOG" on_server 'test -s /tmp/perihelion.conf.example'
server "$LOG" "3 fill in"
check "step 3 fills in every placeholder" "$LOG" grep -q '^ALL FILLED IN$' "$LOG"
server "$LOG" "3 compare"
check "step 3 notices listen, TLS and log lines that were not taken over" "$LOG" \
  test "$(grep -c '^NOTHING LOST$' "$LOG") $(grep -cE '^< (listen \[::\]|include|access_log)' "$LOG")" = "0 4"

# The hand edit the README describes.
docker exec -i -u owner "$CONTAINER" bash -s <<'EOF'
sed -i -e 's|^    listen 80;|    listen 80;\n    listen [::]:80;|' \
  -e 's|^    listen 443 ssl;|    listen 443 ssl http2;\n    listen [::]:443 ssl http2;|' \
  -e 's|^    ssl_certificate_key .*|&\n    include /etc/letsencrypt/options-ssl-nginx.conf;\n    access_log /var/log/nginx/perihelion.test.log;|' \
  /tmp/perihelion.conf
cp /tmp/perihelion.conf /tmp/perihelion.good
EOF
server "$LOG" "3 compare"
check "step 3 accepts the finished file" "$LOG" grep -q '^NOTHING LOST$' "$LOG"

on_server 'sed -i "\$d" /tmp/perihelion.conf'
server "$LOG" "3 install"
visible >"$WORK/visible.now"
check "a file nginx refuses is put back and nobody notices" "$LOG" \
  test "$(tail -n 1 "$LOG") $(cmp "$WORK/visible.before" "$WORK/visible.now" && echo same)" = "OLD FILE PUT BACK, nothing was reloaded same"
on_server "cp /tmp/perihelion.good /tmp/perihelion.conf; cp /etc/nginx/sites-available/$SITE /etc/nginx/sites-enabled/copy-of-$SITE"
server "$LOG" "3 install"
visible >"$WORK/visible.now"
check "a second file with this site is refused and nobody notices" "$LOG" \
  test "$(tail -n 1 "$LOG") $(cmp "$WORK/visible.before" "$WORK/visible.now" && echo same)" = "OLD FILE PUT BACK, nothing was reloaded same"
on_server "rm /etc/nginx/sites-enabled/copy-of-$SITE"

server "$LOG" "3 install"
check "step 3 puts the new server block in place" "$LOG" grep -q '^RELOADED$' "$LOG"
on_server 'sed -i "\$d" /tmp/perihelion.conf'
server "$LOG" "3 install"
check "a later mistake puts back the block that was in place, not the first one" "$LOG" on_server \
  "cmp /tmp/perihelion.good /etc/nginx/sites-available/$SITE"
on_server 'cp /tmp/perihelion.good /tmp/perihelion.conf'
server "$LOG" "3 check"
check "the old site shows under the new rules, each header once, unknown paths 404" "$LOG" \
  test "$(grep -ciE '^HTTP/2 200' "$LOG") $(grep -ciE '^(content-security-policy|strict-transport-security|x-content-type-options|referrer-policy|permissions-policy|cache-control): ' "$LOG") $(grep -c '^unknown path: 404$' "$LOG")" = "1 6 1"
check "the other site and unknown names are as before" "$LOG" grep -q '^ALL SITES AS BEFORE$' "$LOG"
server "$LOG" renewal
check "certificate renewal reaches its folder over http under the new block" "$LOG" grep -q '^renewal-reachable$' "$LOG"

# --- Build and deploy ----------------------------------------------------------

# A repository whose main holds this checkout's files with made-up markets.
mkdir -p "$SOURCE"
tar -C "$ROOT" --exclude=node_modules --exclude=./web/dist --exclude=./.git --exclude=./target \
  --exclude=./deployments/runs-fresh --exclude='./scripts/testnet/fresh*' -cf - . | tar -C "$SOURCE" -xf -
rm -f "$SOURCE"/deployments/{fresh,local,evidence,loan-evidence}.json "$SOURCE"/web/src/sandbox/market.*.json
node "$SCRIPT_DIR/made-up-markets.mjs" "$ROOT" "$SOURCE" || die "could not write the made-up market files"
git -C "$SOURCE" init -q -b main
git -C "$SOURCE" add -A
git -C "$SOURCE" -c user.name="Perihelion Test" -c user.email=test@example.invalid -c commit.gpgsign=false \
  commit -qm "release" || die "could not commit the source copy"
# The clone an earlier release left behind, one commit old.
git clone -q "$SOURCE" "$CHECKOUT"
git -C "$SOURCE" -c user.name="Perihelion Test" -c user.email=test@example.invalid -c commit.gpgsign=false \
  commit -q --allow-empty -m "next release" || die "could not commit the next release"

echo "== step 4: clone, install and build"
computer "$LOG" 4
check "step 4 builds nine routes and the sandbox market from a fresh clone" "$LOG" \
  grep -qz 'web/dist/deployments/loan-evidence.json.web/dist/deployments/sandbox.json.web/dist/try/index.html' "$LOG"
check "step 4 shows the same commit, pool and cover ids twice" "$LOG" node -e '
const log = require("node:fs").readFileSync(process.argv[1], "utf8");
const marker = JSON.parse(log.match(/^\{.*"release":true.*\}$/m)[0]);
const [, pool, cover] = log.match(/^pool (\S+) cover (\S+)$/m);
process.exit(marker.poolId === pool && marker.coverId === cover && marker.market === "fresh" && marker.commit === process.argv[2] ? 0 : 1);
' "$LOG" "$(git -C "$SOURCE" rev-parse HEAD)"

computer "$LOG" 5
check "step 5 logs in without a question and names the release folder" "$LOG" test "$(head -n 2 "$LOG" | tr '\n' ' ')" = "deploy releases/initial "
check "step 5 says what it would do from releases/initial" "$LOG" grep -q 'was releases/initial' "$LOG"
check "step 5 counts no refused login" "$LOG" test "$(grep -c '^REFUSED' "$LOG")" = 0
check "step 5 changed nothing" "$LOG" on_server 'test "$(ls -A /srv/perihelion | tr "\n" " ")" = "current releases "'

on_server "sed -i 's|^    root /srv/perihelion/current;|&\n    add_header X-Content-Type-Options \"nosniff\" always;|' /etc/nginx/sites-available/$SITE && nginx -s reload"
computer "$LOG" 6 && fail "step 6 accepted a doubled header"
check "an old header line left in the block is named and the old site comes back" "$LOG" \
  test "$(grep -c 'security header X-Content-Type-Options: appears 2 times' "$LOG" | sed 's/^[1-9][0-9]*$/named/') $(grep -c 'Restored current -> releases/initial' "$LOG") $(live) $(title_of /)" \
  = "named 1 releases/initial $OLD_TITLE"
server "$LOG" "3 install"
check "running the step 3 block again corrects the server block" "$LOG" grep -q '^RELOADED$' "$LOG"
sleep 2

# interrupted <name> <condition on the server>: the ssh service stops answering
# as soon as the condition holds, while the site itself stays up.
interrupted() {
  local name=$1 condition=$2
  on_server "until $condition; do sleep 0.01; done; pkill -STOP sshd" &
  local watcher=$!
  computer "$LOG" 6 && fail "$name: step 6 reported success"
  wait "$watcher"
  on_server 'pkill -CONT sshd'
  check "$name: the site stays up" "$LOG" test "$(status_of /)" = 200
  computer "$WORK/again" 6 && fail "$name: the lock left behind was ignored"
  local clear
  clear=$(sed -n 's/.*clear it with: //p' "$WORK/again")
  check "$name: the next run refuses the lock and says how to clear it" "$WORK/again" test -n "$clear"
  docker exec -u deploy "$CONTAINER" bash -c "$clear"
}

# One dated folder is there already, from the refused release.
interrupted "connection lost during the upload" 'test "$(ls -d /srv/perihelion/releases/2* | wc -l)" = 2'
check "connection lost during the upload: the old site is still the live one" "$LOG" test "$(live)" = releases/initial
interrupted "connection lost after the switch" 'test "$(readlink /srv/perihelion/current)" != releases/initial'
printf '    live after the lost connection: %s, pending: %s\n' "$(live)" "$(on_server 'readlink /srv/perihelion/pending')"

computer "$LOG" 6
RC=$?
check "step 6 deploys after the interruptions" "$LOG" test "$RC $(grep -c '^==> deployed release ' "$LOG")" = "0 1"
if grep -q 'found an interrupted deploy' "$LOG"; then
  check "step 6 first went back from the unchecked release" "$LOG" grep -q 'has no passed check; going back to releases/initial' "$LOG"
fi
RELEASE=$(live)

computer "$LOG" 7
check "step 7 names the new and the previous release and checks nine routes" "$LOG" \
  test "$(sed -n 1p "$LOG") $(sed -n 2p "$LOG") $(grep -c "^OK https://$SITE: 9 routes, " "$LOG")" = "$RELEASE releases/initial 1"
server "$LOG" renewal
check "certificate renewal still works after the release" "$LOG" grep -q '^renewal-reachable$' "$LOG"
server "$LOG" "3 check"
check "only this site's own title changed" "$LOG" \
  test "$(grep -E '^[<>]' "$LOG" | grep -vcE "^[<>] ($SITE|unknown.invalid) https ") $(status_of /try)" = "0 200"

# --- The way back --------------------------------------------------------------

server "$LOG" 2
check "running step 2 again leaves the release live" "$LOG" test "$(live)" = "$RELEASE"
computer "$LOG" "7 roll back"
check "step 7's rollback returns to the old pages" "$LOG" \
  test "$(grep -c '^Restored current -> releases/initial ' "$LOG") $(live) $(title_of /) $(status_of /try)" = "1 releases/initial $OLD_TITLE 404"
computer "$LOG" "7 roll back"
check "a second rollback goes forward to the release again" "$LOG" test "$(live) $(status_of /try)" = "$RELEASE 200"
block 8 | docker exec -i -u deploy "$CONTAINER" bash -c 'cat >/tmp/step8.sh && bash /tmp/step8.sh' >"$LOG" 2>&1
check "step 8 goes back by hand as the deploy user" "$LOG" test "$(cat "$LOG") $(title_of /)" = "releases/initial $OLD_TITLE"
printf '  ControlMaster auto\n  ControlPath %s/shared-%%C\n  ControlPersist 20\n' "$WORK" >>"$WORK/ssh_config"
computer "$LOG" 6
check "a deploy after going back by hand works, with all logins over one shared connection" "$LOG" \
  test "$(status_of /try) $(grep -c '^==> deployed release ' "$LOG")" = "200 1"
server "$LOG" "go back to the old server"
visible >"$WORK/visible.after"
check "going back to the old server gives every answer exactly as before" "$LOG" cmp "$WORK/visible.before" "$WORK/visible.after"
check "going back says that all sites are as before" "$LOG" grep -q '^ALL SITES AS BEFORE$' "$LOG"
server "$LOG" renewal
check "certificate renewal works on the old server again" "$LOG" grep -q '^renewal-reachable$' "$LOG"

printf '\n%d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
