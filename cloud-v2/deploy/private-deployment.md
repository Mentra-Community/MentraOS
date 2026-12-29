# Mentra Private Deployment contract

This is the cloud-neutral operator contract for a Mentra Private Deployment.
The customer runs Core and Runtime as separate services from one immutable,
public OCI image. Platform templates configure these processes; they do not
require a customer-specific fork or APK.

```text
ghcr.io/mentra-community/mentra-cloud:<release-identity>
ghcr.io/mentra-community/mentra-cloud:<source-commit>
ghcr.io/mentra-community/mentra-cloud@sha256:<digest>
```

Deploy the digest form. Tags are discovery aids. The current image targets
`linux/amd64`, has no default command, and is started twice:

| Service | Command |
| --- | --- |
| Core | `bun packages/core/src/index.ts` |
| Runtime | `bun packages/runtime/src/index.ts` |

Core owns persistent users, refresh sessions, signing keys, Runtime-token
minting, and miniapp-token minting. Runtime owns device/media capabilities and
receives only Core's public verification material. Do not give Runtime Core's
private keys or database credentials.

## Configuration boundaries

| Class | Examples | Storage |
| --- | --- | --- |
| Service configuration | URLs, module selectors, issuer metadata, ports, version floors | Container environment |
| Secrets | Mongo credentials, refresh pepper, signing private keys, ACS connection string | Secret manager/container secret references |
| Mentra App policy | Workspace name, service URLs, auth, branding, legal links, miniapps, glasses, features, telemetry | Deployment manifest served by Runtime |

Never put secrets in the image, deployment manifest, command line, or source
repository.

## Core configuration

| Variable | Kind | Meaning |
| --- | --- | --- |
| `PORT` | Public | HTTP port; defaults to `3000`. |
| `MONGO_URL` | Secret | Connection string of a MongoDB 8.0 replica set, naming Core's database. Workspace changes are transactions across collections, so a standalone `mongod` is not enough. MongoDB-compatible services (Azure Cosmos DB, Azure DocumentDB) are not supported. |
| `REFRESH_TOKEN_PEPPER` | Secret | Stable high-entropy refresh-token hashing key. |
| `MENTRA_JWT_PRIVATE_KEY` | Secret | Ed25519 PKCS#8 body for access and Runtime tokens, and the sign-in server's tokens. |
| `MENTRA_JWT_PUBLIC_KEY` | Public verification material | Matching Ed25519 SPKI body. |
| `MENTRA_MINIAPP_JWT_PRIVATE_KEY` | Secret | Separate Ed25519 PKCS#8 body for miniapp tokens. |
| `MENTRA_MINIAPP_JWT_PUBLIC_KEY` | Public verification material | Matching Ed25519 SPKI body. |
| `CLOUD_CORE_ISSUER` | Public | Deployment-unique HTTPS Core origin, written exactly (no trailing slash): Core names itself by it in every token, and miniapp backends bound to this Core (`MENTRA_CORE_URL`, the same origin) accept it. |
| `CLOUD_CORE_OIDC_PROVIDERS` | Public | Explicitly trusted workforce OIDC providers as JSON. |
| `CLOUD_CORE_ADMIN_EMAILS` | Public | Organization Admins: comma-separated emails, verified by the provider (see below). |
| `CLOUD_CORE_ADMIN_PORTAL_URL` | Public | The admin portal's HTTPS origin; Core's own origin when Core serves the portal. |
| `CLOUD_CORE_ADMIN_STATIC_DIR` | Public | The built admin portal in the image, `/app/admin-dist`. Core serves it on its own host. |
| `CLOUD_CORE_OIDC_ISSUER` | Public | Core's sign-in server: Core's own HTTPS origin. |
| `CLOUD_CORE_MCP_URL` | Public | Optional. The Mentra MCP's HTTPS origin, when it isn't Core's own host, where AI clients add the bare origin; unset, they use `<CLOUD_CORE_OIDC_ISSUER>/mcp`. |
| `CLOUD_CORE_OIDC_COOKIE_KEYS` | Secret | Comma-separated keys (each at least 32 characters) that sign the sign-in server's cookies. |
| `CLOUD_CORE_OIDC_CLIENTS` | Public | The sign-in server's clients as JSON: the admin portal, with its callback on Core's origin. |
| `CLOUD_CORE_OIDC_ADMIN_PORTAL_CLIENT_SECRET` | Secret | The admin portal's client secret at Core's sign-in server (at least 32 characters). |
| `ENTRA_BROWSER_CLIENT_CERTIFICATE` (the name in `browser.clientCertificateEnv`) | Secret | Core's sign-in server's credential at the provider: an RSA private key and its certificate, in PEM, in that order (literal `\n` line breaks are accepted). The provider holds the certificate (without the key). |
| `CLOUD_CORE_ENABLED_FEATURES` | Public | Optional. The first-party features this deployment has bought, as comma-separated `feature[:package+package]` entries. Names are case-sensitive; Fleet needs `fleet.managed`. An entry with packages (`call.unlimited:com.mentra.call`) also grants that feature to every signed-in person, in those packages' miniapp tokens only. Blank leaves a feature to its own settings. See [Fleet integration](../docs/fleet-integration.md) and [Licenses and seats](../docs/licenses.md#features-in-miniapp-tokens). |
| `CLOUD_CORE_FLEET_URL` | Public | Optional. Fleet's base URL. Unset means Fleet is not installed. The size and time limits (`CLOUD_CORE_FLEET_MAX_BODY_BYTES`, `CLOUD_CORE_FLEET_MAX_RESPONSE_BYTES`, `CLOUD_CORE_FLEET_MAX_ASSET_BYTES`, `CLOUD_CORE_FLEET_TIMEOUT_MS`, and the membership history lookback `CLOUD_CORE_FLEET_HISTORY_MAX_DAYS`) are in [Fleet integration](../docs/fleet-integration.md). |
| `CLOUD_CORE_FLEET_SECRET` | Secret | Optional. The secret that signs what Core forwards to Fleet. Required when `CLOUD_CORE_FLEET_URL` is set. |
| `CLOUD_CORE_REGISTRY_STATUS_TTL_SEC` | Public | Optional. How long the Mentra App keeps the miniapp registry's status answer, in seconds, from 1 to 604800 (a week). Default `21600` (6 hours). See [The miniapp registry](../docs/registry.md). |
| `CLOUD_CORE_BILLING_URL` | Public | Optional, hosted Core only: a Private Cloud leaves it unset, and billing is not installed. The billing portal module's base URL. See [Portal modules](../docs/portal-modules.md). |
| `CLOUD_CORE_BILLING_SECRET` | Secret | Optional. The secret that signs what Core forwards to the billing module. Required when `CLOUD_CORE_BILLING_URL` is set. |

Signing keys and the refresh pepper must survive upgrades. An Entra provider is
configured explicitly:

```json
[
  {
    "id": "workforce",
    "protocol": "oidc",
    "providerKind": "microsoft-entra",
    "tenantId": "acme-private",
    "issuer": "https://login.microsoftonline.com/<tenant-id>/v2.0",
    "jwksUrl": "https://login.microsoftonline.com/<tenant-id>/discovery/v2.0/keys",
    "audience": "<core-api-client-id>",
    "subjectClaim": "oid",
    "directoryTenantClaim": "tid",
    "expectedDirectoryTenantId": "<tenant-id>",
    "requiredScopes": ["mentra.session"],
    "allowedClientIds": ["<mobile-client-id>"],
    "verifiedEmailDomains": ["acme.example"],
    "browser": {
      "clientId": "<core-api-client-id>",
      "clientCertificateEnv": "ENTRA_BROWSER_CLIENT_CERTIFICATE",
      "scopes": ["openid", "email", "profile"],
      "emailClaim": "email",
      "displayName": "Acme"
    }
  }
]
```

Core issues an opaque Mentra user id. It retains provider metadata only for host
integrations such as proving an ACS token belongs to the same Entra employee.
Miniapp tokens never contain the federated identity.

A person signed in through a configured provider is a verified account for the
miniapp registry: installing a miniapp URL from their phone registers it in
this Core's registry, with the same limit of 120 registrations an hour per
person. No Mentra account or email is involved. See
[The miniapp registry](../docs/registry.md#verified-accounts).

### Admin portal sign-in

Core serves the admin portal and its own sign-in server at its origin. The
admin portal is a client of the sign-in server, which signs people in with the
provider's `browser` settings: the Core API app registration as a confidential
client that signs in with a certificate (`private_key_jwt`, `openid email profile`, a `nonce`). No client
secret is used: upload the certificate in `ENTRA_BROWSER_CLIENT_CERTIFICATE` to the app (Certificates &
secrets > Certificates). Core refuses a provider configured with the old `clientSecretEnv`. Register
`https://<core host>/interaction/callback/workforce` (the provider's `id`) as a
web redirect URI of that app, and request the `email` optional claim in its ID
token. A person signing in to the admin portal is the same Core user as on
their phone (`oid`).

To make the credential, create a key and a self-signed certificate, upload the
certificate (never the key) to the app, and store both, key first, as the
secret Core reads; then delete the local copies. On Azure, `setup.sh` does this
itself, and `setup.sh renew-certificates` renews it:

```bash
umask 077
openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 730 -subj '/CN=Mentra admin portal' \
  -keyout key.pem -out certificate.pem
az ad app credential reset --id <core-api-client-id> --cert @certificate.pem --append
cat key.pem certificate.pem > entra-browser-client-certificate.pem   # the value of ENTRA_BROWSER_CLIENT_CERTIFICATE
```

```json
[
  {
    "clientId": "admin-portal",
    "kind": "admin_portal",
    "secretEnv": "CLOUD_CORE_OIDC_ADMIN_PORTAL_CLIENT_SECRET",
    "redirectUris": ["https://<core host>/api/admin/auth/callback"]
  }
]
```

An email the provider asserts is verified only in a domain on
`verifiedEmailDomains` (exact match; list each subdomain), and never when the
token says `email_verified: false`. An Organization Admin is a person whose
verified email is on `CLOUD_CORE_ADMIN_EMAILS`. Tools use operator keys
(`mak_...`); an allowlisted `api-key@<keyId>.local` admin key made before
operator keys becomes one at Core's startup and keeps its token (see
[`docs/workspaces.md`](../docs/workspaces.md)).
Core refuses at startup a Mentra domain, a non-canonical or duplicate domain,
`browser` settings without `openid` or without their secret, and more than one
provider with `browser` settings. Without `browser` settings Core still serves
the portal, and its sign-in answers "Sign-in is not configured".

See [`docs/signin.md`](../docs/signin.md) for sessions, cookies and revocation.

## Runtime modules

`RUNTIME_SERVICES` is a comma-separated positive allowlist. Unknown names fail
startup. When absent, blank, or `full`, Runtime retains the legacy Mentra Cloud
profile: `realtime-audio,camera,maps,tts`; it does not implicitly add meetings.
A Runtime with a deployment manifest checks its flags against these modules
(below); hosted Mentra Cloud's Runtime serves none, since the Mentra App carries
hosted Mentra's manifest, and lists `meetings` with the others to turn it on.

| Value | Surface/dependencies |
| --- | --- |
| `realtime-audio` | WebSocket, UDP ingest, Redis ownership/workers, transcription. |
| `camera` | Photo and managed-stream routes; currently requires `realtime-audio`. |
| `maps` | Directions, geocoding, and places. |
| `tts` | Speech synthesis. |
| `meetings` | Native meeting credentials and Teams meeting creation/retirement. |

The first call-focused profile is:

```text
RUNTIME_SERVICES=meetings
MEETING_PROVIDERS=acs-teams
```

It always needs secret `ACS_CONNECTION_STRING`. Public `ENTRA_TENANT_ID` and
`ENTRA_CLIENT_ID` are additionally required to exchange a delegated Microsoft
token and join as an employee; without a delegated token the authenticated user
receives a guest credential from the same ACS resource. It does not need Redis,
UDP, Cloudflare, Soniox, ElevenLabs, Mapbox, or object storage. Runtime trusts
only Core-issued tokens:

```text
CLOUD_RUNTIME_AUTH_AUDIENCE=cloud-runtime
CLOUD_RUNTIME_AUTH_ISSUERS=[{"issuer":"https://core.workspace.example","jwksUrl":"https://core.workspace.example/.well-known/jwks.json","userIdClaim":"sub","tenantIdClaim":"tenant_id","algorithms":["EdDSA"]}]
```

The authenticated credential endpoint is `POST /api/meetings/acs/token`. An
empty request issues or reuses an anonymous ACS guest credential. A request with
`{"teamsUserAadToken":"..."}` verifies that delegated token against the
Core-signed federated identity and exchanges it for an employee credential. The
response reports `identityMode` as `guest` or `teams-user`. A supplied invalid
token is rejected and never falls back to guest issuance.
If Microsoft rejects a verified employee specifically with
`UserLicenseNotPresentForbidden`, Runtime issues a guest credential and reports
`guestReason: "teams-license-unavailable"`. Other authorization, consent, network,
and provider errors do not trigger guest issuance.

The Mentra App obtains credentials using its selected Runtime and Core-brokered
Runtime bearer. Its Entra provider supplies the separate Teams subject token when
available. `session.meeting.getConfiguration()` exposes the host's calling policy;
workspace miniapps omit `token` from `session.meeting.join()`. Meeting state and
`onState` report `identityMode` (`guest` or `teams-user`) and, for guests,
`guestReason` (`no-entra-identity` or `teams-license-unavailable`). Neither the Entra
nor ACS credential is returned to miniapp JavaScript.

Workspace Mentra Call supports joining work/school Teams links using direct
local glasses video. It does not contact the public Call backend for startup,
restore, credentials, or meeting creation. Existing consumer token pass-through
and Call backend routes remain supported; consumer joins still require the
miniapp-supplied credential. Older clients need no backend change.
A Mentra App native build containing Teams-user agent support is required for
employee identity. Install the matching managed miniapp ZIP; phones pick it up
when the Mentra App opens. The new Call bundle requires host
meeting-policy discovery even when the host version is otherwise compatible.
Hosts without that API show an update message and cannot enable public-backend
access. Existing installed Call bundles and legacy token joins are unchanged.


Guest identity reuse and abuse throttling are bounded in-process state. The v1
reference therefore runs one Runtime replica. Before scaling the meetings
profile horizontally, provide a shared atomic identity/rate-limit store or an
equivalent ingress control; otherwise separate replicas can issue separate ACS
guest identities for the same authenticated user.

Provider enablement is explicit, never inferred from whether an API key exists.

### Teams meeting creation

`POST /api/meetings/teams/create` accepts `subject` (1–120 characters, default
`Mentra Call`), `durationMinutes` (1–1440, default 30), and an optional host-owned
`teamsUserAadToken`. It uses the same Core authentication and employee binding
as the credential endpoint. The caller cannot supply an organizer ID.

Runtime requires `TEAMS_GRAPH_TENANT_ID`, `TEAMS_GRAPH_CLIENT_ID`, and two secrets:
`TEAMS_GRAPH_CLIENT_CERTIFICATE`, the Graph application's credential (an RSA
private key and its certificate, in PEM, in that order; the application holds
the certificate), with which Runtime signs in as the application
(`private_key_jwt`); and `TEAMS_MEETING_RECEIPT_KEY` (at least 32 characters),
which signs the meeting receipts Runtime gives callers. Renewing the
certificate leaves issued receipts valid; changing the receipt key does not.
Without them, meeting creation answers 503. `TEAMS_GRAPH_ORGANIZER_ID` is the licensed organizer
object ID for callers without an eligible Teams identity. The Graph application
needs admin-consented **application** permission `OnlineMeetings.ReadWrite.All`
and a Teams application access policy for each permitted employee organizer
and the fallback organizer. See [Entra setup](./azure/enterprise-reference/entra-setup.md#meeting-creation).

For a verified Entra caller, Runtime checks eligibility through the existing ACS
Teams-user exchange and creates as that employee. Only Microsoft's explicit
`UserLicenseNotPresentForbidden` result uses the fallback organizer. Callers
without an Entra token also use that organizer. Identity, consent, Graph policy,
and network errors propagate; they do not change the organizer. A Microsoft 365
subscription name alone does not establish Teams eligibility.

`session.meeting.create({provider: "acs-teams", subject, durationMinutes})`
returns `provider`, `joinUrl`, an opaque `meetingRef`, `identityMode`, and a guest
reason when applicable. The host obtains the identity token; credentials stay
out of miniapp JavaScript. `getConfiguration().creationSource === "runtime"`
advertises host support; missing server configuration returns an actionable
error. Older private hosts keep joining available and hide New Call. Consumer
Call keeps its existing backend creation flow. Creating with the fallback
organizer does not grant organizer identity to a guest participant.

`session.meeting.retire(meetingRef)` calls `POST /api/meetings/teams/retire`.
The signed ownership reference permits only the original Core tenant/user to
delete that meeting in the original Graph application. It expires 24 hours
after the scheduled end, and Graph client-secret rotation invalidates existing
references. No Runtime database is required. Retiring a Graph resource does not
hang up active participants; native meeting termination is a separate action.

Creation is limited to 12 attempts per caller per 10 minutes per Runtime
process. Use shared rate limiting before scaling beyond one replica. Creation
POSTs are not automatically retried: a provider timeout can leave a meeting
created without a confirmed response.

## Deployment manifest

Use the [complete manifest reference](./deployment-manifest-reference.md) for
every field, required values and defaults, URL restrictions, working examples,
and the current enrollment and refresh behavior.

Runtime accepts exactly one of `DEPLOYMENT_MANIFEST_JSON` or an absolute
`DEPLOYMENT_MANIFEST_PATH`. Setting both fails startup. Runtime limits the JSON
to 256 KiB, validates feature/module consistency, and serves it with `no-store`:

```text
GET /.well-known/mentra-deployment.json
```

Important schema-v1 fields are:

| Field | Contract |
| --- | --- |
| `deploymentId`, `displayName` | Stable local namespace and workspace name. |
| `services.coreUrl`, `services.runtimeUrl` | Required by the first template. Null never falls back to Mentra services. |
| `auth` | Exact Entra tenant, Mentra App public-client id, `mentra.session` scope, optional Teams scopes. |
| `branding.logoUrls` | Optional light/dark PNGs. |
| `systemMiniapps.approvedPackageNamesOverride` | Allowlist for SYSTEM miniapps embedded in the Mentra App. Listing `com.mentra.miniappdev` allows miniapp development. |
| `miniapps.managed` | Userland bundle package, version, URL, and SHA-256 descriptors. |
| `miniapps.configuration` | Optional non-secret package-scoped string values. |
| `features` | Explicit mobile/Runtime capability policy. |
| `telemetry` | Whether the workspace permits Mentra telemetry. |

Most miniapps ignore `miniapps.configuration`. A miniapp that explicitly
supports a customer backend may read an optional `backendUrl` through
`session.configuration`; if absent it retains its compiled consumer default.

### Miniapp backend authentication

Core mints the same package-scoped miniapp tokens used by Mentra Cloud. A
backend dedicated to one Private Deployment verifies them locally with
`@mentra/auth` and must explicitly trust that deployment's Core:

```ts
const auth = createMentraAuth({
  packageName: "com.example.remoteassist",
  issuer: "https://core.workspace.example",
  jwksUrl: "https://core.workspace.example/.well-known/jwks.json",
})
```

Do not rely on `@mentra/auth`'s Mentra Cloud defaults in a customer backend,
and never accept an issuer or JWKS URL supplied by a client or token. A
backend shared by Mentra Cloud and multiple Private Deployments needs an
explicit issuer-to-JWKS trust list; that multi-Core helper is a later SDK
addition, not a reason to produce customer-specific miniapp bundles.

The verified session also carries the token's `features` claim, which
`session.hasFeature("feature.key")` reads. A backend configured with this
deployment's `jwksUrl` accepts tokens signed by that Core alone, so it honors
only the features this Core minted; a token from a Mentra Cloud Core is refused
before its features are read.

Runtime requires exact feature/module agreement in both directions:
`runtimeRealtimeSession` and `cloudSpeech` equal whether `realtime-audio` is
enabled, `managedStreams` equals `camera`, `nativeMeetings` equals `meetings`,
and `navigation` equals `maps`. `tts` alone does not satisfy `cloudSpeech` in
the current validator. `onDeviceSpeech` needs no Runtime module.

Optional same-origin assets use `DEPLOYMENT_PRIVACY_PATH`,
`DEPLOYMENT_TERMS_PATH`, `DEPLOYMENT_LOGO_LIGHT_PATH`,
`DEPLOYMENT_LOGO_DARK_PATH`, and `DEPLOYMENT_MANAGED_MINIAPP_DIR`.

## Cloud-neutral Compose example

This shows the process boundary. Put secrets in an uncommitted Compose secret
mechanism and terminate TLS in customer ingress. The database is not part of
it: Core connects to the company's MongoDB 8.0 replica set (MongoDB Atlas, or one
the company runs), whose connection string is the secret `secrets/mongo-url`.

```yaml
services:
  core:
    image: ghcr.io/mentra-community/mentra-cloud@sha256:<release-digest>
    entrypoint: ["/bin/sh", "-ec"]
    command:
      - >-
        export MONGO_URL="$$(cat /run/secrets/mongo_url)";
        exec bun packages/core/src/index.ts
    restart: unless-stopped
    environment:
      REFRESH_TOKEN_PEPPER: ${REFRESH_TOKEN_PEPPER:?required}
      MENTRA_JWT_PRIVATE_KEY: ${MENTRA_JWT_PRIVATE_KEY:?required}
      MENTRA_JWT_PUBLIC_KEY: ${MENTRA_JWT_PUBLIC_KEY:?required}
      MENTRA_MINIAPP_JWT_PRIVATE_KEY: ${MENTRA_MINIAPP_JWT_PRIVATE_KEY:?required}
      MENTRA_MINIAPP_JWT_PUBLIC_KEY: ${MENTRA_MINIAPP_JWT_PUBLIC_KEY:?required}
      CLOUD_CORE_ISSUER: https://core.workspace.example
      CLOUD_CORE_OIDC_PROVIDERS: ${CLOUD_CORE_OIDC_PROVIDERS:?required}
      CLOUD_CORE_ADMIN_EMAILS: ${CLOUD_CORE_ADMIN_EMAILS:-}
      CLOUD_CORE_ADMIN_PORTAL_URL: https://core.workspace.example
      CLOUD_CORE_ADMIN_STATIC_DIR: /app/admin-dist
      CLOUD_CORE_OIDC_ISSUER: https://core.workspace.example
      CLOUD_CORE_OIDC_COOKIE_KEYS: ${CLOUD_CORE_OIDC_COOKIE_KEYS:?required}
      CLOUD_CORE_OIDC_CLIENTS: ${CLOUD_CORE_OIDC_CLIENTS:?required}
      CLOUD_CORE_OIDC_ADMIN_PORTAL_CLIENT_SECRET: ${CLOUD_CORE_OIDC_ADMIN_PORTAL_CLIENT_SECRET:?required}
      ENTRA_BROWSER_CLIENT_CERTIFICATE: ${ENTRA_BROWSER_CLIENT_CERTIFICATE:?required}
    secrets: [mongo_url]

  runtime:
    image: ghcr.io/mentra-community/mentra-cloud@sha256:<release-digest>
    command: ["bun", "packages/runtime/src/index.ts"]
    restart: unless-stopped
    environment:
      RUNTIME_SERVICES: meetings
      MEETING_PROVIDERS: acs-teams
      DEPLOYMENT_MANIFEST_PATH: /etc/mentra/mentra-deployment.json
      CLOUD_RUNTIME_AUTH_AUDIENCE: cloud-runtime
      CLOUD_RUNTIME_AUTH_ISSUERS: ${CLOUD_RUNTIME_AUTH_ISSUERS:?required}
      ENTRA_TENANT_ID: ${ENTRA_TENANT_ID:-}
      ENTRA_CLIENT_ID: ${ENTRA_CLIENT_ID:-}
      ACS_CONNECTION_STRING: ${ACS_CONNECTION_STRING:?required}
    volumes:
      - ./config/mentra-deployment.json:/etc/mentra/mentra-deployment.json:ro

secrets:
  mongo_url:
    file: ./secrets/mongo-url
```

## Validation, upgrades, and rollback

```bash
curl --fail https://core.workspace.example/healthz | jq
curl --fail https://core.workspace.example/ready | jq
curl --fail https://core.workspace.example/.well-known/jwks.json | jq
curl --fail https://core.workspace.example/.well-known/openid-configuration | jq .issuer
curl --fail -o /dev/null -w '%{http_code} %{redirect_url}\n' https://core.workspace.example/api/admin/auth/login
curl --fail https://workspace.example/healthz | jq
curl --fail https://workspace.example/ready | jq
curl --fail https://workspace.example/api/client/min-version | jq
curl --fail https://workspace.example/.well-known/mentra-deployment.json | jq
```

Upgrade Core and Runtime to the same new digest while preserving the database, secrets,
and the manifest. Rollback restores both services to the previous digest; it
does not generate new keys or restore an older database snapshot. A release
before certificate credentials signs in to Entra with client secrets
(`ENTRA_BROWSER_CLIENT_SECRET`, `TEAMS_GRAPH_CLIENT_SECRET`): rolling back
across that change needs the provider's `clientSecretEnv` and a client secret
on each app again.

Verify provenance and the SPDX SBOM before mirroring:

```bash
IMAGE=ghcr.io/mentra-community/mentra-cloud@sha256:<release-digest>
docker pull "$IMAGE"
gh attestation verify "oci://$IMAGE" --repo Mentra-Community/MentraOS
gh attestation verify "oci://$IMAGE" \
  --repo Mentra-Community/MentraOS \
  --predicate-type https://spdx.dev/Document/v2.3
```

The SBOM covers the complete image filesystem, not only enabled services. The
coordinated workflow binds SBOM/provenance to the digest. After the first
publication, a Mentra organization owner sets the `mentra-cloud` GHCR package
visibility to public once in GitHub's package settings; subsequent versions
retain that package visibility. Importing the digest into ACR, ECR, or another
OCI registry changes transport, not the approved source.

The repository-level identity integration test exercises the real Core and
Runtime HTTP servers against MongoDB:

```bash
RUN_PRIVATE_DEPLOYMENT_E2E=true \
MONGO_URL=mongodb://127.0.0.1:27017/mentra-private-e2e \
bun test tests/private-deployment-auth.integration.test.ts
```
