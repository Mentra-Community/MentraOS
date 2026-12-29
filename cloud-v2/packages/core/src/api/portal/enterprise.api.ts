/**
 * @fileoverview The workspace portal API (`/api/portal/*`).
 *
 * People sign in to the workspace portal with the deployment's identity
 * provider (`/api/portal/auth/*`); every other route requires a signed-in
 * person (the workspace portal session, or an identity-provider access token).
 * Core credentials get 403 and the admin portal's cookie authenticates nothing
 * here.
 *
 *  - `/me`: who is signed in, their enterprise org, whether they may create a workspace, the workspaces an
 *    admin removed them from that their company sign-in no longer adds them to (`removedFrom`), and which
 *    portal modules to offer them (`modules: {billing}`): `billing` wherever billing is installed and usable;
 *  - `/workspaces/*`: the workspace API (`workspaces.api.ts`), the same handlers
 *    `/api/workspaces` and `/api/admin/workspaces` serve;
 *  - `/organization/workspaces/:workspaceId/{owners,license-grants}`: the organization routes an Organization Admin's
 *    tools on one workspace use (make an Owner, grant licenses, end a grant), the same handlers `/api/organization`
 *    serves (`createWorkspaceAdminToolsApi`), and none of its others: this session never creates or lists operator
 *    keys, makes workspaces or lists every workspace; `/workspace-license-resets/*`: the dev and staging license
 *    reset (`workspace-license-resets.api.ts`), for an Organization Admin who is a person;
 *  - `/fleet/*`: Fleet Management (`fleet-forwarding.ts`), mounted ahead of the person gate because a workspace key
 *    may also read and change its own workspace's managed miniapps there;
 *  - `/billing/*`: the billing portal module, forwarded to the Mentra Miniapp Store (`portal-modules.api.ts`).
 *    Its public reads (`/billing/public/*`, a product's name) are mounted ahead of the person gate, for anyone;
 *  - `/org`, `/trusted-issuers`: enterprise orgs and their trusted issuers, owned
 *    by Core users (`mentraUserId`) and kept separate from workspaces. Trusted issuers are managed on a
 *    Private Cloud; hosted Core only lists them (`trusted-issuers-closed.ts`).
 */

import { Hono } from "hono";
import { z } from "zod";
import {
  EnterpriseService,
  EnterpriseServiceError,
  type EnterpriseUserIdentity,
} from "../../services/enterprise/enterprise.service";
import type { AppContext, AppEnv } from "../../types/hono.types";
import { InvalidRequest } from "../../types/oauth.types";
import { portalModuleAvailability } from "../../services/portal-modules/portal-modules";
import { fleetInstalled } from "../../services/fleet/fleet-config";
import { mcpOrigin, mcpResource } from "../../services/oidc/config";
import { SigninIdentityModel } from "../../models/signin-identity.model";
import { removalsOf } from "../../services/microsoft/removal.service";
import { authorize, organizationView } from "../../services/workspaces/authorization.service";
import { listWorkspacesForUser } from "../../services/workspaces/workspace.service";
import { requireUserPrincipal, userPrincipal } from "../middleware/principal.middleware";
import { createPortalAuthApi } from "../signin/portal-auth.api";
import { createWorkspacesApi } from "../workspaces/workspaces.api";
import { createWorkspaceAdminToolsApi } from "../organization/organization.api";
import workspaceLicenseResets from "./workspace-license-resets.api";
import { licenseResetsOffered } from "../../services/licenses/workspace-license-reset.service";
import { portalFleetApi } from "../fleet/fleet-forwarding";
import { portalModuleApi, portalModulePublicApi } from "./portal-modules.api";
import { createConnectApi } from "../microsoft/connect.api";
import { createCompanySignInApi } from "../microsoft/company-sign-in.api";

const app = new Hono<AppEnv>();
const enterprise = new EnterpriseService();

const upsertOrgSchema = z.object({
  displayName: z.string().min(1),
  tenantId: z.string().min(1),
});

const upsertTrustedIssuerSchema = z.object({
  environmentName: z.string().min(1),
  issuer: z.string().min(1),
  jwksUrl: z.string().min(1),
  subjectClaim: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
});

const setIssuerEnabledSchema = z.object({
  enabled: z.boolean(),
});

const validateJwksSchema = z.object({
  jwksUrl: z.string().min(1),
});

app.get("/health", c => c.json({ status: "ok", service: "cloud-core-portal" }));
// Enterprise portal sign-in, ahead of the person gate.
app.route("/auth", createPortalAuthApi("portal"));
// What anyone may read of billing, signed in or not (a product's name for the sign-in page), ahead of the gate too.
app.route("/billing/public", portalModulePublicApi("billing"));
// Fleet Management for a workspace's Admins and Owners, and for a workspace key of that workspace: not a portal
// module, so it has its own mount, ahead of the person gate; its router has its own gates (`fleet-forwarding.ts`).
app.route("/fleet", portalFleetApi);
// "Connect your organization": an admin connecting needs no Mentra account first, so it is ahead of the gate too.
app.route("/connect", createConnectApi());
app.use("*", requireUserPrincipal("portal"));
app.route("/company-sign-in", createCompanySignInApi());
app.route("/workspaces", createWorkspacesApi());
// An Organization Admin's tools on a workspace, in Mentra Portal: each route checks its own organization capability.
app.route("/organization", createWorkspaceAdminToolsApi());
app.route("/workspace-license-resets", workspaceLicenseResets);
app.route("/billing", portalModuleApi("billing"));
app.get("/me", getMe);
app.get("/org", getOrg);
app.put("/org", putOrg);
app.get("/trusted-issuers", getTrustedIssuers);
app.post("/trusted-issuers", postTrustedIssuer);
app.post("/trusted-issuers/validate", postValidateJwks);
app.patch("/trusted-issuers/:trustedIssuerId", patchTrustedIssuer);

async function getMe(c: AppContext) {
  const user = portalUser(c);
  const principal = userPrincipal(c);
  const org = await enterprise.getPrimaryOrgForUser(user);
  return c.json({
    authenticated: true,
    // `mentraUserId` is the Fleet UI contract's name for `id`.
    user: {
      id: user.mentraUserId,
      mentraUserId: user.mentraUserId,
      email: user.email,
      // The name the person's last sign-in carried, which the portal shows in place of their address; null when
      // no sign-in has carried one.
      name: await signInName(user.mentraUserId),
      emailVerified: principal.emailVerified,
    },
    workspaceCreation: organizationView(principal).workspaceCreation,
    // The workspaces an admin removed the person from and their company sign-in no longer adds them to, newest
    // first: with no workspace, the Portal says so rather than making them one.
    removedFrom: await removalsOf(user.mentraUserId),
    onboardingRequired: org === null,
    org,
    // Which portal modules to offer: billing wherever it is installed and usable, to everyone alike.
    modules: portalModuleAvailability(),
    // What Fleet's UI needs of the caller (`FleetUiMe`): organization capabilities, the workspace(s) they may use
    // Fleet in with their capabilities there, and whether Fleet is installed.
    // `licenseReset`: the dev and staging license reset is offered to this Organization Admin.
    organization: {
      capabilities: organizationView(principal).capabilities,
      licenseReset: principal.isOrganizationAdmin && licenseResetsOffered(),
    },
    workspaces: await fleetWorkspacesOf(principal, c.req.query("workspaceId")),
    fleet: { installed: fleetInstalled() },
    // Where AI clients and IT systems reach this Core's miniapp tools (Integrations): the Mentra MCP, and its REST face
    // on the same origin. Null when the sign-in server, which the MCP needs, is off.
    integrations: mcpIntegrations(),
  });
}

/** The Mentra MCP's URL and the REST face's base, or null when there is no MCP here. */
function mcpIntegrations(): { mcpUrl: string; toolsUrl: string } | null {
  const origin = mcpOrigin();
  const resource = mcpResource();
  return origin && resource ? { mcpUrl: resource, toolsUrl: `${origin}/api/tools` } : null;
}

/** The last name a sign-in carried for this person, trimmed; null when there is none. One indexed read. */
async function signInName(mentraUserId: string): Promise<string | null> {
  const identity = await SigninIdentityModel.findOne({ mentraUserId }, { name: 1 }).lean();
  const name = typeof identity?.name === "string" ? identity.name.trim() : "";
  return name === "" ? null : name;
}

/**
 * The workspaces the caller may use Fleet in: their own workspace(s), with the capabilities their role gives. For
 * an Organization Admin asking about the workspace the page is open on (`?workspaceId=`), exactly that workspace
 * with an Owner's capabilities, member or not; an unknown or deleted one is simply absent.
 */
async function fleetWorkspacesOf(principal: ReturnType<typeof userPrincipal>, openWorkspaceId: string | undefined) {
  if (principal.isOrganizationAdmin && openWorkspaceId) {
    const decision = await authorize(principal, { workspaceId: openWorkspaceId });
    if (!decision.allowed || !decision.workspace) return [];
    return [
      { workspaceId: decision.workspace.workspaceId, name: decision.workspace.name, capabilities: decision.capabilities },
    ];
  }
  const mine = await listWorkspacesForUser(principal.mentraUserId);
  return mine.map((workspace) => ({
    workspaceId: workspace.workspaceId,
    name: workspace.name,
    capabilities: workspace.capabilities,
  }));
}

async function getOrg(c: AppContext) {
  const user = portalUser(c);
  return c.json({ org: await enterprise.getPrimaryOrgForUser(user) });
}

async function putOrg(c: AppContext) {
  const user = portalUser(c);
  const parsed = upsertOrgSchema.safeParse(await readJsonBody(c));
  if (!parsed.success) throw new InvalidRequest(parsed.error.issues[0]?.message ?? "invalid enterprise org payload");
  try {
    return c.json({ org: await enterprise.upsertPrimaryOrg(user, parsed.data) });
  } catch (error) {
    return serviceError(error);
  }
}

async function getTrustedIssuers(c: AppContext) {
  const user = portalUser(c);
  try {
    return c.json(await enterprise.listTrustedIssuers(user));
  } catch (error) {
    return serviceError(error);
  }
}

async function postTrustedIssuer(c: AppContext) {
  const user = portalUser(c);
  const parsed = upsertTrustedIssuerSchema.safeParse(await readJsonBody(c));
  if (!parsed.success) throw new InvalidRequest(parsed.error.issues[0]?.message ?? "invalid trusted issuer payload");
  try {
    return c.json({ issuer: await enterprise.upsertTrustedIssuer(user, parsed.data) }, 201);
  } catch (error) {
    return serviceError(error);
  }
}

async function postValidateJwks(c: AppContext) {
  const user = portalUser(c);
  const parsed = validateJwksSchema.safeParse(await readJsonBody(c));
  if (!parsed.success) throw new InvalidRequest(parsed.error.issues[0]?.message ?? "invalid jwks payload");
  try {
    return c.json({ validation: await enterprise.validateJwks(parsed.data.jwksUrl) });
  } catch (error) {
    return serviceError(error);
  }
}

async function patchTrustedIssuer(c: AppContext) {
  const user = portalUser(c);
  const trustedIssuerId = c.req.param("trustedIssuerId");
  if (!trustedIssuerId) throw new InvalidRequest("trustedIssuerId is required");
  const parsed = setIssuerEnabledSchema.safeParse(await readJsonBody(c));
  if (!parsed.success) throw new InvalidRequest(parsed.error.issues[0]?.message ?? "invalid trusted issuer payload");
  try {
    return c.json({ issuer: await enterprise.setTrustedIssuerEnabled(user, trustedIssuerId, parsed.data.enabled) });
  } catch (error) {
    return serviceError(error);
  }
}

/** The signed-in person, as the enterprise service's actor. Behind `requireUserPrincipal`. */
function portalUser(c: AppContext): EnterpriseUserIdentity {
  const principal = userPrincipal(c);
  return { mentraUserId: principal.mentraUserId, email: principal.email };
}

async function readJsonBody(c: AppContext): Promise<Record<string, unknown>> {
  try {
    const parsed = await c.req.json();
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new InvalidRequest("request body must be a JSON object");
}

function serviceError(error: unknown): Response {
  if (error instanceof EnterpriseServiceError) {
    return new Response(
      JSON.stringify({ error: error.code, error_description: error.message }),
      {
        status: error.status,
        headers: { "content-type": "application/json" },
      },
    );
  }
  throw error;
}

export default app;
