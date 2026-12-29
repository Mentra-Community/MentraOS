# MentraOS Miniapp SDK — developer guide

This is the workspace for building **and developing** the MentraOS miniapp SDK.
If you just want to *use* the SDK to write a miniapp, you don't need this folder —
run `bunx create-mentra-miniapp` and read [`docs/`](./docs/README.md). This guide
is for engineers working **on** the SDK itself or running the in-repo example.

## Documentation map

| If you want to… | Read |
| --- | --- |
| **Use the SDK** to build a miniapp (API, session, modules, React hooks) | [`../mobile/modules/miniapp/README.md`](../mobile/modules/miniapp/README.md) — the package reference |
| **Per-module deep dives** (return shapes, events, error codes) | [`docs/`](./docs/README.md) — start with [`two-layer.md`](./docs/two-layer.md) |
| **Use the CLI** (`dev` / `pack` / `manifest` / …) | [`miniapp-cli/README.md`](./miniapp-cli/README.md) |
| **Architecture / status walkthrough** | [`../agents/miniapp-sdk-overview.md`](../agents/miniapp-sdk-overview.md) |
| **Develop the SDK / run the example from a fresh clone** | this file (below) |

## Layout

This `sdk/` folder is a standalone [Bun workspace](https://bun.sh/docs/install/workspaces)
(`sdk/package.json` → `workspaces`). Note that **the SDK source does not live in
`sdk/`** — it's pulled in from the mobile module:

| Path | What it is |
| --- | --- |
| `../mobile/modules/miniapp` | **The actual `@mentra/miniapp` SDK source** (a workspace member, despite living outside `sdk/`). |
| `sdk/miniapp-cli` | `@mentra/miniapp-cli` — the `mentra-miniapp` author CLI (`dev`, `pack`, …). |
| `examples/miniapp` | Reference miniapp that consumes both via `workspace:*` (a member of this workspace, despite living outside `sdk/`). The thing you run to see the SDK work. |
| `sdk/create-mentra-miniapp` | The `bunx create-mentra-miniapp` scaffolder + template. The template pins published versions, **not** `workspace:*`. |
| `sdk/docs` | Per-module SDK reference (`session.<module>`). |

Because `examples/miniapp` depends on `@mentra/miniapp` via `workspace:*`, it
resolves to the **source** package — which means that package must be **built
to `dist/`** before the example can import it.

## First-time setup

```bash
cd sdk
bun install
```

`bun install` runs a `postinstall` that builds `@mentra/miniapp` for you, so
`dist/` exists from the start. (If that build fails for any reason it only
*warns* — install still succeeds — and you can build it by hand:
`cd ../mobile/modules/miniapp && bun run build`.)

## Running the example

```bash
cd examples/miniapp
bun run dev
```

This validates `miniapp.json`, builds the example's `dist/`, serves it over your
LAN, and prints a QR code. On your phone: **Mentra app → Settings → Developer
settings → Mini App Development → Scan Mini App QR Code** (phone and laptop must
be on the same Wi-Fi, or run `bun run dev --usb` to go over the USB cable
instead). See [`miniapp-cli/README.md`](./miniapp-cli/README.md) for
`dev` / `pack` details.

## Developing the SDK itself

The example bundles `@mentra/miniapp` from the SDK's compiled `dist/` (it is
bundled *in*, not externalised — see `examples/miniapp/build.ts`). So when you
change SDK source, you must recompile `dist/` for the example to pick it up.

Code that Bun runs rather than bundles needs no rebuild: under Bun, the
package's `bun` export condition resolves `@mentra/miniapp` to `src/`. So
`bun test`, a miniapp's backend and the harness's scenarios (the background and
`fakeSession`) always run the current SDK source.

**The normal loop — rebuild after a change:**

```bash
# 1. edit  ../mobile/modules/miniapp/src/...
# 2. rebuild the SDK
cd ../mobile/modules/miniapp && bun run build
# 3. rebuild the example bundle (or rely on `bun run dev`'s file watcher,
#    which rebuilds the example on save and hot-reloads the phone)
```

`bun run dev` in the example already watches the *example's* files and rebuilds
+ reloads on save — but it does **not** watch the SDK source. After an SDK
change, rebuild the SDK (`bun run build` in `mobile/modules/miniapp`); the
example's watcher then picks up the new `dist/` on its next rebuild.

**Optional — auto-recompile the SDK on save:** run the SDK's watch mode in a
second terminal so you don't rerun `build` manually:

```bash
cd mobile/modules/miniapp
bun run dev        # tsc --watch — re-emits dist/ on every save
```

We keep these two steps explicit rather than chaining the watchers together:
interleaved watcher output and racey rebuilds (the example bundling a
half-written `dist/`) cost more in confusion than the manual `build` saves.

## Compatibility

A miniapp and the Mentra App that runs it agree in two steps.

**At install, update and launch, the release.** The SDK's version follows the
Mentra App release (`@mentra/miniapp` 3.5.x goes with app 3.5). `mentra-miniapp
pack` and `dev` write that release's `x.y.0` into every built `miniapp.json` as
`minHostVersion`, unless the miniapp sets a higher one by hand. Every build of a
release line says the same, so rebuilding a miniapp against a newer SDK of the
same line never asks for a newer app. The Mentra App refuses, before
downloading it and again at every launch, a miniapp built for a newer release
("needs a newer Mentra App"), and one built for a release older than
`OLDEST_MINIAPP_RELEASE`
(`mobile/modules/engine/src/services/manifestVersionGate.ts`) ("needs an
update"). Raise that constant only in a release that removes or renames a
request older miniapps call.

**At each call, the request.** In CONNECT_ACK the Mentra App lists every
request type it implements (`requestTypes`). The SDK checks each request against
that list before sending it, and refuses one the app doesn't list with
`NeedsNewerMentraAppError` (code `NEEDS_NEWER_APP`), whose message names the
request and asks the person to update the Mentra App. A miniapp needs no code of
its own for this, and an older app never fails a call silently.

So that "listed" means "supported with this exact shape", **a request whose
arguments, fields or answer change gets a new name** (`miniapp_camera_capture`
→ `miniapp_camera_capture_v2`); the app keeps the old name only while it still
runs it. Adding a new request needs nothing more: an app without it doesn't
list it.

**Time limits.** The Mentra App limits every request it answers, and tells the
miniapp with `ACTION_TIMEOUT`. `REQUEST_LIMITS`
(`mobile/modules/engine/src/services/MiniappRequests.ts`) has the limit of each
request type. Time a person takes over a picker or a prompt doesn't count, which
only the app can tell. So the SDK has no limit of its own: it waits for the
app's answer, and rejects with `NOT_CONNECTED` as soon as the app can't be
reached. `timeoutMs` on a photo is the miniapp's own deadline, for a photo that
is worthless after a while. Changing a limit changes the app, not the miniapps.

**Streams.** A subscription to an event stream the Mentra App doesn't know
(`session.glasses.onWearState` on an app older than `glasses_wear`) is
accepted and never fires. A stream's docs say so; a miniapp treats "no event
yet" as "unknown".

**Settings.** When the Mentra App meets a setting value it doesn't understand
(a type or form field a newer release added), it reports the key as
`configurationUnsupported` instead of dropping it, and
`session.configuration.get(key)` throws `NeedsNewerMentraAppError`. A
`miniapp.json` whose configuration declaration it can't read reports every key
it names the same way.

## Useful scripts

From `sdk/`:

| Command | Does |
| --- | --- |
| `bun run build` | Build the `@mentra/miniapp` SDK (alias for the mobile-module build). |
| `bun run test` | Run the SDK's test suite. |

From `mobile/modules/miniapp/`:

| Command | Does |
| --- | --- |
| `bun run build` | One-shot compile to `dist/`. |
| `bun run dev` | `tsc --watch` — recompile `dist/` on save. |
| `bun run typecheck` | Type-check without emitting. |
| `bun run test` | Run SDK tests. |

## Troubleshooting

**`Cannot find module '@mentra/miniapp/background'` / "couldn't find background"
when running the example.**
The SDK's `dist/` hasn't been built. The `./background` (and `./ui`, `./react`)
subpath exports resolve to `dist/...`, which is gitignored — a fresh clone has
no `dist/` until it's compiled. Fix:

```bash
cd mobile/modules/miniapp && bun run build
```

`bun install` from `sdk/` does this automatically; you only hit this if the SDK
was edited/cleaned and not rebuilt.

**`workspace:*` won't resolve / `@mentra/miniapp` not found at install time.**
Run `bun install` from `sdk/` (the workspace root where `bun.lock` lives), not
from inside `examples/miniapp/`. The workspace includes `../mobile/modules/miniapp`,
so that path must be present in your checkout (no sparse clone).

**Using `npm` instead of Bun.** This workspace is Bun-only: `workspace:*` is a
Bun/pnpm/yarn protocol, the CLI bin is a raw `.ts` file, and the builds use
`Bun.build`. Use `bun`.
