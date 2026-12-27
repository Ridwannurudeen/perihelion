# Release and first deployment checklist

This is the coordinator checklist for the first deployment of the Perihelion
site. Follow it line by line and stop on the first failed check. The deploy
script never deletes a release folder and never removes the `current` link.
Steps 1 to 3 are done once per server. A later release starts at step 4.

The numbered command blocks are run as written by
`scripts/release/test-first-deploy.sh`, on a throwaway server that starts like
the first site: one folder, unknown paths answered with the home page, another
site beside it. Change a block here and that test runs the change.

## Before you start

- Have the ssh host, the public host name, a login with `sudo` on the server,
  and the ssh user that will deploy. That user needs no `sudo` after step 2.
- The ssh host is one word from `~/.ssh/config`, or `user@host`. The script
  makes about 20 short connections, so the key must work without a question.
- The server directory (for example `/srv/perihelion`) is an absolute path with
  at least two parts, outside the folder the site uses now.
- Work on Linux or in WSL, from a clone on its own disk. Git in WSL cannot read
  a worktree made by Git for Windows, and the script needs `git`, `node`, `ssh`
  and `tar`.
- Two terminals help: one logged in to the server, one on your computer. Each
  block says where it runs.
- Do not run two deploys at once. The script creates `<remote-dir>/.deploy-lock`
  with `owner`, `time` and `token` files.

## Server preparation

### 1. Find out what is there, and keep a copy

On the server. These only read:

<!-- run: find out -->
```bash
sudo nginx -t
sudo nginx -T 2>/dev/null | awk '/^# configuration file/ {file=$4; sub(/:$/, "", file)} /server_name/ {print file, $0}'
sudo nginx -T 2>/dev/null | grep -nE '^[[:space:]]*(open_file_cache|disable_symlinks|add_header)[[:space:]]'
```

- If `nginx -t` fails: stop and fix the nginx configuration before changing
  anything. If the command does not exist, nginx runs in a container: stop, this
  checklist does not fit.
- The second command names the file that holds this site. Read that file:
  its `root`, `ssl_certificate` and `ssl_certificate_key` lines, and the folder
  of its `acme-challenge` location.
- A `disable_symlinks` line stops the `current` link from working, and an
  `open_file_cache` line makes nginx serve the earlier release for a while
  after the switch. If either applies to this site, plan to put
  `disable_symlinks off;` or `open_file_cache off;` in its 443 block in step 3.

Certificate renewal must keep working. With certbot, read how it renews:

```bash
sudo grep -E 'authenticator|webroot' -A1 /etc/letsencrypt/renewal/your-host.example.conf
```

- `authenticator = webroot`: the renewal folder is the path it names. It can be
  the old site folder. Then never delete that folder.
- `authenticator = nginx`: certbot edits nginx by itself for a moment. Any
  folder nginx can read serves as the renewal folder.

Now fill in this block and paste it. Paste it again after every new login.

<!-- run: server settings -->
```bash
HOST=your-host.example
CONF=/etc/nginx/sites-available/your-host.example
OLD_ROOT=/var/www/your-host
CERT=/etc/letsencrypt/live/your-host.example/fullchain.pem
KEY=/etc/letsencrypt/live/your-host.example/privkey.pem
ACME_ROOT=/var/www/letsencrypt
NEW=/srv/perihelion
DEPLOY_USER=deploy
BACKUP=/root/perihelion-nginx-backup

# One line for each site, scheme and address: its status, redirect and title.
sites() {
  local name scheme port address
  for name in $(sudo nginx -T 2>/dev/null | awk '$1 == "server_name" {for (i = 2; i <= NF; i++) {gsub(/;/, "", $i); if ($i ~ /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/) print $i}}' | sort -u) unknown.invalid; do
    for scheme in http https; do
      port=80
      if [ "$scheme" = https ]; then port=443; fi
      for address in 127.0.0.1 '[::1]'; do
        printf '%s %s %s ' "$name" "$scheme" "$address"
        curl -sk -m 10 -w '\n%{http_code} %{redirect_url}\n' --resolve "$name:$port:$address" "$scheme://$name/" \
          | grep -aoE '<title>[^<]*|^[0-9]{3} .*$' | tr '\n' ' ' || true
        echo
      done
    done
  done
}
```

`CONF` is the file itself, not a link to it: use what
`readlink -f <file>` prints. `sites` lists every site on this server, and a name
nobody serves. A line with `000` means nothing listens there.

Then keep the copy, outside the folders nginx includes, so nginx never loads it
as a second configuration. Running this twice keeps the first copy.

<!-- run: 1 -->
```bash
sudo mkdir -p "$BACKUP"
sudo test -e "$BACKUP/site.conf" || sudo cp -a "$CONF" "$BACKUP/site.conf"
sudo test -e "$BACKUP/sites.txt" || sites | sudo tee "$BACKUP/sites.txt" >/dev/null
sudo cat "$BACKUP/sites.txt"
sudo cmp "$CONF" "$BACKUP/site.conf" && echo "COPY KEPT"
```

- It must print `COPY KEPT`, and your site's `https` lines must show its title.
- If every line says `000`, the `listen` lines name one address. Put that
  address in place of `127.0.0.1` in `sites`, delete `$BACKUP/sites.txt` and run
  the block again.

### 2. Make the release folder

On the server. The old folder stays where it is, untouched:

<!-- run: 2 -->
```bash
sudo mkdir -p "$NEW/releases/initial"
sudo cp -a "$OLD_ROOT/." "$NEW/releases/initial/"
sudo test -L "$NEW/current" || sudo ln -s releases/initial "$NEW/current"
sudo chown -Rh "$DEPLOY_USER:" "$NEW"
sudo chmod 755 "$NEW" "$NEW/releases"
sudo chmod -R u=rwX,go=rX "$NEW/releases/initial"
readlink "$NEW/current"
WEB_USER=$(sudo nginx -T 2>/dev/null | awk '$1 == "user" {gsub(/;/, "", $2); print $2; exit}')
sudo -u "${WEB_USER:-www-data}" test -r "$NEW/current/index.html" && echo "NGINX CAN READ IT"
```

- It must print `releases/initial` and `NGINX CAN READ IT`.
- If `current` is a plain folder, or this directory already holds something
  else: stop and choose another directory. The deploy script refuses to deploy
  without an existing `current` symlink.

### 3. Give the site its new server block

On your computer, from the clone made in step 4 or any checkout of the release:

```bash
scp deploy/nginx/perihelion.conf.example <ssh-host>:/tmp/perihelion.conf.example
```

On the server, fill in the four placeholders (`__PERIHELION_HOST__`,
`__SSL_CERTIFICATE__`, `__SSL_CERTIFICATE_KEY__`, `__ACME_WEBROOT__`) and the
release folder:

<!-- run: 3 fill in -->
```bash
sed -e "s|__PERIHELION_HOST__|$HOST|g" \
  -e "s|__SSL_CERTIFICATE__|$CERT|g" \
  -e "s|__SSL_CERTIFICATE_KEY__|$KEY|g" \
  -e "s|__ACME_WEBROOT__|$ACME_ROOT|g" \
  -e "s|/srv/perihelion|$NEW|g" \
  /tmp/perihelion.conf.example >/tmp/perihelion.conf
grep -nE '__[A-Z_]+__' /tmp/perihelion.conf || echo "ALL FILLED IN"
```

`__ACME_WEBROOT__` must be the certificate renewal folder this host already
uses, not a new one.

Now edit `/tmp/perihelion.conf` by hand. It replaces this site's old blocks, it
is not added to them:

- Replace its two `listen` lines with this site's existing `listen` lines, all
  of them, with `http2`, `[::]` and `default_server` where they have it. Take
  over a separate `http2 on;` line too. Do not add new ones: another site would
  lose its traffic. An IPv6 line left behind sends this site's IPv6 visitors to
  another site.
- Take over the other `server_name` names, the other `ssl_` lines, the
  `include` lines that set TLS, and the log lines.
- Leave out the old `root`, `index`, `add_header`, `expires`, `error_page`,
  `gzip` and `location` lines. The new blocks have their own. An old
  `add_header` line beside them sends a header twice, and the public check in
  step 6 then refuses the release. For the same reason leave out an `include`
  line whose file has `add_header` lines.
- Leave the `map` at the top of the file, outside the server blocks. nginx
  refuses it inside one.
- If the old file also holds another site's block, copy that block over
  unchanged.

Compare what was to be kept:

<!-- run: 3 compare -->
```bash
kept() {
  sudo cat "$1" | sed -nE 's/^[[:space:]]*((listen|http2|server_name|ssl_[a-z_]+|include|access_log|error_log)[[:space:]][^;]*;).*/\1/p' | sort
}
diff <(kept "$BACKUP/site.conf") <(kept /tmp/perihelion.conf) && echo "NOTHING LOST"
```

It must print `NOTHING LOST`. A line starting with `<` is missing in the new
file, one with `>` is new. The only difference allowed is an `include` you left
out because it sets headers.

Put it in place. This block tests before it reloads, and puts the old file back
by itself if the test fails or finds this site twice (`conflicting server name`,
which nginx reports even when it calls the syntax ok):

<!-- run: 3 install -->
```bash
sudo cp -a "$CONF" "$BACKUP/before-this-run.conf"
sudo cp /tmp/perihelion.conf "$CONF"
if sudo nginx -t >/tmp/perihelion-nginx.txt 2>&1 && ! grep -qF "conflicting server name \"$HOST\"" /tmp/perihelion-nginx.txt; then
  sudo nginx -s reload && echo "RELOADED"
else
  cat /tmp/perihelion-nginx.txt
  sudo cp -a "$BACKUP/before-this-run.conf" "$CONF"
  echo "OLD FILE PUT BACK, nothing was reloaded"
fi
```

After `OLD FILE PUT BACK`: read the message, correct `/tmp/perihelion.conf` and
run the block again. For `conflicting server name`, a second file holds this
site: find it with the second command of step 1.

After `RELOADED`, check the old site under its new rules, the other sites, and
certificate renewal:

<!-- run: 3 check -->
```bash
sleep 2
curl -sSI "https://$HOST/" | grep -iE '^(HTTP|content-security|strict-transport|x-content-type|referrer-policy|permissions-policy|cache-control)'
curl -sS -o /dev/null -w 'unknown path: %{http_code}\n' "https://$HOST/no-such-page"
diff <(sudo cat "$BACKUP/sites.txt") <(sites) && echo "ALL SITES AS BEFORE"
```

<!-- run: renewal -->
```bash
sudo install -d -m 755 "$ACME_ROOT/.well-known/acme-challenge"
echo renewal-reachable | sudo tee "$ACME_ROOT/.well-known/acme-challenge/perihelion-check" >/dev/null
curl -sS "http://$HOST/.well-known/acme-challenge/perihelion-check"
sudo rm "$ACME_ROOT/.well-known/acme-challenge/perihelion-check"
```

- The first command must print status 200, the five security headers and
  `cache-control: no-cache`, each once. The unknown path must be `404`. It is
  nginx's plain page until the first release brings its own.
- `ALL SITES AS BEFORE` must be there. If not, go back at once.
- The renewal block must print `renewal-reachable`. It asks over `http`, as the
  certificate service does. The `https` address answers 404 on purpose.
- With certbot, also run `sudo certbot renew --dry-run --cert-name your-host.example`.
  It asks the test service for a certificate and changes nothing.
- Open the site in a browser once. It must look as before.

**Going back to the old server settings.** This also takes back everything a
deploy did, because the old folder was never touched:

<!-- run: go back to the old server -->
```bash
sudo cp -a "$BACKUP/site.conf" "$CONF"
sudo nginx -t && sudo nginx -s reload
sleep 2
diff <(sudo cat "$BACKUP/sites.txt") <(sites) && echo "ALL SITES AS BEFORE"
```

## Build and deploy

### 4. Build

On your computer, in WSL or Linux, inside `tmux` (`tmux new -s deploy`). `SOURCE`
is the repository whose `main` holds the release commit. The script refuses a
commit that is not on the local `main`, and a fresh clone also has no stray
files. The block deletes `~/perihelion-release` first: a clone left there by an
earlier release would otherwise be built and deployed again. Keep nothing in it.

<!-- run: computer settings -->
```bash
SOURCE=https://github.com/your-name/perihelion
SSH_HOST=your-ssh-host
HOST=your-host.example
NEW=/srv/perihelion
MARKET=fresh
```

<!-- run: 4 -->
```bash
cd ~
rm -rf ~/perihelion-release
git clone --branch main "$SOURCE" ~/perihelion-release
cd ~/perihelion-release
git log -1 --oneline
rm -rf web/dist
cd web
npm ci
MARKET=$MARKET RELEASE_BUILD=1 SITE_URL=https://$HOST npm run build
cd ..
cat web/dist/.release-build.json; echo
node -p 'const { pool, cover } = require("./web/dist/deployments/testnet.json").contracts; `pool ${pool} cover ${cover}`'
ls web/dist/try/index.html web/dist/deployments/sandbox.json web/dist/deployments/loan-evidence.json
```

Use `MARKET=testnet` for the first testnet pool, or `MARKET=fresh` for the
fresh market. When both deployment files exist, a release build refuses an
empty `MARKET`. Once the repository is public, put
`SITE_REPO_URL=<its https address>` in front of `npm run build` as well: it
turns on the source link in the footer. Building from an empty `web/dist` also
keeps a hand-edited route page or a stray text asset out of the bundle; the
bundle checks cannot tell either from normal page text.

- The commit must be the release commit. `.release-build.json` must name it, the
  market, and the same pool and cover ids as the line below it, and these must be
  the ids you expect.
- If the sandbox is deployed, `web/src/sandbox/market.testnet.json` must be
  committed before this build: `web/dist/try/index.html` and
  `web/dist/deployments/sandbox.json` are then both in the bundle. Without that
  file neither is, the site has no link to `/try`, and `ls` says so.
- If the build fails or the marker does not match: stop and rebuild after
  fixing the checkout. Do not copy an old `web/dist`.

### 5. Try without changing anything

On your computer, from the repository root:

<!-- run: 5 -->
```bash
ssh -o BatchMode=yes "$SSH_HOST" "id -un; test -w $NEW/releases && readlink $NEW/current"
for i in $(seq 1 25); do ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_HOST" true || echo "REFUSED $i"; done
bash scripts/release/deploy-site.sh --dry-run --market "$MARKET" "$SSH_HOST" "$NEW"
```

- The first command must print the deploy user and `releases/initial`, without
  asking for anything. If it asks or fails, correct the key or the folder's
  owner first.
- The second line logs in 25 times and must print nothing. `REFUSED` usually
  means that the server limits new logins (`ufw limit` allows five in 30
  seconds), and the deploy would then stop halfway. Let all logins share one
  connection: add these lines under this host in `~/.ssh/config` on your
  computer, wait a minute and run the block again.

  ```
  ControlMaster auto
  ControlPath ~/.ssh/perihelion-%C
  ControlPersist 10m
  ```
- The dry run must say `was releases/initial` on the first release. If it says
  `was none`, stop.
- It does not look at the public address. Step 6 does.
- If it refuses the marker or the bundle: fix the build and rerun the dry
  run.

### 6. Deploy

One person deploys, inside `tmux`. Do not interrupt it.

<!-- run: 6 -->
```bash
bash scripts/release/deploy-site.sh --market "$MARKET" "$SSH_HOST" "$NEW"
```

Wait for `deployed release <id>`. If the public check fails, the script goes
back to the previous release and exits nonzero. It prints `Restored` only
after reading the link back and checking the public page. If it prints a
recovery command, run that command and check the public page by hand before
trying again.

- `appears 2 times`: an old `add_header` line is still in the server block.
  Correct step 3, then deploy again.
- `expected 200, got 0`: your line to the server broke, three times in a row.
  The check stops asking there, so every later page is named too. Nothing is
  wrong with the release. Deploy again on a better line.
- If the connection breaks for longer, run the same command again: see
  "After an interruption".
- If it says the lock is held, see "Clearing a stale lock" below.

### 7. Confirm

On your computer:

<!-- run: 7 -->
```bash
ssh "$SSH_HOST" "readlink $NEW/current; readlink $NEW/previous"
node scripts/release/check-site.mjs "https://$HOST" --dist web/dist
```

- `current` must be the new release and `previous` the one before, on the first
  release `releases/initial`.
- The check must print `OK` with 8 routes, or 9 with the sandbox. It compares
  the home page, `/deployments/testnet.json`, `/deployments/loan-evidence.json`,
  `/deployments/earn-loans.json` when built, `/deployments/sandbox.json` and
  `/deployments/open.json` byte for byte with the build.
- On the server, run the step 3 renewal block and
  `diff <(sudo cat "$BACKUP/sites.txt") <(sites)` again. The only difference
  allowed is this site's own title.
- Open `/`, `/app`, `/app?view=console`, `/app?loan=frozen` and, with the sandbox, `/try` in a browser. With the sandbox `/app` is the borrow page, without it the console.

**If any check fails, go back one release:**

<!-- run: 7 roll back -->
```bash
PUBLIC_URL=https://$HOST bash scripts/release/deploy-site.sh --rollback "$SSH_HOST" "$NEW"
```

It must print `Restored current -> `. The rollback uses `pending` first when an
interrupted deploy left one, otherwise `previous`, which is only recorded after a
release passed its check. Running it a second time goes forward again.

### 8. Go back by hand

If your computer cannot do it, on the server as the deploy user:

<!-- run: 8 -->
```bash
cd /srv/perihelion && ln -sfn releases/initial current.manual && mv -Tf current.manual current
readlink current
```

This shows the old pages under the new server rules. To get the old server back
as well, use "Going back to the old server settings" in step 3. Keep
`releases/initial`, the old site folder and the backup until after judging.

## Clearing a stale lock

The script removes its own lock folder at the end of a run, including after an
error. If a machine died and no deploy is running, clear it with the exact
command printed in the refusal message:

```bash
rm -f /srv/perihelion/.deploy-lock/owner /srv/perihelion/.deploy-lock/time /srv/perihelion/.deploy-lock/token && rmdir /srv/perihelion/.deploy-lock
```

Run it on the server, or put `ssh <ssh-host>` and quotes around it. Read
`cat /srv/perihelion/.deploy-lock/owner` and
`cat /srv/perihelion/.deploy-lock/time` first. Never clear a lock while another
person is deploying.

## After an interruption

- Next run with the same command reports the server state. If `current` has no
  passed check, it goes back to `pending` and verifies the public page before
  continuing. If `current` passed its check, it records `previous` and clears
  `pending` before continuing.
- `--rollback` goes to the last release that passed its check, using `pending`
  first when an interrupted deploy left one.
- Never edit `current` by hand while a deploy is running. Wait for the lock to
  clear or follow the recovery command the script printed.

## Local proof before the real server

Run `bash scripts/release/test-deploy.sh` inside WSL from the repository root.
It uses the container `perihelion-golive` on its own port, removes it at the
end, runs the deploy over a stand-in `ssh` that can drop any chosen call, and
checks that the public page stays up and ends on a checked release. It builds in
a temporary copy from made-up market files, so it changes nothing in the
checkout. It needs `npm ci` in `web` first.

Then run `bash scripts/release/test-first-deploy.sh`. It takes the command blocks
out of this file and runs them, in order, against a throwaway Ubuntu server with
nginx, a real `ssh` login, another site and the old rules of the first site. It
also breaks step 3 and step 6 halfway, and goes all the way back. Its container is
`perihelion-first-deploy`. The first run installs packages into its image.
