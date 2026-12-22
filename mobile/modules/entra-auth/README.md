# @mentra/entra-auth

Internal Expo module that gives the Mentra App a native Microsoft Entra public
client on Android and iOS. The deployment manifest supplies the authority and
client id at runtime: a Private Cloud's exact tenant, or, in the manifest built
into the app, Mentra's multitenant app at the `organizations` authority (company
sign-in on hosted Mentra). No customer registration is compiled into the
official app.

The TypeScript API supports account restore, interactive sign-in (with an
optional `login_hint` and `domain_hint`), silent token
acquisition for an arbitrary declared scope set, and local sign-out. Android
uses MSAL's system-browser/broker flow and derives its redirect URI from the app
package plus signing certificate. iOS uses `msauth.<bundle-id>://auth` and the
standard MSAL keychain group.

This module is the app's one MSAL setup, behind its provider-neutral deployment
auth contract: workspace sign-in, company sign-in and the Teams token all use it.
A workspace manifest qualifies Microsoft Entra only.

`getManagedSignInConfiguration()` reads the managed app configuration a
company's device management (Intune, for example) sets for company sign-in:
`workEmail`, `organizationAddress` and `hidePersonalSignIn`. Android declares
them in `res/xml/mentra_app_restrictions.xml` (app restrictions); iOS reads
`com.apple.configuration.managed`.
It is the device management's configuration only: Intune's app configuration
for managed apps reaches an account only once it is enrolled, after sign-in,
so it can't preset a first sign-in, and the module doesn't read it.

Errors carry a code: `ENTRA_CANCELLED` (the person closed Microsoft's page),
`ENTRA_NO_ACCOUNT` (no account signed in), `ENTRA_CONSENT_REQUIRED` (the
directory hasn't approved the scopes), `ENTRA_INTERACTION_REQUIRED` (a silent
request Microsoft answers only with the person present: a revoked or expired
sign-in, a password change, Conditional Access asking again),
`ENTRA_APP_PROTECTION_REQUIRED` (Conditional Access requires app protection and
the app isn't compliant; on Android only in a build with Intune's SDK). Anything else,
such as no network, carries MSAL's own code on Android and `ENTRA_ERROR` on
iOS, with MSAL's description in the message on both.

## Intune app protection (Android)

With `MENTRA_INTUNE_SDK=1` at prebuild, the module's config plugin (`app.plugin.js`) builds in Microsoft's
Intune App SDK, pinned with its hashes in `intune-sdk.json` and downloaded from Microsoft's GitHub release into
`mobile/.intune-sdk/`. It adds the SDK's Gradle build plugin, which rewrites the app's and its libraries' classes
onto the SDK's, and builds `android/src/intune` instead of the stub in `android/src/nointune`.

The app is single-identity: a work account that signs in with Microsoft is registered for management, and if its
company targets it with an app protection policy (and Company Portal is installed), the whole app is managed.
A personal Mentra account never reaches MSAL, so it is never registered and the SDK does nothing. The SDK gets its
tokens from `EntraClient`, the module's one MSAL client, for the account last signed in. The company must have
approved Microsoft Mobile Application Management (`DeviceManagementManagedApps.ReadWrite`) for them, which an admin
does on its own in the Mentra Portal's Company sign-in settings; without it the account stays unmanaged. Mentra's app
registration must not list it: a company without Intune couldn't connect then. On sign-out the account
is unregistered, and if it was managed a wipe follows; a selective wipe from the company does the same. The wipe
is the module's own (`WIPE_USER_DATA`, `AppDataWipe`): the SDK's default deletes only files tagged with the managed
account, so the module deletes all of the app's data but the SDK's own state, then ends the app's process. That state
is kept by its exact place (its database, its preference files, its log and telemetry caches: `isSdkState`), never by a
name found elsewhere, since a miniapp or a person's file can have any name. What a wipe reports as left is read from
disk after it. The wipe leaves a marker, and the next start deletes whatever the ending process wrote back before any store opens, so
the app opens fresh at sign-in and the glasses pair again. An account no policy manages is never wiped: the SDK
sends the wipe only for an enrolled account. SDK builds
declare MSAL's `protapp` capability, so Conditional Access that requires app protection asks for remediation.
Sign-out always reaches MSAL's: a failed account lookup or Intune unregistration is only logged (`SignOutFlow`). When Conditional Access requires app protection, the module has the SDK enroll the
app and then retries the token silently; it answers `ENTRA_APP_PROTECTION_REQUIRED` when that fails.

## Intune app protection (iOS)

The same flag builds in Microsoft's Intune App SDK for iOS: `plugin/withIntuneIos.js` fetches the commit
`intune-sdk.json` pins into `mobile/.intune-sdk/`, links its two frameworks as a local pod, writes the Info.plist
settings, `-intunemam` URL schemes and keychain group Microsoft's guide asks for, and tells the podspec to build
`ios/Intune` instead of the stub in `ios/NoIntune`. SDK 22, the line for Xcode 27, needs iOS 18, so only a build with the
flag does; every other build needs iOS 17, MSAL's minimum. The SDK and Xcode move together: see the
[spec](../../../../../design_docs/mobile/intune/spec.md#the-sdk-in-a-react-native-app) before changing either.

It works as on Android, with these differences:

- The SDK gets its own tokens from MSAL's cache, with the configuration the module gives it (`IntuneMAMSettings`):
  there is no token callback and no Company Portal.
- Sign-out unenrolls the account first, while MSAL still has the tokens the SDK needs for it, then signs out of MSAL.
- The wipe (`wipeDataForAccountId`, `AppDataWipe`) deletes the app's files, web storage, preferences and the
  keychain items in the app's own access group, and keeps what device management set, the Fleet phone ID and the SDK's
  state. That is kept by its exact place (`Library/.IntuneMAM`, the SDK's preference keys), never by a name elsewhere: a
  person's file can have any name. Once the SDK says it has finished, the module removes the Microsoft account and ends the app.
- Microsoft's sign-in page opens in a web view inside the app, since the SDK blocks the system's browser sheet that
  MSAL uses by default. Without the flag nothing changes.
- The first policy, or a remediation for Conditional Access, can make the SDK restart the app; then the person signs in
  again.

The rules that need no SDK (`ios/EntraAuthKit`) are a Swift package: `swift test --package-path
modules/entra-auth/ios/EntraAuthKit` on a Mac.

## The checks the SDK leaves to the app

The SDK enforces copy and paste, screen capture, the PIN and sharing to other apps by itself: on Android the build plugin
rewrites the classes that do them, `react-native-share`'s intents included; on iOS the SDK hooks the system's. The checks it leaves to the app are in
JavaScript, and the app asks them through `src/services/dataProtection.ts`, which it hands the engine as
`engine.configure({dataProtection})`:

- `isSaveToPhotoLibraryAllowed()` ("Save copies of org data"): the engine's camera-roll export asks before each save
  of glasses media. Refused, the item stays in the app's gallery (`BLOCKED_POLICY`), the glasses' copy is released
  as when automatic saving is off, and the gallery's setting says why. It is asked again at each resume, the app
  coming to the foreground included, so a relaxed policy saves what was kept out.
- `isOpenFromAllowed("files" | "camera")` ("Open data into org documents"): a miniapp's `blob.importFile` and phone
  photos ask before the picker or the camera opens. Refused, they answer as a cancel. On iOS `files` is Microsoft's
  "other" location: its local storage means the app's own sandbox.
- `showSharingBlockedDialog()`: Microsoft's message, shown whenever one of those is refused.
