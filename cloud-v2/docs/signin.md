# Mentra sign-in: Core's sign-in server

Each Core runs its own sign-in server, an OpenID Connect provider built on
panva's [`oidc-provider`](https://github.com/panva/node-oidc-provider). It is the
one place Mentra's websites and the `mentra` CLI sign in: the admin portal, the
workspace portal, Mentra Console and the CLI. Every token a website or the
CLI holds is issued by Core.

Behind the sign-in server, one identity provider checks who the person is:

- **Hosted Core** uses Supabase Auth, the Mentra account. Mentra's sign-in page
  signs the person in to Supabase and hands the access token to Core, which
  verifies it and ends that Supabase session.
- **A Mentra Private Cloud** uses the customer's identity provider (Microsoft
  Entra in the Azure reference), configured in `CLOUD_CORE_OIDC_PROVIDERS`. The
  sign-in server is a confidential client of it.

Either way, a person is the same Core user on the phone and on every website:
`("mentra", Supabase user ID)` on hosted Core, `(provider tenantId, subject
claim)` on a Private Cloud. The sign-in server's `sub` is that Core user's
`mentraUserId`.

The Supabase project's setup is in the [Mentra account runbook](runbooks/mentra-account.md).

## The issuer and the sign-in sites

| Core | Issuer, `CLOUD_CORE_OIDC_ISSUER` |
| --- | --- |
| Hosted prod | `https://account.mentraglass.com` |
| Hosted staging | `https://account.staging.mentraglass.com` |
| Hosted dev | `https://account.dev.mentraglass.com` |
| A Mentra Private Cloud | Core's own host |

Each environment is its own issuer, so a token from one environment's Core is
refused by every other.

On hosted Core, each sign-in site is a Cloudflare Pages project serving Mentra's
sign-in page (`cloud-v2/websites/account`), with a Pages Function that relays the
sign-in server's routes to that environment's Core, exactly as the portal sites
relay `/api/*`:

| Path on the sign-in site | Served by |
| --- | --- |
| `/.well-known/openid-configuration`, `/.well-known/oauth-authorization-server`, `/.well-known/jwks.json` | Core: discovery (under both names), and Core's key set |
| `/oidc/*` | Core: authorization, token, userinfo, revocation, end-session, and AI clients' registration |
| `/interaction/*` | Core: the sign-in steps |
| `/api/account/password/forgot`, `/api/account/password/reset` | Core's account API, for password reset |
| Everything else | The static sign-in page |

Core's responses, every `Set-Cookie` and redirect included, pass through the
relay unchanged, so the sign-in server's cookies are first-party on the sign-in
site. Core builds every URL from `CLOUD_CORE_OIDC_ISSUER`, never from `Host` or
forwarding headers.

On a Private Cloud, Core serves the sign-in server and the admin portal on its
own host, and there is no sign-in page: the sign-in step goes to the customer's
identity provider.

## The sign-in server

- **Flows.** The authorization code flow with S256 PKCE, required for every
  client, and exact redirect URIs. Refresh tokens for the clients registered for
  them; they rotate, and reusing a spent one fails and ends its grant. No
  implicit or hybrid flow, no device or client-credentials grant, no dynamic
  client registration.
- **Tokens.** Signed with Core's own key under key ID `mentra-oidc-1`, published
  in Core's key set (`/.well-known/jwks.json`), which discovery names as
  `jwks_uri`.
  - Access tokens are JWTs for Core's API: `typ` `at+jwt`, `aud`
    `urn:mentra:core`, with `client_id`. They live an hour.
  - ID tokens carry the client in `aud`, and the person's `email` and
    `email_verified` as their latest sign-in recorded them, and the last `name`
    a sign-in carried.
  - Every verifier of Core's tokens pins the key ID and type as well as the
    issuer and audience, so a sign-in server token never passes for a phone,
    runtime or miniapp token, or the other way round.
- **Endpoints.** Discovery, authorization (`/oidc/auth`), token
  (`/oidc/token`), userinfo (`/oidc/me`, answered by Core for its access
  tokens), revocation (`/oidc/token/revocation`) and end-session
  (`/oidc/session/end`). Every response is `no-store`. The token and revocation
  endpoints answer 429 past 120 requests a minute per client and IP.
- **Sessions.** The sign-in server's own session is single sign-on across one
  environment's Mentra sites: a second site signs in without credentials.
  Signing out at the end-session endpoint ends it; each site's and the CLI's own
  session continues until it signs out. Its cookies (`__Host-mentra_oidc_session`
  and the `__Secure-` interaction cookies) are signed with
  `CLOUD_CORE_OIDC_COOKIE_KEYS` and authenticate nothing outside the sign-in
  server.
- **Sign-out.** End-session that names a registered client (`client_id`) and
  one of that client's post-logout redirect URIs (`post_logout_redirect_uri`)
  signs the person out of the sign-in server without asking: its page submits
  itself (one script, allowed by its hash; a **Sign out** button stays as the
  fallback) and the browser lands on that URI. This is how the portals sign out
  (below). A request that names no client or no return address, such as a bare
  link to `/oidc/session/end` or the sign-in site's `/signout`, asks the person
  to confirm and ends on a signed-out page. A return address the client did not
  register is refused. The sign-in server's pages are light only.
- **Storage.** Mongo collections `oidc_session`, `oidc_interaction`,
  `oidc_grant`, `oidc_authorization_code`, `oidc_refresh_token`,
  `oidc_access_token` and `oidc_replay_detection`, with TTL indexes; codes and
  tokens are stored only as their SHA-256, and a code or refresh token is
  consumed atomically, so two concurrent redemptions end its grant. How each
  person last signed in (source, subject, email and its verification) is in
  `signin_identities`.

### The sign-in steps

| Route | What it does |
| --- | --- |
| `GET /interaction/:uid` | Hosted: sends the person to the sign-in page's `/login?interaction=<uid>`. Private Cloud: starts the code flow at the customer's identity provider (S256 PKCE, `state`, `nonce`; 20 per minute per IP). A first-party client's consent step completes without a screen; any other client goes to the page's `/consent`. |
| `GET /interaction/:uid/details` | The client's name and the requested scopes, for the page. |
| `POST /interaction/:uid/supabase` | Hosted: the sign-in page's hand-off, `{access_token}` of the person's Supabase session. Answers `{redirectTo}`, the sign-in server's own continuation. Same-origin only, 30 per minute per IP. |
| `POST /interaction/:uid/consent` | `{decision: "allow" | "deny"}` from the consent screen. |
| `GET /interaction/callback/<provider id>` | Private Cloud: the customer's identity provider returns here; register it as the provider app's web redirect URI. |

At the hand-off, Core verifies the Supabase access token as the phone token
exchange does: HS256 with `SUPABASE_JWT_SECRET`, or RS256 / ES256 against the
project's key set; `iss` equal to `CLOUD_CORE_SUPABASE_ISSUER`; `aud`
`authenticated`; 30 seconds of tolerance. It refuses a token Supabase's OAuth
server issued to a client, and a session that started (its earliest `amr`
timestamp) before the person's `webSignInsRevokedAt`, however often it was
refreshed. It reads the account's `email_confirmed_at` for email verification,
records the sign-in, and ends that Supabase session
(`POST /auth/v1/logout?scope=local`); a failure there is logged and never
blocks the sign-in.

At a Private Cloud's callback, Core verifies the provider's ID token against its
configured key set: issuer, audience (the browser client ID), `azp` when there
are several audiences, algorithm, `nonce`, expiry, the directory tenant and the
subject claim.

After every sign-in, the hooks registered with `registerAfterSignInHook` run.

## Clients

Mentra's own clients are registered in each Core's `CLOUD_CORE_OIDC_CLIENTS`.
Every configured client is first-party: it never sees a consent screen. Miniapp
websites are registered separately ([Miniapp websites](#miniapp-websites)), and
AI clients register themselves for the Mentra MCP alone
([AI clients](#ai-clients-of-the-mentra-mcp)); there is no other dynamic
registration.

```json
[
  {"clientId": "mentra-admin-prod", "kind": "admin_portal",
   "secretEnv": "CLOUD_CORE_OIDC_ADMIN_PORTAL_CLIENT_SECRET",
   "redirectUris": ["https://admin.mentraglass.com/api/admin/auth/callback"]},
  {"clientId": "mentra-portal-prod", "kind": "workspace_portal",
   "secretEnv": "CLOUD_CORE_OIDC_WORKSPACE_PORTAL_CLIENT_SECRET",
   "redirectUris": ["https://portal.mentraglass.com/api/portal/auth/callback"]}
]
```

| Kind | Client | Authentication | Refresh tokens |
| --- | --- | --- | --- |
| `admin_portal` | The admin portal | `client_secret_post` | No |
| `workspace_portal` | The workspace portal | `client_secret_post` | No |
| `console` | Mentra Console | `client_secret_post` | Yes |
| `cli` | The `mentra` CLI | Public (`none`), loopback redirects on `127.0.0.1` | Yes |

- At most one client of each kind. Client IDs are 1–64 letters, digits, `_` or
  `-`.
- A confidential client's secret is in the variable `secretEnv` names, which
  must be `CLOUD_CORE_OIDC_<CLIENT>_CLIENT_SECRET` and hold at least 32
  characters. A client whose secret is unset is unknown.
- Redirect URIs match exactly and are HTTPS, except the CLI's loopback URIs (and
  loopback HTTP on an undeployed Core).
- `postLogoutRedirectUris` lists where the client may send people back after
  signing them out, matched exactly. It is optional: a confidential client
  without it registers the root of each of its redirect URIs' origins
  (`https://portal.mentraglass.com/` for the callback above), which is where a
  portal returns after sign-out, so no environment needs to set it. A
  configured list, empty included, is used as it is. The CLI registers none.

### Miniapp websites

A miniapp's website can offer Sign in with Mentra. It is registered in Core as a
client of its own, bound to one package, and is never first-party: the person is
asked to allow it. Websites are stored in Core's database (`website_clients`),
not in `CLOUD_CORE_OIDC_CLIENTS`, and take effect at once.

| Type | Authentication | For |
| --- | --- | --- |
| `server` | `client_secret_post` | A site whose server runs the code flow and keeps the tokens |
| `browser` | Public (`none`) | A single-page site with no server session |

- **Who registers one.**
  - *A developer, for their own miniapp*, on Mentra Console's
    **Sign in with Mentra** page (through Core's service API; see
    [Store integration](store-integration.md#miniapp-websites)). A package name
    belongs to the domain it is served from ([the registry's domain rule](registry.md)),
    and a website's redirect URIs say where a sign-in is delivered, so a
    developer's website must redirect to the package's own domain:
    `com.example.notes` signs people in only at `*.example.com`, and
    `com.mentra.*` only at `*.mentraglass.com`. Whoever controls that domain
    already serves the miniapp and receives the same tokens on the phone. The
    package must be in the registry and not archived, and the name on the
    consent screen is the one Core read from its `miniapp.json`, never one the
    developer typed. A development client redirects to the developer's own
    computer and signs in only them. One account holds at most 20.
  - *An Organization Admin*, on the admin portal's **Miniapp websites** page
    (`/api/admin/website-clients`): any package, any HTTPS address, the name
    they give, and optionally only for members of listed workspaces. Admins
    also see and can switch off every developer's website.
- **Client and secret.** Core allocates the client ID (`mwc_…`) and, for a
  `server` site, its secret (`mws_…`), which is shown once; Core stores only
  its SHA-256.
- **Redirect URIs** match exactly, port included. A `production` client takes
  HTTPS only; a `development` client takes loopback HTTP with a fixed port.
- **Archiving a miniapp stops its websites.** A package the registry has
  archived gets no token, at the code exchange or at refresh.
- **Consent.** The sign-in page's `/consent` shows the site's name, the address
  it sends the person back to, what it will see, and that it reaches their data
  in that miniapp. Deny returns `access_denied` and issues no code. Once
  allowed, later sign-ins to that site show no screen, in any browser, until
  the person revokes it.
- **Tokens.** The site runs the usual code flow with S256 PKCE, `state` and
  `nonce`, scopes `openid email profile`. The token endpoint answers an ID
  token for the client, a rotating refresh token, and an access token that is
  the person's **miniapp token** for the bound package: the same token the
  Mentra App gives the miniapp on the phone, with `client_id` set to the
  website, living 5 minutes. `@mentra/auth` verifies it with the phone's
  configuration and returns `clientId`. It names the person's workspace and
  role when their workspace assigned the package, as the phone's does.
- **Access.** A `private` website admits only active members, with
  `miniapps.access`, of the workspaces on its list. Core checks at every code
  exchange and refresh, and answers `400 access_denied` with no tokens.
- **Isolation.** Nothing a website receives opens Core: its access token is not
  a Core access token, and Core's principal, account and phone routes refuse
  it. A website never sees a Supabase token.
- **Disabling or removing** a website stops new sign-ins and refreshes at once;
  miniapp tokens already issued expire within 5 minutes.

A site signs the person out of itself and revokes its refresh token at
`/oidc/token/revocation`. That ends the sign-in, not the consent: every token
issued under the grant ends, and the grant itself is kept as the record of what
they allowed, so signing in again shows no consent screen. It goes when they
revoke the site under Connected apps, or expires.

### AI clients of the Mentra MCP

A person adds the Mentra MCP (design in
`design_docs/platform/mentra-mcp/spec.md`) to an AI client such as Claude or
ChatGPT. Its URL is `CLOUD_CORE_MCP_URL` itself, the bare origin, where the MCP
answers at `/`; without one it is `<issuer>/mcp`, since the issuer's `/` isn't
free:

| Core | `CLOUD_CORE_MCP_URL` |
| --- | --- |
| Hosted prod | `https://mcp.mentraglass.com` |
| Hosted staging | `https://mcp.staging.mentraglass.com` |
| Hosted dev | `https://mcp.dev.mentraglass.com` |
| A Mentra Private Cloud | Unset: `/mcp` on the issuer's origin, Core's own host |

Each `mcp.*` host is a domain of that environment's Core app, behind the same
ingress as Core. Sign-in stays on the issuer. The client finds everything from
the MCP's URL, as the MCP authorization flow describes:

- The MCP's URL answers 401 with `WWW-Authenticate` naming its protected
  resource metadata (RFC 9728: `/.well-known/oauth-protected-resource` on its
  own origin, `/.well-known/oauth-protected-resource/mcp` on the issuer's), which names this sign-in server. A client that looks for
  `/.well-known/oauth-authorization-server` on the MCP's own origin finds the
  sign-in server's metadata there too.
- Discovery, also served as `/.well-known/oauth-authorization-server`, names the
  registration endpoint, `POST /oidc/register` (RFC 7591). Any client may
  register, 20 an hour per IP: it gets an `mcp_…` client ID, public
  (`token_endpoint_auth_method: none`), with the code flow, S256 PKCE and
  refresh tokens. Redirect URIs are HTTPS, or loopback HTTP for an agent on the
  person's computer, matched exactly. A client nobody consents to expires after
  a day; each consent keeps it 60 days more (`mcp_clients`).
- Its consent screen runs at every authorization. It shows the client's own
  name beside the host it sends the person back to, and asks to use the
  person's miniapps: Read, always, and Write if they tick it. The grant holds
  `mcp read` or `mcp read write` as scopes of the Mentra MCP resource, over
  every miniapp the MCP lists the person, now and later
  (`services/mcp/grants.ts`).
- Its access tokens are for the Mentra MCP alone (`aud` the MCP's URL, `https://mcp.mentraglass.com/` as URLs are
  normalized, with the
  grant as `mentra_grant`); no token of any other client is accepted there, and
  an AI client's token opens nothing else in Core. The MCP reads the grant at
  every call, so revoking it under Connected apps stops the next call.

### Connected apps

The sign-in site's `/connections` page lists the miniapp websites and AI clients
the person has allowed, with what each can see (for an AI client, Read or
Read/Write) and when it was allowed, and a **Revoke** button. Revoking ends every
grant the person gave that website or AI client with its refresh tokens: a
website's next refresh fails, an AI client's next call fails, and the next
sign-in asks again. First-party clients are not listed.

The page knows the person by the sign-in server's session cookie and holds no
token. Its calls run in Core: `GET /oidc/connections`,
`POST /oidc/connections/revoke` (same-origin only) and
`GET /oidc/connections/sign-in`, which sends a browser with no session through
sign-in and back as the sign-in site's own client, `mentra-account`. That
client needs no configuration, redirects only to `/connections`, and no token
issued to it is accepted anywhere.

### The CLI

The `mentra` CLI signs in on a loopback port, the first free one of 53682, 53683
and 53684, so its client registers all three:

```json
{"clientId": "mentra-cli", "kind": "cli",
 "redirectUris": ["http://127.0.0.1:53682/callback", "http://127.0.0.1:53683/callback",
                  "http://127.0.0.1:53684/callback"]}
```

The CLI is a native client, and the sign-in server follows RFC 8252 for its
loopback redirects: a redirect to a registered loopback URI on another port is
accepted.

The CLI takes its issuer and client ID from `MENTRA_CLI_OIDC_ISSUER` and
`MENTRA_CLI_CLIENT_ID` on the developer's machine when both are set. Otherwise
it asks the Core it signs in to (the one `--env` or `--core-url` names), at
`GET /api/cli/config`. It talks to that Core only, never to a Mentra Miniapp
Store.

`GET /api/cli/config` is unauthenticated and answers `{issuer, clientId}`: the
issuer, and the `cli` client's ID. It answers 404
`{error: "not_configured"}` when the sign-in server is off or no `cli` client is
registered. Both answers are `no-store`.

### Mentra Console

Mentra Console is a confidential client of the Core whose Store runs it;
the Store backend is its server side. Register it with the Console's callback:

```json
{"clientId": "mentra-console", "kind": "console",
 "secretEnv": "CLOUD_CORE_OIDC_CONSOLE_CLIENT_SECRET",
 "redirectUris": ["https://console.mentraglass.com/api/console/auth/callback"]}
```

The Store holds the same client ID and secret, the issuer and the Console's
origin. It runs the code flow with S256 PKCE, `state` and `nonce`, redeems the
code with `client_secret_post`, and keeps the person's access and refresh tokens
encrypted on its side, behind the Console's own `__Host-` session cookie. On
every Console request the Store hands the access token to Core's service API
(`POST /api/internal/workspaces/principal`), so a revocation here ends the
Console session on its next request. The Store refreshes the token before it
expires, one refresh at a time per session, since a reused refresh token ends
the grant. Signing out of the Console revokes its refresh token at
`/oidc/token/revocation`; the end-session endpoint is offered for the sign-in
site itself. See [Store integration](store-integration.md).

### Company sessions

A company person's session lasts an hour. The next site they open then goes back
to Microsoft for them, usually without a prompt. They get the sign-in page
instead when that wouldn't sign them in: their company's directory isn't
connected any more, or their last trip to Microsoft never came back, as when
their company disabled their account. A Mentra account that signs in there
replaces the old session. For a company that isn't connected, **Sign in to your
organization** there, with a work email, offers the link to send to its IT team
and, for the admin, Microsoft's sign-in to connect it.

## The portals

The admin portal and the workspace portal are confidential clients of their
Core's sign-in server; Core runs their server side.

| Route (on the portal's origin) | What it does |
| --- | --- |
| `GET /api/admin/auth/login?return_to=…`, `GET /api/portal/auth/login?return_to=…` | Starts the code flow: scope `openid email profile`, S256 PKCE, `state` and `nonce`. `return_to` must be a relative path; anything else becomes `/`. `prompt=select_account` (the portal's **Use another account**) asks the sign-in server for `prompt=login`. `login_hint=<work email>` does too, and for a connected company goes straight to its Microsoft sign-in. 20 per minute per IP. |
| `GET /api/admin/auth/callback`, `GET /api/portal/auth/callback` | Redeems the code with `client_secret_post` and verifies the ID token with Core's own key: `kid`, `iss`, `aud` (and `azp`), `nonce`, expiry. Starts a portal session for `sub` and redirects to `return_to`. Any failure shows a fixed page with **Try again** and sets no session cookie. 30 per minute per IP. |
| `POST /api/admin/auth/logout`, `POST /api/portal/auth/logout` | Same-origin only. Ends the portal session and answers `{signOutUrl}`: the sign-in server's end-session endpoint with the portal's `client_id` and `post_logout_redirect_uri` `<portal origin>/`, from configuration. Null when the portal's sign-in is not configured. |

All three answer `Cache-Control: no-store`. The portal's callback,
`<portal origin>/api/<admin|portal>/auth/callback`, must be registered for its
client; with the sign-in server on, Core refuses to start otherwise.

**Sign out** in a portal is one step. The portal calls its logout route and
sends the tab to `signOutUrl` (replacing the page, so Back does not return to
a signed-in page). The sign-in server signs the person out of their Mentra
account without asking and returns them to `<portal origin>/`, the portal's
sign-in page, which waits for a click: it never sends the person straight back
to sign in after a sign-out. In the workspace portal, an invitation waiting in
the tab is where signing in again returns.

**Switching accounts.** The identity provider behind the sign-in server keeps
its own session: Google's on hosted Core, Microsoft Entra's on a Private Cloud.
**Sign in** reuses it, which is single sign-on. **Use another account**, under
it on each portal's sign-in page, asks the sign-in server for `prompt=login`;
the sign-in server then asks the provider to let the person choose: on hosted
Core its sign-in page offers each way in again (Google with its account
chooser), and on a Private Cloud Entra gets `prompt=select_account`, any other
provider `prompt=login`. A page where the sign-in server ends a sign-in (refused,
unavailable, a company that isn't connected) has the same button, which goes on
with that sign-in, for the site the person came from. Without a `signOutUrl` (or when the call
fails) the portal shows its own signed-out page with **Sign in again**. When the
client registers other post-logout URIs but not `<portal origin>/`, the URL
names the client alone and the sign-in server asks to confirm. Other sites the
person is signed in to (the other portal, Mentra Console) stay signed in
until they sign out there.

### Sessions and cookies

| Cookie | Portal |
| --- | --- |
| `__Host-mentra_admin_session` | Admin portal |
| `__Host-mentra_portal_session` | Workspace portal |
| `__Host-mentra_client_tx` | Either portal, during sign-in (10 minutes) |

Cookies are opaque 256-bit values, `HttpOnly`, `Secure`, `SameSite=Lax`,
`Path=/` and host-only; Core stores only their SHA-256 (`browser_sessions`,
`login_transactions`). A portal on plain HTTP (local development) drops the
`__Host-` prefix and `Secure`. A portal session keeps no tokens.

A session ends after 7 days without use and 30 days after sign-in. Its value
rotates after 24 hours; the previous value stays valid for 60 seconds. A session
belongs to one portal: the admin portal's cookie authenticates nothing under
`/api/portal`, the workspace portal's nothing under `/api/admin`, and neither
anything under `/api/workspaces` or `/api/organization`. Unsafe requests
authenticated by a portal cookie must be same-origin (`Origin`, or
`Sec-Fetch-Site: same-origin`).

## Who may use Core's APIs

Every portal and workspace API resolves its caller, in order, to:

1. a Core key in the bearer (`msk_…` or `mak_…`, see [Workspaces and keys](workspaces.md));
2. a Core access token from this Core's sign-in server: its issuer, Core's API
   audience, an active first-party client, and not from before the person's
   revocation;
3. the route group's portal session: the admin portal's under `/api/admin`, the
   workspace portal's under `/api/portal`.

The Store's service API (`/api/internal/workspaces`) accepts the same bearers.
Phone tokens, ID tokens, miniapp tokens, Supabase tokens and another
environment's tokens are refused. `/api/workspaces` and `/api/organization` take
bearers only. Signing in grants no organization capability by itself.

A person is an Organization Admin when their **verified** email is on
`CLOUD_CORE_ADMIN_EMAILS` (exact address or plus-tagged alias) or in a domain on
`CLOUD_CORE_ADMIN_EMAIL_DOMAINS`. Core checks this on every request, so an
allowlist change applies on the next one. The email and its verification are
what Core recorded at the person's last sign-in; a changed email takes effect at
the next one.

- A Mentra account's email is verified when Supabase confirmed it
  (`email_confirmed_at`). The token's `user_metadata.email_verified` is user
  editable and never read.
- A Private Cloud provider vouches only for emails in its `verifiedEmailDomains`
  (exact match; list each subdomain), and never when the token says
  `email_verified: false`. Any other email it asserts is display data.

## Revocation

Logging out everywhere, changing or resetting the password, and deleting the
account (`revokeAllSessionsForUser`):

- set the person's `webSignInsRevokedAt`: Core refuses their Core access tokens
  issued before it, and the hand-off refuses Supabase sessions that started
  before it;
- end the person's portal sessions;
- end their sessions and grants at the sign-in server, so the sign-in site asks
  for credentials again and every client's next refresh fails;
- on hosted Core, end every Supabase session of the person. Supabase has no
  admin call for this, so Core calls the project's `end_user_sessions` database
  function (`packages/core/supabase/end_user_sessions.sql`) with its secret key.
  A failure is logged and never blocks the revocation.

Times are read strictly: a token issued in the revocation's own second counts as
before it.

The revocation endpoint (`/oidc/token/revocation`) revokes refresh tokens:
Mentra Console, the CLI and miniapp websites revoke theirs when they sign out. A Core access
token is a signed JWT that Core verifies without a lookup, so revoking one there
has no effect; it lives out its hour unless the person's sign-ins are revoked
(above), or its client or sign-in source is removed.

Removing a sign-in source from configuration ends its people's portal sessions,
sign-in server sessions, access tokens and refreshes on their next request.

Deleting the account is durable and forward-only. Confirming it marks the
account deleted (the users row's tombstone), once, and the mark is never lifted;
a deleted account is no principal from then on: Core refuses its token exchange
(and so Core's account login), refresh, sign-in, portal sessions, Core access
tokens, the keys it created, and a service vouching for it. A phone access token
already issued lives out its hour; it is not a workspace principal.

The rest of the deletion (ending sessions and workspace memberships, removing
the support profile and the sign-in identity, deleting the account in the
account directory) runs right away, and every step is idempotent. Should a step
fail, or Core stop, Core finishes the deletion itself: a sweep at startup and
every minute picks up every tombstone without `accountDeletionCompletedAt` and
records that once all steps have run.

## Configuration

| Variable | Kind | Meaning |
| --- | --- | --- |
| `CLOUD_CORE_OIDC_ISSUER` | Public | The issuer: the environment's sign-in site, or a Private Cloud's own host. An origin with no path. Unset: the sign-in server is off, its routes answer 404, and portal sign-in is not configured. |
| `CLOUD_CORE_OIDC_COOKIE_KEYS` | Secret | Comma-separated keys, each at least 32 characters, that sign the sign-in server's cookies. The first signs; all verify. To rotate, add a new key in front, then remove the old one after 14 days. |
| `CLOUD_CORE_SESSION_CHECK` | Setting | A token whose session has ended is refused; `log` records it instead. For phones and for people's website and CLI tokens. |
| `CLOUD_CORE_STAFF_SESSION_CHECK` | Setting | The same for Organization Admins' website and CLI tokens. Unless it is `log`, their requests are answered 503 while the database can't confirm the session. |
| `CLOUD_CORE_OIDC_CLIENTS` | Public | The registered clients (above). |
| `CLOUD_CORE_OIDC_ADMIN_PORTAL_CLIENT_SECRET`, `CLOUD_CORE_OIDC_WORKSPACE_PORTAL_CLIENT_SECRET`, `CLOUD_CORE_OIDC_CONSOLE_CLIENT_SECRET` | Secret | Confidential clients' secrets, named by `secretEnv`. |
| `CLOUD_CORE_ADMIN_PORTAL_URL`, `CLOUD_CORE_ENTERPRISE_PORTAL_URL` | Public | The portals' origins. |
| `MENTRA_JWT_PRIVATE_KEY`, `MENTRA_JWT_PUBLIC_KEY` | Secret / Public | Core's signing key, which also signs the sign-in server's tokens. |

Hosted Core also needs:

| Variable | Meaning |
| --- | --- |
| `CLOUD_CORE_SUPABASE_ISSUER` | The Supabase issuer, exactly as its discovery document reports it (`…/auth/v1`). |
| `CLOUD_CORE_SUPABASE_JWKS_URL` | Optional. Supabase's key set, for tokens signed with asymmetric keys. Default `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`. |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWT_SECRET` | Also used at the hand-off to read `email_confirmed_at` and end the handed-off session, and for account-wide sign-out. |

Core refuses at startup, naming the variable: an issuer with a path, query or
fragment, or not HTTPS on a deployed Core; missing or short cookie keys; a
malformed client list or a missing or short client secret; a configured portal
whose client or callback is missing; and an HTTP Supabase issuer or key set on a
deployed Core.

### The sign-in page

`cloud-v2/websites/account` is a static site with no third-party scripts. Each
environment deploys it to its own Pages project (`mentra-account-dev`,
`mentra-account-staging`, and `mentra-account` for prod), built with the shared
Supabase project's public values and with that environment's Core as its relay
target (`CORE_URL`). The Pages workflow skips it until the GitHub Actions
variables `ACCOUNT_SUPABASE_URL` and `ACCOUNT_SUPABASE_PUBLISHABLE_KEY` are set.

| Route | What it does |
| --- | --- |
| `/login?interaction=<uid>` | Email and password, **Continue with Google**, **Continue with Apple**, with sign-up and password-reset links. The page signs in to Supabase, hands the access token to the interaction, forgets its Supabase session, and follows only the sign-in server's continuation on its own origin. |
| `/consent?interaction=<uid>` | The consent screen, for third-party clients only. |
| `/signup` | Supabase sign-up; the confirmation link returns to the sign-in in progress, or to the root. |
| `/reset` | Password reset through Core's account API: an emailed code, then a new password. It ends every session of the account, as any reset does. |
| `/signout` | Goes to the sign-in server's end-session endpoint, which asks to confirm. |
| `/` | An email link's outcome ("Email verified", or that the link has expired), or where to start signing in. |

It is served with a strict CSP (`connect-src` limited to its own origin and
Supabase), `frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, and
`no-store` on every sign-in route. Errors show fixed text and never echo request
parameters.

## Private Cloud configuration

The provider in `CLOUD_CORE_OIDC_PROVIDERS` that carries `browser` settings is
the identity provider behind the sign-in server; at most one may. The phone
token exchange uses the same entry, so a person's website sign-in and their
phone resolve the same Core user, keyed by `(tenantId, subjectClaim)` (`oid` for
Entra).

```json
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
```

The sign-in server redeems the provider's code as the browser client with a
certificate (`private_key_jwt`): `clientCertificateEnv` names the variable
holding its RSA private key and certificate in PEM, key first, and the
certificate is uploaded to the app registration. It uses no client secret.

Register `https://<core host>/interaction/callback/workforce` (the provider's
`id`) as a web redirect URI of the browser client. Set
`CLOUD_CORE_OIDC_ISSUER` and `CLOUD_CORE_ADMIN_PORTAL_URL` to Core's own HTTPS
origin, `CLOUD_CORE_ADMIN_STATIC_DIR` to the built admin portal
(`/app/admin-dist` in the image), and register the admin portal in
`CLOUD_CORE_OIDC_CLIENTS` with the callback on that origin. Core serves the
admin portal's files for GET requests outside `/api`, `/.well-known`, `/oidc` and
`/interaction`.

Core refuses at startup:

- `browser` settings without `clientId`, `displayName` or a set
  `clientCertificateEnv` variable, with a certificate variable that does not
  hold an RSA private key and its matching certificate, with the retired
  `clientSecretEnv`, or without `openid` in `scopes`;
- a `verifiedEmailDomains` entry that is not a lowercase domain without a
  trailing dot, a duplicate, a domain listed by two providers, or a Mentra domain
  (`mentra.glass`, `mentraglass.com`);
- a provider `tenantId` of `mentra`, or one an OEM or an enterprise already
  uses;
- more than one provider with `browser` settings, or `browser` settings together
  with `CLOUD_CORE_SUPABASE_ISSUER`.

Entra includes the `email` claim in ID tokens only when the app registration
requests it as an optional claim. A Private Cloud does not run Supabase and
depends on no Mentra-hosted service for sign-in.
