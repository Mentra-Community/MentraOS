/**
 * @fileoverview The miniapp registry's signed service API, mounted at `/api/internal/registry`
 * (`services/registry/registry-service-api.service.ts`). Fleet checks and names miniapps; the directory reads,
 * registers and archives entries. `serviceAuth` authenticates every route (401 `service_unauthorized` without a valid signature),
 * and each route is one service's: any other is 403 `forbidden`. Bodies are at most 64 KiB (413
 * `payload_too_large`, `api/app.ts`). A body that isn't what a route takes is 400 `invalid_request`.
 *
 * | Route                    | Service | Takes                                                 | Answers                                  |
 * | ------------------------ | ------- | ----------------------------------------------------- | ---------------------------------------- |
 * | `POST /check`            | fleet   | `{urls: [1..50], workspaceId, mentraUserId}`          | `{results}`; 403 `not_a_member`          |
 * | `POST /lookup`           | fleet   | `{workspaceId, packageNames: [1..500]}`               | `{entries}`                              |
 * | `POST /versions`         | fleet   | `{url, workspaceId, mentraUserId}`                    | `RegistryVersionsResponse`; 403; 429     |
 * | `GET /defaults`          | fleet   |                                                       | `{defaults}`                             |
 * | `GET /entries?url=`      | store   |                                                       | `{entry}`; 404 `not_found`               |
 * | `POST /archive`          | store   | `{rule: {kind, value}, reason, actorEmail}`           | `{rule, created, entriesArchived}`       |
 * | `POST /register`         | store   | `{token, url}`                                        | `{outcome}`; 401; 403; 429; 503          |
 *
 * `POST /register` is a person's submission to the directory: Core registers the URL as that person's own install
 * would (`registerForPerson`), so the directory can list a miniapp nobody has installed yet. `token` is the person's
 * Core access token, which Core verifies itself: the Store's signature alone registers nothing. A token Core doesn't
 * accept is 401 `invalid_token`; a key is 403 `forbidden` with `reason: "not_a_person"`, an account that isn't
 * verified 403 with `reason: "email_unverified"`; the account's hourly allowance used up is 429 `rate_limited` with
 * `retryAfterSeconds` and `Retry-After`; an account directory that can't say is 503 `unavailable`. `outcome` is
 * `accepted`, `accepted_unverified`, `archived`, a reason the URL isn't a miniapp (`invalid_manifest`,
 * `domain_mismatch`, `not_https`, `local_network_url`), or `unreachable` (Core couldn't read it and no phone has
 * reported it).
 *
 * `POST /versions` reads the URL's `miniapp.json` for the request and never answers from the stored entry. It is
 * 403 `not_a_member` as `check` is, and 429 `rate_limited` with `Retry-After` once the admin has used the hour's
 * reads.
 *
 * `GET /defaults` is the miniapps this deployment gives every phone, each with the address phones install it from
 * (`client/deployment.api.ts`), so Fleet's Miniapps switch can turn on a default that no directory lists.
 *
 * The shapes are `@mentra/workspace-contract`'s (`RegistryCheckResult`, `RegistryLookupEntry`,
 * `RegistryVersionsResponse`, `RegistryEntryDetail`, `RegistryArchiveResponse`), spoken by its
 * `createCoreWorkspaceClient`.
 */

import {
  INVALID_TOKEN_ERROR,
  NOT_A_MEMBER_ERROR,
  REGISTRY_CHECK_MAX_URLS,
  REGISTRY_ENTRY_NOT_FOUND_ERROR,
  REGISTRY_LOOKUP_MAX_PACKAGES,
  REGISTRY_RATE_LIMITED_ERROR,
  type RegistryArchiveResponse,
  type RegistryCheckResponse,
  type RegistryDeploymentDefaultsResponse,
  type RegistryEntryResponse,
  type RegistryLookupResponse,
  type RegistryRegisterOutcome,
  type RegistryVersionsResponse,
} from "@mentra/workspace-contract"
import {Hono} from "hono"
import {z} from "zod"
import {MINIAPP_REGISTRY_ARCHIVE_RULE_KINDS} from "../../models/miniapp-registry.model"
import {
  registerForPerson,
  RegistryRequestError,
  type PersonRegistration,
  type RegisterMiniappUrlResult,
} from "../../services/registry/registry.service"
import {principalFromToken} from "../../services/signin/principal.service"
import {
  archiveForDirectory,
  checkRegistryUrls,
  lookupRegistryPackages,
  readMiniappVersions,
  RegistryCheckRefused,
  registryEntryForDirectory,
  RegistryReadsExhausted,
} from "../../services/registry/registry-service-api.service"
import type {AppContext, AppEnv} from "../../types/hono.types"
import {InvalidRequest} from "../../types/oauth.types"
import {DEFAULT_MINIAPP_PACKAGES, deploymentDefaultMiniapps} from "../client/deployment.api"
import {requireService, serviceAuth} from "../middleware/service-auth.middleware"
import {parseJsonObject} from "../workspaces/request"

const MAX_URL_LENGTH = 2048
const MAX_ID_LENGTH = 128
const MAX_PACKAGE_NAME_LENGTH = 256
const MAX_REASON_LENGTH = 1000
const MAX_EMAIL_LENGTH = 320

const Id = z.string().trim().min(1).max(MAX_ID_LENGTH)

const CheckRequestSchema = z.object({
  urls: z.array(z.string().min(1).max(MAX_URL_LENGTH)).min(1).max(REGISTRY_CHECK_MAX_URLS),
  workspaceId: Id,
  mentraUserId: Id,
})

const VersionsRequestSchema = z.object({url: z.string().min(1).max(MAX_URL_LENGTH), workspaceId: Id, mentraUserId: Id})

/** The miniapps this deployment gives every phone: each keeps them current from the deployment's own host. */
const DEPLOYMENT_DEFAULTS: ReadonlySet<string> = new Set(DEFAULT_MINIAPP_PACKAGES)

const LookupRequestSchema = z.object({
  workspaceId: Id,
  packageNames: z.array(z.string().min(1).max(MAX_PACKAGE_NAME_LENGTH)).min(1).max(REGISTRY_LOOKUP_MAX_PACKAGES),
})

const RegisterRequestSchema = z.object({token: z.string().min(1).max(8192), url: z.string().min(1).max(MAX_URL_LENGTH)})

/** A registration's answer as the directory reads it: one outcome. */
function registerOutcome(result: RegisterMiniappUrlResult): RegistryRegisterOutcome {
  if (result.result !== "not_a_miniapp") return result.result
  return result.unreachable ? "unreachable" : result.reason
}

const ArchiveRequestSchema = z.object({
  rule: z.object({kind: z.enum(MINIAPP_REGISTRY_ARCHIVE_RULE_KINDS), value: z.string().min(1).max(MAX_URL_LENGTH)}),
  reason: z.string().max(MAX_REASON_LENGTH),
  actorEmail: z
    .string()
    .trim()
    .max(MAX_EMAIL_LENGTH)
    .regex(/^[^\s@]+@[^\s@]+$/, "must be an email address"),
})

/** The signed body, parsed with `schema`; anything else is a 400 that says what the route takes. */
function signedBody<T extends z.ZodTypeAny>(c: AppContext, schema: T, takes: string): z.infer<T> {
  const parsed = schema.safeParse(parseJsonObject(c.get("serviceBody") ?? ""))
  if (!parsed.success) throw new InvalidRequest(`body must be ${takes}`)
  return parsed.data
}

const app = new Hono<AppEnv>()

// Every route is a service's. This also authenticates the request, so no route is open.
app.use("*", serviceAuth)

const notAMember = (c: AppContext) =>
  c.json(
    {error: NOT_A_MEMBER_ERROR, error_description: "workspaceId is not an active workspace, or mentraUserId is not a live account"},
    403,
  )

app.post("/check", requireService("fleet"), async (c) => {
  const body = signedBody(
    c,
    CheckRequestSchema,
    `{urls: [1..${REGISTRY_CHECK_MAX_URLS} miniapp URLs], workspaceId, mentraUserId}`,
  )
  try {
    const answer: RegistryCheckResponse = {results: await checkRegistryUrls(body)}
    return c.json(answer)
  } catch (error) {
    if (error instanceof RegistryCheckRefused) return notAMember(c)
    throw error
  }
})

app.post("/versions", requireService("fleet"), async (c) => {
  const body = signedBody(c, VersionsRequestSchema, "{url: a miniapp URL, workspaceId, mentraUserId}")
  try {
    const answer: RegistryVersionsResponse = await readMiniappVersions(body, {deploymentDefaults: DEPLOYMENT_DEFAULTS})
    c.header("cache-control", "no-store")
    return c.json(answer)
  } catch (error) {
    if (error instanceof RegistryCheckRefused) return notAMember(c)
    if (error instanceof RegistryReadsExhausted) {
      c.header("retry-after", String(error.retryAfterSeconds))
      return c.json({error: REGISTRY_RATE_LIMITED_ERROR, error_description: "too many miniapp URLs read for this account in the last hour"}, 429)
    }
    throw error
  }
})

app.get("/defaults", requireService("fleet"), (c) => {
  const answer: RegistryDeploymentDefaultsResponse = {defaults: deploymentDefaultMiniapps()}
  return c.json(answer)
})

app.post("/lookup", requireService("fleet"), async (c) => {
  const body = signedBody(c, LookupRequestSchema, `{workspaceId, packageNames: [1..${REGISTRY_LOOKUP_MAX_PACKAGES}]}`)
  const answer: RegistryLookupResponse = {entries: await lookupRegistryPackages(body)}
  return c.json(answer)
})

app.get("/entries", requireService("store"), async (c) => {
  const url = c.req.query("url")
  if (!url || url.length > MAX_URL_LENGTH) throw new InvalidRequest("url must be a miniapp URL")
  const entry = await registryEntryForDirectory(url)
  if (!entry)
    return c.json({error: REGISTRY_ENTRY_NOT_FOUND_ERROR, error_description: "no registry entry for this URL"}, 404)
  const answer: RegistryEntryResponse = {entry}
  return c.json(answer)
})

app.post("/archive", requireService("store"), async (c) => {
  const body = signedBody(
    c,
    ArchiveRequestSchema,
    "{rule: {kind: url | package | domain | account, value}, reason, actorEmail}",
  )
  try {
    const answer: RegistryArchiveResponse = await archiveForDirectory(body)
    return c.json(answer)
  } catch (error) {
    if (error instanceof RegistryRequestError) throw new InvalidRequest(error.message)
    throw error
  }
})

app.post("/register", requireService("store"), async (c) => {
  const body = signedBody(c, RegisterRequestSchema, "{token, url: a miniapp URL}")
  const principal = await principalFromToken(body.token)
  if (!principal) return c.json({error: INVALID_TOKEN_ERROR}, 401)
  if (principal.kind !== "user") {
    return c.json({error: "forbidden", reason: "not_a_person", error_description: "a person submits a miniapp, not a key"}, 403)
  }
  let registration: PersonRegistration
  try {
    registration = await registerForPerson({
      url: body.url,
      registrant: {mentraUserId: principal.mentraUserId, tenantId: principal.tenantId},
    })
  } catch (error) {
    if (error instanceof RegistryRequestError) throw new InvalidRequest(error.message)
    throw error
  }
  c.header("cache-control", "no-store")
  switch (registration.kind) {
    case "account_unavailable":
      return c.json({error: "unavailable", error_description: "could not confirm the person's email; try again"}, 503)
    case "email_unverified":
      return c.json({error: "forbidden", reason: "email_unverified", error_description: "registering a miniapp needs a verified email"}, 403)
    case "rate_limited":
      c.header("retry-after", String(registration.retryAfterSeconds))
      return c.json(
        {
          error: REGISTRY_RATE_LIMITED_ERROR,
          error_description: "too many miniapps registered in the last hour",
          retryAfterSeconds: registration.retryAfterSeconds,
        },
        429,
      )
    case "answered":
      return c.json({outcome: registerOutcome(registration.result)})
  }
})

export default app
