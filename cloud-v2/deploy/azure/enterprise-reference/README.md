# Mentra Private Deployment Azure reference

This directory is Mentra's non-production, customer-shaped reference stack. The
cloud-neutral image and configuration contract is in
[private-deployment.md](../../private-deployment.md). The Azure template starts the
same immutable Mentra Cloud image as two Container Apps:

- customer Core, with its data in the company's own MongoDB 8.0 replica set (MongoDB Atlas on Azure is the
  recommended one; see [The database](./customer-setup.md#the-database)) and Azure Files for durable report attachments; and
- meetings-only Runtime with the `acs-teams` provider.

It also creates ACS, a Container Apps environment, per-app identities, managed TLS
for the workspace hostname, and the served deployment manifest. The Runtime
profile does not start Redis, UDP, cloud audio, camera, Cloudflare, speech,
maps, Store, or reporting dependencies.

The Acme demo stacks differ in two ways, for the Enterprise Demo miniapp they
add from [demo-miniapps.json](./demo-miniapps.json). With `onDeviceSpeech` on,
phones download the on-device speech models from GitHub and transcribe on the
phone whenever a miniapp prefers it, as Enterprise Demo does, instead of through
Soniox. With `cloudSpeechAndPhotos`
on, Runtime also runs speech-to-text (Soniox), text-to-speech (ElevenLabs) and
glasses photos, stored on the replica, with a Redis sidecar. Speech and questions
then leave the stack for Soniox, ElevenLabs and the miniapp's hosted backend. The
installer doesn't offer this. Its keys are the `soniox-api-key` and
`elevenlabs-api-key` secrets in the stack's Key Vault, copied from Doppler
`cloud-v2/dev`. As with the Graph app's certificate below, CI can't grant Key Vault
access, so an Owner stores them and runs `access.bicep` once per stack:

```bash
for pair in SONIOX_API_KEY:soniox-api-key ELEVENLABS_API_KEY:elevenlabs-api-key; do
  # --plain ends with a newline that must not reach the key.
  printf %s "$(doppler secrets get "${pair%%:*}" --project cloud-v2 --config dev --plain)" |
    az keyvault secret set --vault-name <key-vault> --name "${pair#*:}" --file /dev/stdin --output none
done
az deployment group create --resource-group <resource-group> \
  --template-file cloud-v2/deploy/azure/enterprise-reference/access.bicep \
  --parameters keyVaultName=<key-vault> coreIdentityName=<core-identity> runtimeIdentityName=<runtime-identity> \
    cloudSpeechAndPhotos=true teamsGraphClientId=<ENTERPRISE_DEMO_TEAMS_GRAPH_CLIENT_ID>
```

Core's report API is available independently of Runtime and consumer telemetry.
See [report setup and retrieval](operations.md#reports-and-durable-attachments)
for existing admin org API-key authorization and the attachment-storage lifecycle.

The Enterprise Demo manifest enables the built-in Give Feedback miniapp alongside
Settings. Reports go to the selected Enterprise Core, including phone logs and
screenshots for bug reports. The confirmation provides a copyable report ID.
The Mentra App picks up manifest changes within 15 minutes, or when it next
opens; Settings → Give
Feedback also opens the same form.

## Reference identities

- Tenant: `2e7662c0-e826-4928-95b2-60bdd48d5d95`
- Mobile public client: `95ad08c2-7837-4ddf-933c-1fce3d6d2799`
- Core API: `20424d9e-4b99-44e8-82c9-0ad06f08a8db`
- Core scope: `api://20424d9e-4b99-44e8-82c9-0ad06f08a8db/mentra.session`

Two Acme demo stacks share this tenant, its Entra apps and the Teams Graph app.
Each has its own resource group, Core, database, Key Vault and Runtime:

| Workspace | Deploys | Resource group | Key Vault | Deployer |
| --- | --- | --- | --- | --- |
| `https://demo.acmeworkspace.com`, **Acme Industries** (the sales demo) | staging releases | `rg-mentra-enterprise-reference` | `kv-mentra-enterprise-ref` | `MentraOS Enterprise Demo GitHub Deploy` |
| `https://demo-dev.acmeworkspace.com`, **Acme Industries (dev)** | dev releases | `rg-mentra-enterprise-demo-dev` | `kv-mentra-ent-demo-dev` | `MentraOS Enterprise Demo Dev GitHub Deploy` |

For the sales demo, the earlier `https://mentra.acmeworkspace.com` and
`https://enterprisedev.mentraglass.com` remain HTTPS aliases for existing
installs. All three addresses serve the same deployment, with discovery URLs
matching the address used to enroll. `acmeworkspace.com` is also verified as an
Entra sign-in domain; demo employee accounts still require their own assignment
and Teams license. An employee can enroll in either workspace.

The Mobile enterprise application is assignment-required. Its public-client
redirects cover iOS, the Mentra-signed Android APK, and Google Play signing.
The current assigned pilot users are managed in Entra, not in Mentra.

Use:

- [deployment-manifest-reference.md](../../deployment-manifest-reference.md) for every manifest field and a complete customer example;
- [entra-setup.md](./entra-setup.md) for identity setup;
- [customer-setup.md](./customer-setup.md) for delivery and qualification; and
- [operations.md](./operations.md) for image import, upgrades, and rollback.

The idempotent Entra helper creates or reconciles the Core API and Mobile app:

```bash
cloud-v2/deploy/azure/enterprise-reference/scripts/configure-entra.sh \
  --core-name "ACME Mentra Core" \
  --mobile-name "ACME Mentra Mobile"
```

Guided setup runs it with `--installer-owner`, naming the apps
`<Company> Mentra Core (<deployment name>)` and `<Company> Mentra Mobile (<deployment name>)`, and only after the
operator confirms the Azure preview. It never adopts a same-named app it did not
create. An operator without Entra rights gets the exact command for an
Application Administrator or Cloud Application Administrator, then records the
resulting IDs with `setup.sh configure-entra --core-client-id ... --mobile-client-id ...`
(see [entra-setup.md](./entra-setup.md#guided-setup)).

## Coordinated demo deployments

Each coordinated release deploys its channel's demo stack
(`.github/workflows/private-deployment.yml`): `dev` releases deploy
demo-dev, and `staging` releases deploy the sales demo. The release:

1. builds `ghcr.io/mentra-community/mentra-cloud` from the exact release commit;
2. signs build provenance and an SPDX SBOM;
3. imports that digest into the stack's ACR;
4. deploys Core and Runtime from the same imported digest, with Fleet:
   Mentra Portal and MFM, imported from the release's private
   `mentra-portal` and `mentra-fleet` images, MFM on its own database;
5. verifies Core health/readiness/JWKS and Runtime health/readiness/version/
   manifest/legal/branding/auth boundaries, that Core reaches MFM's computed
   organization overview, and that Mentra Portal starts sign-in at Core; and
6. records both revisions and the immutable digest in release evidence.

The channel's Private Cloud download (`dev` or `beta`) then moves to that
release. Neither stack has an independent push trigger, so neither can drift
from its branch's coordinated release.

To hold the sales demo on its current release, for example during a week of
sales demos, set the `ENTERPRISE_DEMO_FROZEN` repository variable to `true`
(`gh variable set ENTERPRISE_DEMO_FROZEN --body true`). Staging releases then
skip its deployment, and the `beta` download stays on the last release it
verified. Dev releases still deploy demo-dev. Delete the variable to resume;
the next `staging` push deploys that release.

The `ghcr.io/mentra-community/mentra-cloud` package is public, so customer registries import
releases anonymously; no registry credential is needed.

Signing keys, the refresh pepper, the Graph app's certificate credential and
meeting receipt key and, with admin portal sign-in on, the Core API app's
certificate credential (`entra-core-certificate`) live in
each stack's Key Vault, which `bootstrap.bicep` created once with Owner rights,
together with `access.bicep`'s per-secret grants. Each Container App reads only
its own secrets with its own identity, so the CI deployment passes just the
vault name. Customer deployments get their own vault the same way.

Fleet's were made the same way, once per stack, before its first release with
Fleet: `bootstrap.bicep` with `portalIdentityName`, `fleetIdentityName` and
`fleetArchive=true` (the archive's storage account, its container and MFM's
grant on it),
MFM's own Atlas database user on `private-cloud-demo` (`<stack>-fleet`,
`readWrite` on the database `<stack>-fleet`) stored as `fleet-mongo-url`,
`scripts/ensure-vault-secrets.sh --fleet` for the shared secrets, the Core API
app's certificate credential as `entra-core-certificate` with
`scripts/configure-entra.sh --admin-portal-only` for the stack's Core, then
`access.bicep` with `fleet=true adminPortalSignIn=true`. The operator key is
minted again with `installer/admin-key.ts` once the stack's Core runs a release
with Fleet, so it holds Fleet's `organization.fleet.administer`; until then the
release warns that it could not check Fleet's overview. Alice (`alice@acmeworkspace.com`) is the demo's
Organization Admin.

Each stack's deployer is federated to its branch only, and is Contributor on
its resource group plus **Key Vault Secrets User** on that vault's
`mentra-admin-key`, the operator key CI uses to check Core's admin report
route. The workflow reads no repository secrets. Azure login uses the
`ENTERPRISE_DEMO_AZURE_CLIENT_ID` (sales demo) or
`ENTERPRISE_DEMO_DEV_AZURE_CLIENT_ID` (demo-dev) and
`ENTERPRISE_DEMO_AZURE_SUBSCRIPTION_ID` repository variables.

Core also serves the admin portal on its own host. With `adminPortalSignIn` on,
Organization Admins sign in there with their Entra account; guided setup turns
it on. See [admin portal sign-in](./entra-setup.md#admin-portal-sign-in).

## Customer-shaped deployment

Customers use the packaged guided installer (`setup.sh` with no command; see
`customer-setup.md`). The underlying helper takes one public configuration file
and no secrets:

```bash
cp cloud-v2/deploy/azure/enterprise-reference/deployment.config.example.json \
  /secure/path/mentra-private.config.json
az group create --name rg-acme-mentra --location westus2   # what-if needs the group
cloud-v2/deploy/azure/enterprise-reference/scripts/deploy.sh --what-if /secure/path/mentra-private.config.json
cloud-v2/deploy/azure/enterprise-reference/scripts/deploy.sh /secure/path/mentra-private.config.json
```

It creates the resource group, runs `bootstrap.bicep` (registry, identities, Key
Vault, role assignments), creates the signing keys in Key Vault once, checks
that Key Vault holds the admin portal certificate when `adminPortalSignIn` is
on ([entra-setup.md](./entra-setup.md#admin-portal-sign-in)), applies
`access.bicep`'s per-secret grants, imports and verifies the digest, deploys
Core and Runtime, runs the smoke test, and prints the deployment outputs. A
rerun waits for a still-running deployment of the same name and recovers a Key
Vault deleted together with the resource group. Replacing signing keys or the
refresh pepper is a deliberate session/key rotation, not an ordinary redeploy;
the administrator key is rotated with Mentra support.

### Teams meeting creation

Guided setup offers this after installation, and `setup.sh configure-teams` adds
it later. It can create the Graph application `<Company> Mentra Meetings (<deployment name>)`
itself, granting `OnlineMeetings.ReadWrite.All` when the operator is a Global
Administrator or Privileged Role Administrator (otherwise it prints the app's
API permissions page). It uploads a new certificate to the app and writes the
certificate with its private key straight to Key Vault as
`teams-graph-certificate-<client ID>` (one per app, so a new app's ID and
certificate take effect together), records `teamsGraphClientId` and `teamsGraphOrganizerId`, rolls the change out,
and applies the Teams application access policy itself when the operator is a
Teams administrator, saving the script to `mentra-state/teams-policy.ps1` for a
Teams administrator to run when it can't. The certificate it creates
expires after 2 years; renew it with `setup.sh renew-certificates`. Runtime
signs meeting receipts with its own `teams-meeting-receipt-key`, which
`ensure-vault-secrets.sh` creates once, so a renewed certificate leaves issued
receipts valid.
See [Graph consent and Teams access policy](./entra-setup.md#meeting-creation).
Leaving these inputs empty preserves join-only server behavior; creation returns
a configuration error.

Both demo stacks' CI deployments read GitHub variables
`ENTERPRISE_DEMO_TEAMS_GRAPH_CLIENT_ID` and `ENTERPRISE_DEMO_TEAMS_GRAPH_ORGANIZER_ID`;
the app's certificate credential is `teams-graph-certificate-<client ID>` in
each stack's Key Vault, next to `teams-meeting-receipt-key`. Only Runtime
references them; neither Core nor the deployment manifest receives them. Each
stack uploads its own certificate, named `Mentra Private Cloud (<deployment
ID>) <thumbprint>`, so renewing one stack's never retires the other's.
CI cannot grant or revoke Key Vault access. To switch the demos to another Graph
app, an Owner stores a certificate of the new app in both vaults, runs
`scripts/deploy.sh` once per stack with the new client ID (it grants Runtime the
new certificate and, once the switch is live, revokes the old one), and then updates
`ENTERPRISE_DEMO_TEAMS_GRAPH_CLIENT_ID`. Until then a stack's CI deployment fails
because its Runtime cannot read the new app's certificate.

### Custom hostname

For a custom hostname, first deploy without `workspaceHostname`, create a
DNS-only CNAME to the printed `generatedRuntimeHostname`, and create
`asuid.<workspace-hostname>` as a TXT record whose value is the printed
`customDomainVerificationId`. Then set `workspaceHostname` and rerun the same
helper. The Core reference uses its Azure-generated TLS hostname and is declared
separately in `services.coreUrl`.

Mentra Portal takes a custom hostname the same way, on its own app: with Fleet
on, `portalHostname` (for example `portal.example.com`, never the workspace's)
needs a DNS-only CNAME to the portal app's Azure address and an
`asuid.<portal-hostname>` TXT with the same `customDomainVerificationId`. The
helper deploys without it first when the portal app does not exist yet, then
adds the hostname to the portal app and binds its managed certificate
(`portalCertificateName`, default `<portalName>-hostname`). Core's portal URL and
the portal's sign-in callback follow it. demo-dev's is
`portal-dev.acmeworkspace.com`; the sales demo's portal stays on its Azure
address.

When migrating an existing hostname, set `workspaceCertificateName` to a new
managed-certificate resource name; Azure certificates cannot change their subject
in place. Azure issues it only for a hostname already on an app in the
environment, so add the new hostname to Runtime first (`az containerapp hostname
add`; the reference CI deployment does this itself). To keep existing clients
working, include the old binding in `additionalWorkspaceDomains`, for example:

```json
{
  "workspaceHostname": "demo.acmeworkspace.com",
  "workspaceCertificateName": "ca-mentra-enterprise-reference-acme-demo",
  "additionalWorkspaceDomains": [
    {
      "hostname": "mentra.acmeworkspace.com",
      "certificateName": "ca-mentra-enterprise-reference-acme-workspace"
    },
    {
      "hostname": "enterprisedev.mentraglass.com",
      "certificateName": "ca-mentra-enterprise-reference-workspace"
    }
  ]
}
```

Additional certificates must already exist in the same Container Apps
environment. Preserve their DNS records, and serve the old hostname directly
rather than redirecting API requests. Bicep also configures Runtime's
`DEPLOYMENT_WORKSPACE_ALIASES` as a JSON array of the retained HTTPS origins.
For those explicit hosts, Runtime serves a discovery manifest with Runtime,
branding, and managed-bundle URLs on the requesting origin. Core, Entra identity,
miniapp configuration, bundle versions and hashes remain unchanged. Arbitrary
hosts and forwarded-host headers cannot introduce another manifest origin.
These settings are also accepted by `scripts/deploy.sh`. Upgrade Runtime to a
version supporting the alias setting before changing the canonical manifest.

This procedure supports subdomains only (for example `mentra.acme.example`).
An apex domain cannot carry a CNAME; Azure requires an A record to the
environment's static inbound IP plus TXT or HTTP domain-control validation,
which `main.bicep` (hard-wired to CNAME validation) does not configure. Use a
subdomain, or extend the template before qualifying an apex hostname.

The templates create no database. Core reads its MongoDB connection string from
the Key Vault secret `mongo-url`, which setup asks for and stores (see
[The database](./customer-setup.md#the-database)); Azure Cosmos DB and Azure
DocumentDB are not supported. The Container Apps environment is created in the
deployment's virtual network (`network.bicep`), and Core reaches Atlas through a
private endpoint there, so the database is never reachable from the internet
(see [Connecting Atlas privately](./customer-setup.md#connecting-atlas-privately)).

## Smoke test

```bash
export MENTRA_WORKSPACE=https://demo-dev.acmeworkspace.com
cloud-v2/deploy/azure/enterprise-reference/scripts/smoke-test.sh "$MENTRA_WORKSPACE"
```

Then enroll the official Mentra App through **Connect to organization**, sign in
as an assigned employee, verify relaunch/refresh/logout/workspace switching, and
check that no Mentra consumer telemetry or services are contacted. Microsoft,
ACS, the customer workspace, and customer Core remain expected egress.

This qualifies private infrastructure and restricted networking; it is not a
literal zero-internet air-gapped profile.

## Mentra Call

The reference manifest (`mentra-deployment.json`) pins its own Mentra Call build,
independent of the Call that the Mentra App bundles, so its private-workspace
behavior changes only when the pin does. The pinned ZIP is included in the Runtime
image under `miniapps/`, and the manifest's `version`, `bundleUrl`, and SHA-256 must
match that ZIP. The Runtime test checks the SHA-256, the file name, and the package
and version in the ZIP's `miniapp.json`. The coordinated deployment passes the
managed list to Bicep and verifies the served bundle's SHA-256. The reference adopts
a newer Call deliberately: put the new ZIP in
`cloud-v2/deploy/azure/enterprise-reference/miniapps/` and update the version,
`bundleUrl`, and SHA-256 together. Publishing Call to Mentra's miniapp hosts
never changes the reference.

Use the matching Mentra App native build from this change, then re-select the
workspace to refresh an already cached deployment manifest. Call uses the selected
Runtime for credentials and a direct glasses link for media. It prefers the Entra
Teams identity and automatically uses guest mode for an absent identity or a
confirmed missing Teams license; the call screen reports the selected mode.
Existing installed consumer clients continue using the existing Call backend routes.
The new Call bundle requires host meeting-policy discovery; hosts lacking that API
show an update message and cannot send requests to a public Call backend.

### Your own variant of Mentra Call

A customer runs Call under its own package name and backend with one setting,
`miniappVariants` in `deployment.config.json`, keyed by Mentra's package name:

```json
"miniappVariants": {
  "com.mentra.call": {"packageName": "com.acme.call", "backendUrl": "https://call.acme.example"}
}
```

`deploy.sh` passes it to `main.bicep`, which gives it to Runtime as
`DEPLOYMENT_MINIAPP_VARIANTS`. Runtime stamps the pinned Call ZIP from the image
and serves it, with its manifest entry, under the customer's package name, so the
image stays Mentra's. Setup prints the `PACKAGE_NAME` and `PUBLIC_BASE_URL` the
customer's Call backend needs from the same pair, and the `MENTRA_CORE_URL` (this
deployment's Core) it trusts tokens from, and its smoke test expects Call
under the variant's name. This reference deploys no miniapp backend, so the
customer runs Mentra's Call backend image themselves. Leaving `miniappVariants`
empty, as Mentra's own deployments do, serves Mentra's Call unchanged. Only a Call
build that declares `"acceptsVariant": true` can be stamped: the pinned 2.1.62
predates it, so Runtime refuses to start with a Call variant until the reference
pins a newer Call. See
[Your own variant of a Mentra miniapp](../../deployment-manifest-reference.md#your-own-variant-of-a-mentra-miniapp).

Under a private workspace's meeting policy Call still sends only Zoom and Google
Meet requests to its backend; with a variant those reach the customer's backend
instead of Mentra's.

Before releasing, qualify licensed and unlicensed joins on both Android and iOS,
including lobby admission, remote identity, two-way audio/video and cancellation.
