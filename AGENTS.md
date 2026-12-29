# AGENTS.md

Repository implementation guidelines for coding agents working with MentraOS.

## Project Overview

MentraOS is an open source operating system, app store, and development framework for smart glasses.

- Architecture: Smart glasses connect to the user's phone via BLE; the Mentra App runs miniapps locally and connects to Cloud V2 services
- Mobile app: `mobile` (React Native with native modules)
- Android logic: `android_core`
- iOS native module: `mobile/ios`
- Backend & web portals: `cloud-v2` (Core, Runtime, Cloud Client, CLI, admin portal and sign-in site)
- Android-based smart glasses client: `asg_client` (uses `android_core` as a library)
- Websites: `cloud-v2/websites/` (admin portal, sign-in site). The workspace portal (Mentra Portal), the Mentra Miniapp Store and Mentra Console are separate, closed-source sites; Core serves the workspace portal's API (`/api/portal/*`).

### Established iOS behavior

- The Mentra App already supports screen-off and background operation using its
  Bluetooth background mode infrastructure. See `UIBackgroundModes` in
  `mobile/app.config.ts`.
- Bulk gallery transfers over the glasses' SoftAP already work in the background
  on iOS. Reuse the existing gallery and local network transport paths, including
  `mobile/modules/engine/src/services/asg/localNetworkTransport.ts`.
- Treat these as established product behavior when planning streaming features.
  Do not infer that iOS SoftAP or background operation is structurally impossible
  from generic platform restrictions or older spike notes. Investigate the new
  media pipeline and its routing requirements against the existing implementation.

## Monorepo Structure

This is a monorepo with module-specific guidance:

- `/mobile/AGENTS.md` - React Native mobile app guidelines

Consult module-specific AGENTS.md when working within that module.

## Project Structure & Module Organization

Core client app lives in `mobile/` (Expo React Native). Backend services, the Cloud Client, protocol package, CLI, web portals, and cloud tests live in `cloud-v2/`. The local Mentra Miniapp SDK is `mobile/modules/miniapp/`; developer tooling is in `sdk/`. Platform SDKs are in `mobile/modules/bluetooth-sdk/` and `sdk_ios/`; hardware tooling lives in `mcu_client/`. Example apps for integrators embedding `@mentra/bluetooth-sdk` and `@mentra/engine`, and the reference miniapp built with the Mentra Miniapp SDK (`examples/miniapp/`), live in `examples/` (see [`examples/README.md`](examples/README.md)). Public Mintlify docs live in `mintlify-docs/`; notes and plans live in `agents/` and `notes/` — see [`notes/README.md`](notes/README.md) for the specs/plans convention.

Changing a Miniapp SDK request (`mobile/modules/miniapp/src/protocol.ts`): a request whose arguments, fields or answer change gets a new name (`..._v2`), because the Mentra App lists the names it implements and the SDK refuses any other. There are no API levels, but there is a minimum version: `mentra-miniapp` writes the SDK's release into each build as `minHostVersion`, and the Mentra App checks it at install, update and launch. A new request type also needs an entry in `REQUEST_LIMITS` (`mobile/modules/engine/src/services/MiniappRequests.ts`), which says how long the app may take to answer it. See "Compatibility" in [`sdk/README.md`](sdk/README.md).

First-party miniapps and their backends also live in `miniapps/`. All of those
miniapps are part of this repository's source scope, for example
`com.mentra.captions` in `miniapps/captions/`.
Package identifiers can be found in `miniapps/**/miniapp.json`; the surrounding
component directories contain backend and deployment files. A separate backend
hostname does not imply a separate repository or third-party ownership.
The external first-party miniapp repositories are listed under
"Related Miniapp Repositories" below; their source can be private.

## Build Commands

### React Native (mobile)

- Start dev server: `npm start` or `bun start`
- Run on platforms: `npm run android`, `npm run ios` or `bun android`, `bun ios`
- Build Android: `npm run build-android`, `npm run build-android-release`
- Run tests: `npm test`, `npm test -- -t "test name"` (single test)
- Lint code: `npm run lint` or `bun lint`
- iOS setup: `cd ios && pod install && cd ..`
- Prebuild: `bun expo prebuild` (syncs native projects - NEVER use --clean or --clear flags!)

### Local Android compile checks

- ASG client compile check: `./scripts/check-android-compile.sh asg`
- Bluetooth SDK Android compile check: `./scripts/check-android-compile.sh bluetooth-sdk`
- Both checks: `./scripts/check-android-compile.sh`

The Bluetooth SDK Android sources under `mobile/modules/bluetooth-sdk/android`
are compiled through the generated Expo Android project at `mobile/android`,
matching CI. Do not rely on a system `gradle` install from the SDK source
directory; use the repo script so the Gradle wrapper and prebuild setup are
consistent. The Bluetooth SDK check runs with `-PmentraPublicSdk=true` so it
validates the public Maven artifact dependency shape.

### Cloud Backend (cloud-v2)

- Install deps: `cd cloud-v2 && bun install`
- Setup environment: `bun run setup` (or `bun run setup:test` for tests)
- Dev: `bun run dev`
- Type check: `bun run typecheck`
- Test: `bun run test`
- Web portals: `bun run dev:admin` or `bun run dev:portal`

## Prerequisites

### Recommended Platform

- **macOS or Linux** (recommended for mobile development) - Windows has known issues with this project
- Use **nvm** (Node Version Manager) to manage Node.js versions
- **Node.js 22.x** (recommended version)

### Required Software

- Node.js ^22.13.0 || ^24.3.0 || >=26.0.0 (22.x recommended; Expo SDK 58 requires it)
- nvm (Node Version Manager - highly recommended)
- npm/yarn/bun (bun preferred)
- Android Studio (for Android development)
- Xcode (for iOS development on macOS)
- Docker and Docker Compose (for cloud development)
- Java SDK 17 (for Android components)

## Code Style Guidelines

### Java/Android

- Java SDK 17 required
- Classes: PascalCase
- Methods: camelCase
- Constants: UPPER_SNAKE_CASE
- Member variables: mCamelCase (with m prefix)
- Javadoc for public methods and classes
- 2-space indentation
- EventBus for component communication

### TypeScript/React Native

- Functional components with React hooks
- Imports: Group by external/internal, alphabetize within groups
- Formatting: Prettier with single quotes, no bracket spacing, trailing commas (2-space indent)
- Navigation: React Navigation with typed params (expo-router for mobile)
- Context API for app-wide state
- Feature-based organization under src/
- Use try/catch with meaningful error messages
- Strict typing with interfaces for message types
- PascalCase for components/classes/interfaces/types, camelCase for variables/functions/hooks
- UPPER_SNAKE_CASE for environment keys

### Swift

- Use `swiftformat` for formatting

## Naming Conventions

- Code follows language-specific conventions (Java, TypeScript, Swift)

### Product & terminology (user-facing copy, docs, marketing)

- **`miniapp`** is always one word, lowercase, in running text.
- **Products take a capital `M`**: "Mentra Miniapp SDK", "Mentra Miniapp Store".
  When you write "miniapp SDK" capitalize it as "**Miniapp SDK**"; the full
  product name is "**Mentra Miniapp SDK**" (not "MentraOS miniapp SDK").
- The **iOS/Android mobile app** is the "**Mentra App**" (not "MentraOS app",
  not "Mentra app").
- **Miniapps in general** (apps that run on the Mentra platform) are "**Mentra
  miniapp**" / "**Mentra miniapps**" (not "MentraOS apps").
- The store is the "**Mentra Miniapp Store**".
- "**MentraOS**" stays as-is when it names the operating system / platform /
  repo (e.g. "MentraOS is the operating system for smart glasses"). Don't swap
  it for "Mentra" in those cases.
- The package identifier `@mentra/miniapp` is code; leave it in code formatting.

## Testing Guidelines

Cloud V2 services use Bun tests via `cd cloud-v2 && bun run test`; add suites in `cloud-v2/tests/` or beside the relevant package code and mock external providers. Mobile UI logic uses Jest (`bun test`, `bun test:watch`) with files colocated in `mobile/test/` and snapshots beside components. Features touching pairing, BLE, or transcription need unit coverage plus an end-to-end path.

## GitHub Actions runners

When adding or editing GitHub Actions workflows, use the
[`configure-workflow-runners` skill](.agents/skills/configure-workflow-runners/SKILL.md).
In the Mentra monorepo, Linux jobs run on its own EC2 runners; in this
repository's own workflows, on GitHub-hosted `ubuntu-latest`, never on
Mentra's own runners; macOS jobs run on the office Mac mini's self-hosted
runners. In the monorepo, do not add GitHub-hosted Linux runners unless the
user explicitly requests an exception. Apply this to reusable workflows and runner matrices too.

## Commit & Pull Request Guidelines

Write imperative, present-tense commit subjects (e.g., "Add BLE retry delay") and keep scope focused. Reference issue IDs or Slack threads in the body when applicable. Before opening a PR, run relevant `bun run test` suites and platform builds, attach log excerpts for hardware-dependent steps, and call out configuration updates. PR descriptions should outline scope, test evidence, and screenshots or screen recordings for UI-impacting changes.

### AI agent attribution

Do not add `Co-Authored-By:` trailers that name AI assistants (Claude, Codex, Copilot, etc.) to commit messages. Do not include "Generated with" or similar attribution lines (e.g., `🤖 Generated with [Claude Code]`) in commit messages or PR descriptions. Commits and PRs should reflect the human author responsible for the change; the tools used to produce it are not part of the durable record.

## Environment & Security Notes

When a feature or deployment needs a new or changed backend environment variable,
use [manage-cloud-env](.agents/skills/manage-cloud-env/SKILL.md), including for
first-party miniapps and their external repositories. Doppler is the source of
truth. Put environment-independent settings in a shared inheritable config;
keep environment-specific values in child configs. Check or establish the native
Doppler-to-Porter connection before writing settings. Porter application overrides
are a last resort, never the default workaround for a missing key or broken sync.
Create a Doppler project and a shared parent when onboarding a deployment that
has neither, even if it initially has only one deployment environment.

Cloud V2 services require local environment configuration; use `cloud-v2/scripts/setup.ts` and keep secrets out of the repository. Mobile secrets belong in `mobile/app.config.ts` or the secure config service—avoid committing device-specific tokens. Rebuild native projects after modifying BLE or camera modules to keep generated code in sync, and install Java 17, Android Studio, Xcode, Docker, and Bun/Node before the first build.

### Database Security

**CRITICAL**: When running MongoDB locally with Docker, always bind to localhost only:

```yaml
ports:
  - "127.0.0.1:27017:27017" # Correct - localhost only
  # NOT "27017:27017" which exposes to all interfaces
```

Automated ransomware scanners actively target exposed MongoDB instances. Use MongoDB Atlas for production deployments.

## Project Resources

- [GitHub Project Board - General Tasks](https://github.com/orgs/Mentra-Community/projects/2)
- [Discord Community](https://discord.gg/5ukNvkEAqT)

### Related Miniapp Repositories

- [Mentra Notes Miniapp](https://github.com/Mentra-Community/Mentra-Notes-Miniapp)
- [Mentra Call Miniapp](https://github.com/Mentra-Community/Mentra-Call)
- [Livestreamer Miniapp](https://github.com/Mentra-Community/Livestreamer-Miniapp)
- [Mentra AI Miniapp](https://github.com/Mentra-Community/Mentra-AI-Miniapp)
- [Mentra Enterprise Miniapp](https://github.com/Mentra-Community/Mentra-Enterprise-Miniapp)
- [Merge Miniapp](https://github.com/Mentra-Community/Merge-Miniapp) (`com.mentra.merge`)

If a MentraOS PR also requires changes to one of the external miniapps above, or
you are otherwise asked to change one of those miniapps:

1. Clone the external miniapp repository if needed, or pull the latest `main`
   branch if it is already available locally.
2. Make the changes in the external miniapp repository, bump its version, and
   push the changes directly to that repository's `main` branch.
3. Publish the new version to Mentra's miniapp hosts. The Mentra App bundles
   no miniapps: it installs and updates them from its deployment's host.

## Bug Report Logs

Use [the investigate-incident skill](.agents/skills/investigate-incident/SKILL.md)
for report IDs and incident Slack links. In the Mentra monorepo,
`scripts/get-logs report <rep_id>` wraps the script below and gathers the
glasses', phones' and lab runs' logs too.

Bug reports, feedback and automatic reports land in the Cloud V2 reports system, with ids like `rep_01...`.

```bash
./scripts/fetch-incident-logs.sh rep_01JZWY3V8N0F2E9GQ4T6KXH5RD --env staging
```

It saves `report.json` and every artifact (`NN-logs-<source>.json`, each `{entries: [{timestamp, level, message, source?}]}`, and screenshots) in `./incident-logs/<reportId>/`. Each environment has its own operator key with incident read, from its admin dashboard: `MENTRA_PROD_ADMIN_TOKEN` (admin.mentraglass.com), `MENTRA_STAGING_ADMIN_TOKEN` (admin.staging.mentraglass.com), `MENTRA_DEV_ADMIN_TOKEN` (admin.dev.mentraglass.com); `MENTRA_ADMIN_TOKEN` is the fallback. Without `--env` it tries every environment it has a key for. A failure prints the exact fix: a 404 means the report is on another environment. `--json` prints the report only; `--list` lists recent reports.

## Mentra Live BES firmware (sibling repo)

Glasses MCU firmware lives in the sibling `mentra-live-bes` repo, not this monorepo. Follow that repo's `AGENTS.md` when changing it.

After **every** BES firmware source change, run the OTA sanity gates in that repo (`./build_pz.sh OTA` or `python3 tools/verify_ota_build.py …`). A successful compile is not enough: a raw `best1502x_ibrt_bpone.bin` **>= 1,966,080 bytes** will brick a device that receives it via OTA. Do not install or release if that gate fails.

## Additional Documentation

- Mintlify docs: `/mintlify-docs/`
- Architecture specs, design docs, and working notes: `/notes/` (convention: [`notes/README.md`](notes/README.md))
- Module-specific implementation details: See module-specific `AGENTS.md` files
- Teams calling (ACS) native pipeline, end to end: [`mobile/modules/acs-meeting/README.md`](mobile/modules/acs-meeting/README.md), with the shared transport in [`mobile/modules/glasses-media/README.md`](mobile/modules/glasses-media/README.md)
