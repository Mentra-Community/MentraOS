/**
 * @fileoverview Finishing a sign-in at Core's sign-in server.
 *
 * Whoever vouched for the person (Supabase through the sign-in page's
 * hand-off, or the customer's identity provider), the sign-in ends the same
 * way:
 *  - the person's sign-in identity is recorded (`signin_identities`): source,
 *    subject, email and its verification, and name, the last one a sign-in
 *    carried. The provider's ID tokens and Core's view of the person's access
 *    tokens read it;
 *  - the hooks registered with `registerAfterSignInHook` run (a throwing hook
 *    is logged and never blocks sign-in);
 *  - the provider interaction is finished with the person as its login.
 *
 * Consent: first-party clients are granted what they asked for without a
 * screen (`grantFirstPartyConsent`); a third-party client's consent comes
 * from the sign-in page's consent screen (`grantConsent`).
 */

import {createLogger} from "@mentra/cloud-shared"
import type Provider from "oidc-provider"

import {SigninIdentityModel} from "../../models/signin-identity.model"
import type {SessionIdentity} from "../signin/browser-session.service"
import {mcpGrantScopes} from "../mcp/grants"
import {CORE_API_RESOURCE, GRANTABLE_SCOPES, mcpResource} from "./config"
import {keepMcpClient} from "./mcp-clients.service"

const logger = createLogger("core").child({service: "oidc-interactions"})


export interface SignedInPerson extends SessionIdentity {
  name: string | null
  /** The name the person signs in with at the source (Microsoft's `preferred_username`), when it has one: a hint, never an email. */
  signInName?: string | null
}

export type AfterSignInHook = (identity: SessionIdentity) => Promise<void>
const afterSignInHooks: AfterSignInHook[] = []

/**
 * Run `hook` after every sign-in at Core's sign-in server. A throwing hook is logged and never blocks
 * sign-in. Registering the same hook again changes nothing, so a process that starts Core more than
 * once runs it once per sign-in.
 */
export function registerAfterSignInHook(hook: AfterSignInHook): void {
  if (!afterSignInHooks.includes(hook)) afterSignInHooks.push(hook)
}

/**
 * Record the person's sign-in identity and run the after-sign-in hooks. What the sign-in carries replaces
 * what Core had, except a name it lacks: a sign-in with no name, or a blank one (a source that sends none),
 * keeps the last name a sign-in carried, so one such sign-in does not erase it. A first sign-in without a
 * name records none.
 */
export async function recordSignIn(person: SignedInPerson): Promise<void> {
  const named = typeof person.name === "string" && person.name.trim().length > 0
  await SigninIdentityModel.updateOne(
    {mentraUserId: person.mentraUserId},
    {
      $set: {
        tenantId: person.tenantId,
        sourceId: person.sourceId,
        subject: person.subject,
        email: person.email,
        emailVerified: person.emailVerified,
        signInName: person.signInName?.trim() || null,
        ...(named ? {name: person.name} : {}),
        signedInAt: person.authTime,
      },
      ...(named ? {} : {$setOnInsert: {name: null}}),
    },
    {upsert: true},
  )
  const {name: _name, signInName: _signInName, ...identity} = person
  for (const hook of afterSignInHooks) {
    try {
      await hook(identity)
    } catch (err) {
      logger.error({errorName: (err as Error)?.name}, "after-sign-in hook failed")
    }
  }
}

/** The scopes of an authorization request that a grant can carry. */
export function grantableScopes(requested: unknown): string {
  return String(requested ?? "")
    .split(" ")
    .filter(scope => GRANTABLE_SCOPES.has(scope))
    .join(" ")
}

/**
 * Create an AI client's grant for the Mentra MCP: Read, and Write when the person ticked it, over every miniapp the
 * Mentra MCP lists them (`mcp/grants.ts`), plus the sign-in scopes it asked for. Keeps the client registered while the
 * grant can live. Returns the grant's ID.
 */
export async function saveMcpGrant(provider: Provider, accountId: string, clientId: string, scope: string, write: boolean): Promise<string> {
  const resource = mcpResource()
  if (!resource) throw new Error("the sign-in server is off")
  const grant = new provider.Grant({accountId, clientId})
  if (scope) grant.addOIDCScope(scope)
  grant.addResourceScope(resource, mcpGrantScopes(write))
  const grantId = await grant.save()
  await keepMcpClient(clientId)
  return grantId
}

/** Create a grant for `scope` and return its ID. */
export async function saveGrant(provider: Provider, accountId: string, clientId: string, scope: string): Promise<string> {
  const grant = new provider.Grant({accountId, clientId})
  if (scope) {
    grant.addOIDCScope(scope)
    grant.addResourceScope(CORE_API_RESOURCE, scope)
  }
  return grant.save()
}
