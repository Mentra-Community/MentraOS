# Mentra App Guidelines

This file is the module-local contributor and agent guidance for work under
`mobile/`.

## Overview

The Mentra App is a React Native app built with Expo and expo-router for file-based routing.

## Build and Test Commands

### Development

- Start dev server: `bun start` (expo start --dev-client)
- Run on Android: `bun android` (expo run:android)
- Run on iOS: `bun ios` (expo run:ios)
- Miniapps (`scripts/local-miniapps.mjs`): `bun start`, `bun android` and `bun ios` serve every miniapp of the checkout from its dev server (frontend only, against its `.env.example` dev backend), and the debug build installs each from its dev server's URL as a local build, with no QR code (`MENTRA_DEV_MINIAPPS=0` serves none). A local build updates through the same updater as every miniapp, from that URL only: when it opens, and on every save, which installs the new build and restarts the whole miniapp. With the dev servers stopped, the installed builds open as they are. Every other build bundles no miniapps: it installs them from its deployment's miniapp host and keeps them updated from there. The private Mentra monorepo has more miniapps than MentraOS; the flow is the same.
- Run the iOS app directly on an Apple Silicon Mac: `bun ios:mac` (local Release build with bundled JavaScript, background launch). Use `--build-only` to compile without replacing the running app, or `--debug` with a separate Metro server. Requires Xcode development signing; does not upload to TestFlight.
- Setup ADB port forwarding: `bun adb`

### Building

- Build Android release APK: `bun build:android:release`
- Build AAB for Google Play: `bun build:google:play` (generates signed AAB only)
- Upload to Google Play: `bun upload:google:play` (builds AAB and uploads to Play Store)
- Build iOS archive: `bun build:ios:archive`

### Versioning

The repository-root `package.json#version` is the release family's canonical
future-production base version. `mobile/package.json#version` mirrors it and CI
derives `X.Y.Z-dev.N` or `X.Y.Z-beta.N` identities without source edits.

- Change the root and coordinated package mirrors together only when starting a
  new release train. `.env` and `.env.example` are not version authorities.
- Coordinated CI supplies one pinned numeric build number to both platforms.
  Local builds use `mobile/scripts/build-number.mjs`.
- Beta store builds target staging services and are not production-promotable
  binaries. Production candidates are rebuilt from the selected source with
  production configuration and new store build numbers after Cloud promotion.
- A CI build (PR or release, Android and iOS, Mac included) carries its own
  values in Expo's `app.config` asset, `extra.mentraBuild`: OTA manifest URL,
  identity, build info and build number. The app reads them only from there
  (`packagedOtaPin`, `getAppBuildInfo`), and packaging rewrites them without
  recompiling. A local build has no `mentraBuild` and uses its `.env`
  (`EXPO_PUBLIC_ASG_OTA_VERSION_URL`, `EXPO_PUBLIC_MENTRAOS_VERSION`). Builds
  without a pin fail closed; a Super Mode manifest override remains available
  for deliberate local OTA testing. `MENTRAOS_OTA_CHANNEL=dev` (or
  `bun android-release --ota dev`) sets that pin to the newest finalized dev
  release's own manifest at build time (`scripts/ota-channel-pin.mjs`); a
  newer release needs a new build.
- Pull request Android APKs and signed iPhone/Mac apps are pinned to
  `ota-pr-<n>-<head sha>.json` in the `pr-builds` artifact CDN release, published by the `MentraOS ASG Client Build`
  workflow for the same PR head: the OTA index, which names each glasses
  model's manifest (`-mentra-live.json`, `-mentra-live-2.json`), as a release's
  `mentra-ota-<id>.json` does. Mentra Live's points at the coordinated ASG artifact
  whose source fingerprint matches the PR (no ASG build needed) or, when none
  exists, at an ASG client built from the PR. Installing a PR ASG over a
  coordinated build is a version-code downgrade that the exact-pin OTA flow
  handles through the uninstall-then-reinstall detour.
- PR CI reuses signed APKs/IPAs when mobile build fingerprints match, then replaces
  the packaged configuration and native build number and re-signs. Android also
  runs zipalign; iOS preserves the compiled executable and nested signatures.
  Keep PR configuration separate from the compiled JS bundle; changing ASG or
  firmware targets must not require recompiling unchanged mobile code.

### Testing

- Run tests: `bun test`
- Run tests in watch mode: `bun test:watch`
- Run single test: `bun test -- -t "test name"`
- Lint code: `bun lint`
- Type check: `bun compile`
- Bluetooth SDK Android compile check: `../scripts/check-android-compile.sh bluetooth-sdk`

`modules/bluetooth-sdk/android` contains the SDK Android sources, but local
Gradle checks should run through the generated `mobile/android` project via the
repo script above. The script installs mobile dependencies when needed, runs
`bun expo prebuild --platform android`, uses the generated Gradle wrapper, and
passes `-PmentraPublicSdk=true` for the SDK module check.

## Project Setup

### From Scratch (Android)

```bash
bun install
bun android
```

### From Scratch (iOS)

```bash
bun install
bun ios
```

### Expo prebuild safety

This project contains custom native code under `android/` and `ios/` that must
survive project generation. Never use `--clean` or `--clear` with
`expo prebuild`; those flags can delete the custom native projects.

```bash
# Correct: synchronize one generated project in place
bun expo prebuild --platform android
bun expo prebuild --platform ios

# Never run these in mobile/
bun expo prebuild --clean
bun expo prebuild --clear
```

This warning is specific to `expo prebuild`. A `--clear` flag on another tool,
such as Metro or `expo export`, has different semantics.

## Architecture and File Organization

### Key Changes

- **Routing**: File-based routing with expo-router (no more src/screens folder)
- **Imports**: Absolute paths instead of relative paths
- **Components**: Reusable components are grouped by feature
- **Theming**: New UI is Tailwind/Uniwind-first, with `useAppTheme()` for dynamic theme values
- **Entry Point**: expo-router/entry instead of traditional App.js
- **State**: React contexts provide app-wide services and Zustand stores hold app state

### File Structure

- `src/app/` - File-based routes; place screen components here
- `src/components/` - Reusable components organized by feature
- `src/contexts/` - React context providers and app-wide services
- `src/effects/` - App-level effects mounted by the navigation host
- `src/hooks/` - Reusable React hooks
- `src/i18n/` - English source strings, locale overrides, and translation helpers
- `src/services/` - Business logic and platform services
- `src/stores/` - Zustand state stores
- `src/utils/` - Utilities grouped into existing or clearly named feature folders
- `src/theme/` - Theme configuration and typed styling helpers

Prefer an existing feature directory. Create a new component or utility
directory only when no current category describes the responsibility.

## UI and Styling

- Prefer Tailwind/Uniwind `className` styles for new UI. Use semantic theme
  tokens such as `bg-primary-foreground` and `text-muted-foreground` rather
  than hard-coded colors.
- Use `useAppTheme()` from `@/contexts/ThemeContext` when a theme value must be
  passed through a React Native `style` object or a non-style prop such as an
  icon color. Do not import a runtime theme object to read the active palette.
- For theme-dependent styles that cannot be expressed with `className`, use
  `ThemedStyle` with the hook's `themed()` helper. Avoid adding a static
  `StyleSheet.create` block for theme-dependent values.
- Importing theme types or static primitives is acceptable; current colors and
  the selected light/dark variant must come from `useAppTheme()`.

## Navigation

Use the centralized navigation store for route mutations so app history,
animation, back prevention, and local-miniapp interception remain consistent:

```tsx
import {useNavigationStore} from "@/stores/navigation"

const {goBack, push, replace} = useNavigationStore.getState()
push("/settings/profile")
```

- Do not call expo-router's `router.push`, `router.replace`, or `router.back`
  directly from screens or ordinary components.
- Expo-router hooks such as `useLocalSearchParams` and `useFocusEffect` are
  appropriate for reading route state and reacting to focus.
- A direct router mutation is reserved for infrastructure that deliberately
  owns or bypasses the navigation store; document the reason at that boundary.

## Internationalization

- Do not hard-code user-facing copy when it belongs in the translation system.
- Add source keys to `src/i18n/en.ts`, and only there. The languages in
  `src/i18n/translations.lock.json` (Ukrainian and Spanish) are written from it
  by `bun run i18n:translate` (`scripts/i18n-translate.ts`, OpenAI, needs
  `OPENAI_API_KEY`), which translates what is new or changed. On a pull request
  that changes `en.ts`, the `Mentra App translations` workflow runs it and
  commits the result to the branch; `src/i18n/translations.test.ts` fails while
  a language is behind. A fix to a translation stays until its English changes;
  consistent terms go in `src/i18n/glossary.json`. `bun run i18n:translate --lang fr`
  adds a language. The other locale files are partial and inherit English.
- The screens show only the languages in `SCREEN_LANGUAGES`
  (`src/i18n/i18n.ts`) and English for every other: translating a language
  doesn't turn it on.
- Use the typed `tx` prop on Ignite components for declarative text:

  ```tsx
  <Text tx="settings:title" />
  <Button tx="common:ok" />
  ```

- Use `translate()` from `@/i18n` for imperative strings such as alert titles,
  messages, and native API arguments.

## Code Style and Type Safety

- TypeScript with React Native and Expo
- Imports: Group external, `@/` internal, and relative imports; alphabetize
  within groups
- Formatting: Use the checked-in Prettier configuration (double quotes, no
  semicolons, no bracket spacing, trailing commas)
- Components: Functional components with React hooks
- Naming: PascalCase for components, camelCase for functions/variables
- Type safety: `mobile/tsconfig.json` enables `strict` and `noImplicitAny`; do
  not add `any` when a concrete or shared domain type can describe the value
- Untyped boundaries: Validate or narrow external values as soon as they enter
  typed application code
- Error handling: Catch failures at I/O and user-action boundaries with
  meaningful context; use `Result`/`AsyncResult` from `typesafe-ts` in layers
  that model expected failures that way
- Performance: Use `memo`, `useMemo`, and `useCallback` for genuinely expensive
  work or identity-sensitive props, not mechanically on every component

## Working with MentraOS

- Backend server required for local testing
- Port forwarding: `bun adb` (sets up tcp:9090, tcp:3000, tcp:9001, tcp:8081)
- Bluetooth functionality for glasses pairing
- **Background timers on Android are always native** (no env var, dev and
  release alike). If startup shows a "Background timers unavailable" alert or
  red-boxes in the nitro module, your dev client's native binary predates
  `react-native-nitro-bg-timer` — rebuild with `bun android`. Until then,
  backgrounded behavior is broken: engine timers freeze and local miniapps
  (captions, wake words) stop whenever the app isn't foregrounded.

## Mapbox tokens (two different credentials!)

- **Public token (`pk.…`)** — runtime map rendering. Lives in `.env` as
  `EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN`. Safe to ship in the app.
- PR builds and coordinated releases take it from the Doppler config of their
  backend (`mentra-mobile-client` dev, stg or prd). A local `.env` edit
  updates neither.
- Mentra Maps also embeds a public token in its bundle. App builds and dev
  miniapp deploys pack it with the app's `EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN`;
  staging and prod miniapp deploys use the repository variable
  `PUBLIC_MAPBOX_TOKEN`. A rotation updates all four: the three Doppler
  configs and the variable. The token is part of the bundle's bytes, so after
  rotating it, deploy the navigation miniapp again on each environment: the
  host gets a build with another hash, and phones update to it. Its
  `miniapp.json` version needs no bump.
- **Downloads token (`sk.…`, secret scope `Downloads:Read`)** — build time only,
  authenticates downloading Mapbox's binary SDKs. Never shipped. It must live in:
  - `~/.netrc` for iOS (SPM reads it): `machine api.mapbox.com login mapbox password sk.…`
  - `MAPBOX_DOWNLOADS_TOKEN` env var for Android (Gradle maven repo auth)
  - GitHub Actions secret `MAPBOX_DOWNLOADS_TOKEN` for CI

Gotchas learned the hard way (2026-07):

- Most Mapbox package downloads are unauthenticated, but the **Navigation SDK
  binaries (`dash-native`) return 401 without a valid token from an account with
  an active (billing-enabled) subscription** — "an active subscription is
  required" means add a payment method + activate Navigation, not a token issue.
- Secret token values are shown **once** at creation. Store them in the company
  password manager, under a **shared org Mapbox account** — a departed
  employee's personal account once held our only working token.

## Sentry Configuration (iOS)

Sentry source map and debug symbol uploads are **disabled by default** to prevent build failures when the `SENTRY_AUTH_TOKEN` is not configured.

### Enabling Sentry Uploads

To enable Sentry uploads for production builds:

1. Obtain your Sentry auth token from https://sentry.io/settings/account/api/auth-tokens/
2. Add the token to your environment:
   - **Option 1**: Add to `ios/.xcode.env.local` (recommended for local development):
     ```bash
     export SENTRY_AUTH_TOKEN=your_token_here
     export SENTRY_DISABLE_AUTO_UPLOAD=false
     ```
   - **Option 2**: Set as environment variable in your CI/CD pipeline:
     ```bash
     export SENTRY_AUTH_TOKEN=your_token_here
     export SENTRY_DISABLE_AUTO_UPLOAD=false
     ```

### Disabling Sentry Uploads

Sentry uploads are disabled by default. To explicitly disable them:

```bash
export SENTRY_DISABLE_AUTO_UPLOAD=true
```

This is already set in `ios/.xcode.env`, so builds will work without Sentry credentials.

## Development Environment Setup

### Recommended Platform

- **macOS or Linux** (recommended) - Windows has known issues with this project
- Use **nvm** (Node Version Manager) to manage Node.js versions
- **Node.js 22.x** (recommended version)

### Prerequisites

- Node.js ^22.13.0 || ^24.3.0 || >=26.0.0 (22.x recommended; Expo SDK 58 requires it)
- nvm (Node Version Manager - highly recommended)
- bun (preferred package manager)
- Android Studio (for Android development)
- Xcode (for iOS development on macOS)
- EAS CLI for building

### For nvm Users (Node.js version manager)

If you're using nvm and getting "command 'node' not found" errors during Android builds:

1. Run the fix script: `./scripts/old/fix-react-native-symlinks.sh`
2. This creates symlinks that prevent React Native libraries from executing node commands during build

This is needed because:

- Android Studio doesn't inherit shell PATH from nvm
- Some React Native libraries try to execute `node` commands during Gradle configuration
- The symlinks provide the React Native path directly, avoiding node command execution
