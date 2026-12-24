# Release and first deployment checklist

This is the coordinator checklist for the first deployment of the Perihelion
site. Follow it line by line and stop on the first failed check. The deploy
script never deletes a release folder and never removes the `current` link.

## Before you start

- Have the ssh host name, the remote directory (for example `/srv/perihelion`
  or another absolute path with at least two parts), the public origin
  (`SITE_URL`, for example `https://your-host.example`) and the ssh user ready.
- Deploy as a non-root user when possible. The script normalizes owner and
  permissions and, when run as root, copies ownership from the remote directory.
- Do not run two deploys at once. The script creates `<remote-dir>/.deploy-lock`
  with `owner`, `time` and `token` files.

## Server preparation

1. On the server, run `nginx -T` and find the exact file, root, certificate
   lines and ACME path for this host. Copy that file and the site folder to a
   backup outside the folders nginx includes (for example
   `/root/perihelion-nginx-backup`), so nginx never loads the backup as a
   second configuration. Note the status of each other site.
   - If `nginx -T` fails: stop and fix the nginx configuration before changing
     anything.
   - If another site has no `server_name`: stop and note it. Do not replace
     another site's block.
2. Make a new folder outside the old web root, for example `/srv/perihelion`,
   owned by the deploy user. Copy the old site to `releases/initial`, then
   `ln -s releases/initial current`.
   - Check with `readlink /srv/perihelion/current`; it must print
     `releases/initial`, and `/srv/perihelion/current/index.html` must exist.
   - If `current` is missing or is a plain folder: stop. The deploy script
     refuses to deploy without an existing `current` symlink.
3. Edit only this site's server block. Keep its host name, its existing `listen` lines (do not add new ones), 443 and certificate lines and ACME location. Add the map, headers and locations from
   `deploy/nginx/perihelion.conf.example`, replace the four placeholders
   (`__PERIHELION_HOST__`, `__SSL_CERTIFICATE__`, `__SSL_CERTIFICATE_KEY__`,
   `__ACME_WEBROOT__`), and set the root to `/srv/perihelion/current`.
   `__ACME_WEBROOT__` must be the certificate renewal folder this host already
   uses, not a new one. Run `nginx -t`, then reload (not restart). It must pass
   with no `conflicting server name` warning. Confirm that the old site still
   shows and the other sites are unchanged.
   - If `nginx -t` fails or prints `conflicting server name` (even when it
     reports the syntax is ok): treat it as a failure, restore the backup file
     and reload. Do not leave a duplicate block in an included folder.
   - If the old site does not show or another site changed: restore the backup
     file and reload.
   - Confirm `https://your-host.example/.well-known/acme-challenge/` reachability
     for certificate renewal before any certificate renewal is due.

## Build and deploy

4. On clean `main`, delete `web/dist` first, install dependencies with `npm ci`,
   then build with the market you need:

   ```bash
   rm -rf web/dist
   cd web
   npm ci
   MARKET=fresh RELEASE_BUILD=1 SITE_URL=https://your-host.example npm run build
   ```

   Use `MARKET=testnet` for the first testnet pool, or `MARKET=fresh` for the
   fresh market. When both deployment files exist, a release build refuses an
   empty `MARKET`. Building from an empty `web/dist` also keeps a hand-edited
   route page or a stray text asset out of the bundle; the bundle checks cannot
   tell either from normal page text. Confirm that the pool and cover ids in
   `web/dist/deployments/testnet.json` are the ones you expect, and that
   `web/dist/.release-build.json` names the current commit, the market, the
   same pool and cover ids, and a build time.
   If the sandbox is deployed, `web/src/sandbox/market.testnet.json` must be
   committed before this build: `web/dist/try/index.html` and
   `web/dist/deployments/sandbox.json` are then both in the bundle. Without that
   file neither is, and the site has no link to `/try`.
   - If the build fails or the marker does not match: stop and rebuild after
     fixing the checkout. Do not copy an old `web/dist`.
5. From the repository root, run the dry run with the same market:

   ```bash
   bash scripts/release/deploy-site.sh --dry-run --market fresh <ssh-host> /srv/perihelion
   ```

   For the first pool use `--market testnet`. It must say
   `was releases/initial`. If it says `was none`, stop.
   - If it refuses the marker or the bundle: fix the build and rerun the dry
     run. If it says the lock is held, see "Clearing a stale lock" below.
6. One person deploys, inside `tmux`. Do not interrupt it.

   ```bash
   bash scripts/release/deploy-site.sh --market fresh <ssh-host> /srv/perihelion
   ```

   Wait for `deployed release <id>`. If the public check fails, the script goes
   back to the previous release and exits nonzero. It prints `Restored` only
   after reading the link back and checking the public page. If it prints a
   recovery command, run that command and check the public page by hand before
   trying again.
7. Confirm `readlink /srv/perihelion/current`, that the public `/` equals
   `web/dist/index.html` byte for byte, that `/deployments/testnet.json` equals
   `web/dist/deployments/testnet.json`, that the public pool id is the expected
   one, and that the other sites still work. If `MARKET=fresh` was used with
   loan evidence, confirm `/deployments/loan-evidence.json` equals the build
   file as well.
   - If any check fails: run
     `PUBLIC_URL=https://your-host.example bash scripts/release/deploy-site.sh --rollback <ssh-host> /srv/perihelion`
     and verify the public page. The rollback uses `pending` first when an
     interrupted deploy left one, otherwise `previous`, which is only recorded
     after a release passed its check.
8. To go back by hand:

   ```bash
   cd /srv/perihelion && ln -sfn releases/initial current.manual && mv -Tf current.manual current
   ```

   Keep `releases/initial` until after judging.

## Clearing a stale lock

The script removes its own lock folder at the end of a run, including after an
error. If a machine died and no deploy is running, clear it with the exact
command printed in the refusal message:

```bash
rm -f /srv/perihelion/.deploy-lock/owner /srv/perihelion/.deploy-lock/time /srv/perihelion/.deploy-lock/token && rmdir /srv/perihelion/.deploy-lock
```

Check `cat .deploy-lock/owner` and `cat .deploy-lock/time` first. Never clear a
lock while another person is deploying.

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
checks that the public page stays up and ends on a checked release.
