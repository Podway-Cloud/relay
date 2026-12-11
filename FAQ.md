# Running Podway Relay on a headless host

The relay can run on any NAS, Raspberry Pi, or other always-on machine that
supports Node. This guide covers the common headless setup issues: finding
`npx`, starting the relay at boot, and opening the dashboard remotely.

## `npx: command not found`, even though I just installed Node

Some NAS packages install `node` and `npm` without putting `npx` on your `PATH`.
Synology's DSM Node.js package is one example. Check the directory containing
`node`:

```bash
NODE_BIN="$(dirname "$(which node)")"
ls "$NODE_BIN" | grep npx
```

If `npx` appears, add that directory to `PATH` in `~/.bashrc`, `~/.profile`, or
the equivalent file for your shell.

If it is genuinely absent, search for another copy:

```bash
find / -iname npx 2>/dev/null
```

If you find another copy, add its directory to `PATH`. You can also install it
separately with `npm install -g npx`.

Boot schedulers and one-command SSH sessions often use a shorter `PATH` than a
normal login shell. If `npx` works after you log in but fails in a script, set
`PATH` explicitly at the top of that script.

## How do I make the relay survive a reboot?

The relay itself does not need root. For a machine that starts it at boot, **install it once** instead
of running it through `npx`: `npx` unpacks the package into a cache on every start, and a start that is
cut off (a reboot, two starts at once) can leave that cache broken so the next start fails with
`ENOTEMPTY`.

```bash
npm i -g @podway/relay@latest      # update later with the same command
relay status                       # check it runs
```

If `npm i -g` says "permission denied", give npm a folder in your home first:

```bash
npm config set prefix ~/.npm-global
echo 'export PATH=$HOME/.npm-global/bin:$PATH' >> ~/.profile && . ~/.profile
```

Pair it once (`relay start --code <code> --accept`), then:

```bash
relay install-service
```

It uses what your host has, with no sudo:

- **Linux with systemd**: a user service (`~/.config/systemd/user/podway-relay.service`), and
  `loginctl enable-linger` so it starts at boot before you log in. If linger needs root, it prints the
  one `sudo` line to run. As root it installs a system service instead. Logs: `journalctl --user -u podway-relay`.
- **macOS**: a LaunchAgent (`~/Library/LaunchAgents/cloud.podway.relay.plist`), logging to
  `~/.podway/relay/service.log`.
- **Synology DSM, or no systemd user session**: two lines in your crontab, one at boot and one every
  5 minutes that starts the relay if it is not running. If the host has no `crontab`, it prints the
  command to put in Control Panel → Task Scheduler → Create → Triggered Task → User-defined script →
  Boot-up.

`relay status` shows whether the service is installed and running. `relay uninstall-service` removes
exactly what `install-service` added. While the service is installed, `relay stop` only stops the relay
until the service starts it again; use `relay uninstall-service` to stop it for good.

`relay start` is safe to run when a relay already runs: it says so and exits.

It is safe to run `relay stop` first, "just in case": it returns within a few seconds even on a
slow NAS (it waits up to 5 s for the old relay to exit, then force-stops it).

## Do I need to pass `--code` again every time it starts?

No. `--code` is only used for the first pairing. The relay saves a reconnect
token locally, so later `start` commands reconnect automatically:

```bash
npx @podway/relay@latest start --gateway <url> --accept
```

Do not save the original pairing code in your boot script; it expires and is
not needed after pairing. To pair again, run
`npx @podway/relay@latest reset`. This also clears the relay's other saved data.

## How do I open the dashboard remotely?

The dashboard listens only on `127.0.0.1`, so it is not exposed to your network.
Create an SSH tunnel from your computer:

```bash
ssh -L 7373:127.0.0.1:7373 user@your-nas
```

Keep the tunnel open, run `npx @podway/relay@latest status` on the relay host,
and open the printed `http://127.0.0.1:7373/...` URL on your computer.

If the tunnel immediately resets, check whether the SSH server disables
forwarding. Synology commonly sets `AllowTcpForwarding no`. Enabling it affects
every authorized SSH user, not only Podway, and requires administrator access:

```bash
sudo sed -i 's/^AllowTcpForwarding no/AllowTcpForwarding yes/' /etc/ssh/sshd_config
sudo systemctl restart sshd   # or: synosystemctl restart sshd, on some DSM versions
```

## `npm error code ENOTEMPTY` when I run `npx @podway/relay`

A previous `npx` run was cut off and left its cache folder half-written. Delete the cache (npm downloads
it again) and switch to the installed relay (see "How do I make the relay survive a reboot?"):

```bash
rm -rf ~/.npm/_npx
npm i -g @podway/relay@latest
relay status
```

## How do I see what the relay did without the web dashboard?

`relay status` prints it as tables — useful on a NAS where the dashboard's local page is out of reach:

```
STATE     UPTIME    LINK           REQ 24h   OK%  DATA
running   2d 4h     connected          412   98%  61 MB

POD                          REQ   OK%  LAST
afisha crawler               301   99%  12 s ago
crypto sail club              88   93%  3 min ago

SITE                         REQ   OK%  LAST ERROR
polymarket.com               145   97%  403 refused, 26 min ago
```

`--since 1h|24h|7d` changes the window, `--all` shows every row, `--json` is for scripts. DATA counts
tunnel traffic only (plain fetches have no size recorded).
