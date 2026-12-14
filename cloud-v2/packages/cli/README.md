# @mentra/cli

The Mentra developer CLI, the `mentra` command. Run, build and pack Mentra
miniapps, and sign in to Mentra.

It wraps [`@mentra/miniapp-cli`](https://www.npmjs.com/package/@mentra/miniapp-cli)
(the `dev` / `build` / `pack` author flow) and adds `login`, `whoami`,
`workspace` and `logout`.

> **Bun-only.** This CLI ships as TypeScript and runs under [Bun](https://bun.sh)
> (`#!/usr/bin/env bun`). Use `bun` / `bunx`, not `npx`/Node.

## Install

```bash
bun add -g @mentra/cli@dev
mentra --help
```

Or run without installing:

```bash
bunx @mentra/cli@dev --help
```

## Common commands

```bash
mentra dev --env prod                 # dev server, signing in first if needed; opens on your phone from any network
mentra dev --env prod --share         # also let anyone with its relay link open it, from a Mentra App on any account
mentra build                          # build the current miniapp
mentra pack                           # build and write build/, ready to upload to your miniapp's URL (use --sign to sign)
mentra login --env prod               # sign in to Mentra in your browser, ahead of time
mentra whoami --env prod              # who you are signed in as
mentra workspace show --env prod      # your workspaces and your role in each
mentra logout --env prod              # sign out on this computer
```

Run `mentra <command> --help` for the full option set.

## Which environment

Every command that talks to Mentra names its environment; there is no default
and the CLI remembers none, so a command does exactly what it says.

| Option | Core | Mentra App |
| --- | --- | --- |
| `--env prod` | `https://core.mentraglass.com` | The Mentra App from the App Store and Google Play. Developers outside Mentra use this one. |
| `--env staging` | `https://core.staging.us-west-2.mentraglass.com` | Mentra's beta builds. |
| `--env dev` | `https://core.dev.us-west-2.mentraglass.com` | Mentra's development builds. Not "for development". |
| `--core-url <url>` | That Core | A Mentra Private Cloud, or a Core on your computer (`--core-url http://localhost:3000`). |

Give one of `--env` and `--core-url`. Use the environment of the Mentra App on
your phone: `mentra dev` reaches it through that environment's dev relay
(`mentra.run`, `staging.mentra.run`, `dev.mentra.run`). Each Core has its own
login; a command never sends one Core's tokens to another.

`build`, `pack` and `miniapps keys` don't talk to Mentra and take no `--env`.

## Develop

```bash
mentra dev --env prod --backend-port 3150
```

`mentra dev` builds your miniapp, watches it and serves it from your computer.
Signed in, it also opens it through Mentra's dev relay and prints a link that
opens it in your Mentra App from any network; `--backend-port` carries your
local backend too, at `<address>__backend/`. With no login for that
environment, it signs you in first in your browser. Without a terminal (an
agent, CI), it stops instead and prints the `mentra login` command to run. A
Private Cloud or local Core has no relay: there `mentra dev` serves on your
local network only and needs no login.

## Publishing a miniapp

A miniapp is published at its own URL. `mentra pack` writes `build/`: the
served `miniapp.json`, the icon and the bundle ZIP. Upload that folder to your
miniapp's URL, as is; the Mentra App installs and updates the miniapp from
there. To list it in the Mentra Miniapp Store's directory, submit its URL at
[apps.mentraglass.com](https://apps.mentraglass.com). Neither needs this CLI to
be signed in.

## Sign in

```bash
mentra login --env prod
```

`mentra login` opens your browser at Mentra's sign-in page. When you have
signed in, the browser returns to the CLI on this computer, which listens on
`http://127.0.0.1:53682` (or 53683 or 53684 when that port is busy) only while
it waits. The CLI always prints the sign-in URL too, so you can open it yourself.

The CLI keeps your login in the OS keychain. Where there is no keychain, it uses
a file only you can read (mode `0600`) in `~/.mentra/cli-v2`, or in
`MENTRA_CLI_HOME` when set. It renews the login as you use it, and at once when
Core refuses its current access token. When Mentra's sign-in server no longer
accepts the login, for example after you signed out everywhere from your Mentra
account, the next command prints ``Session expired. Run `mentra login --env prod`.``
and the CLI forgets the login.

```bash
mentra whoami --env prod   # email, Core user ID, sign-in server, Core, expiry
mentra logout --env prod
```

`mentra logout` ends this login at Mentra's sign-in server and deletes it from
this computer. It prints `Signed out`, or `Signed out locally; server sign-out
not confirmed` when the sign-in server could not confirm it; the login is
deleted from this computer either way. It ends only this login: your other CLI
logins and Mentra sign-ins stay signed in.

### As another account

`mentra login` signs in with the account your browser is already signed in to
Mentra with. To sign in as someone else, run:

```bash
mentra login --env prod --another-account
```

The browser then asks you to sign in again, so you can choose the account.

### Without a local browser

On a machine without a browser, for example over SSH, run:

```bash
mentra login --env prod --no-browser
```

The CLI prints the sign-in URL and the loopback port it is waiting on. Open the
URL in a browser on a computer that can reach that port. Over SSH, forward the
port when you connect, then open the URL in your local browser:

```bash
ssh -L 53682:127.0.0.1:53682 you@build-server
```

If the CLI reports another port (53683 or 53684), forward that one instead.

## Sign-in server

The CLI asks the Core which Mentra sign-in server and CLI client to use
(`/api/cli/config`). To set them yourself, set both `MENTRA_CLI_OIDC_ISSUER` and
`MENTRA_CLI_CLIENT_ID`.

| Setting | Meaning |
| --- | --- |
| `MENTRA_CLI_OIDC_ISSUER`, `MENTRA_CLI_CLIENT_ID` | The sign-in server and CLI client, instead of asking Core. |
| `MENTRA_CLI_HOME` | Where the CLI keeps files. Default `~/.mentra/cli-v2`. |

URLs must be HTTPS; plain HTTP is accepted only for `127.0.0.1`, `localhost`
and `[::1]`.

In the MentraOS repository, `bun run mentra <command>` from `cloud-v2/` runs
this checkout's CLI, with the same options.

## Workspaces

A person may belong to several workspaces. Administer them (members,
invitations, roles) in Mentra Portal.

```bash
mentra workspace show --env prod                  # your workspaces and your role in each
mentra workspace create "Your Team" --env prod    # create a workspace, with you as its Owner
```

## Optional publisher signatures

`mentra pack` writes an unsigned bundle. It does not create or read publisher
keys, including keys configured through environment variables.

To opt into publisher signatures explicitly, create and back up a durable
Ed25519 key, then sign with `pack`:

```bash
mentra miniapps keys create --package com.example.myminiapp
mentra miniapps keys export --package com.example.myminiapp ./publisher-key.json
mentra pack --sign
```

The CLI stores publisher keys in the OS keychain when available and otherwise
uses mode-`0600` files beneath `~/.mentra/cli-v2/signing-keys/`. Import the same
key on another machine with
`mentra miniapps keys import --package com.example.myminiapp <path>`. Losing it
prevents a later release from updating the established package identity.

For an explicitly signed `pack`, CI may pass `--signing-key <path>`, set
`MENTRA_MINIAPP_SIGNING_KEY_FILE`, or provide the exported JSON through
`MENTRA_MINIAPP_SIGNING_KEY_JSON`; these inputs are used without persisting the
key.

Phones that already installed a signed release retain its publisher pin and
require that same key for future updates.

Phones apply the same rule to development builds. `mentra dev` serves unsigned
code under the manifest package name, so a phone runs it in place of an unsigned
install of that package (or when none is installed) and refuses it while the
package is installed with a publisher signature. Uninstall the signed miniapp
from the phone first; uninstalling clears its recorded key. A dev build needs no
login: the phone requests the miniapp's `session.auth` token for that package
exactly as it does for an installed one.
