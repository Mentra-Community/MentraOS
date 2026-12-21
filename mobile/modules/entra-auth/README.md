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

Errors carry a code: `ENTRA_CANCELLED` (the person closed Microsoft's page),
`ENTRA_NO_ACCOUNT` (no account signed in), `ENTRA_CONSENT_REQUIRED` (the
directory hasn't approved the scopes), `ENTRA_INTERACTION_REQUIRED` (a silent
request Microsoft answers only with the person present: a revoked or expired
sign-in, a password change, Conditional Access asking again). Anything else,
such as no network, carries MSAL's own code on Android and `ENTRA_ERROR` on
iOS, with MSAL's description in the message on both.
