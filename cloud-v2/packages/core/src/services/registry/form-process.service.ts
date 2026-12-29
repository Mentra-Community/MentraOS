/**
 * @fileoverview Process for a `form` setting (design: design_docs/platform/enterprise/miniapp-form-settings/spec.md):
 * a workspace admin presses Process, and Core posts the source document and the instructions to the route the
 * miniapp declares (`process`, a path on its backend) once, as that admin, with the same miniapp token a phone of
 * theirs would get. The backend answers the template's `{fields, tables}`, or an error message for the admin. It may
 * also answer a `document` that replaces the one sent: the copy it prepared to fill (a flat PDF made fillable), which
 * the template then names. Nothing is saved: the editor shows the result, and the dialog's Save stores the document
 * and the template.
 *
 * The backend is the miniapp's `backendUrl`, read from the `miniapp.json` its URL serves now: a customer variant's
 * stamped `variant.backendUrl`, else the `default` the bundle ships. A deployment that sets `backendUrl` only in its
 * phones' own manifest (`miniapps.configuration`) isn't visible here; private deployments use stamped variants. A
 * workspace never sets `backendUrl` (`setByOf`), so no workspace value comes first.
 *
 * The URL must be a miniapp the workspace assigns, and every request goes through the registry's guarded fetcher.
 */
import {
  CONFIGURATION_LIMITS,
  checkValue,
  FormTemplateSchema,
  readConfigurationDeclaration,
  setByOf,
  type ConfigurationDeclaration,
  type ConfigurationField,
  type FormTemplate,
} from "@mentra/cloud-protocol/miniapp-configuration"
import {createLogger} from "@mentra/cloud-shared"
import {normalizeMiniappUrl} from "@mentra/cloud-protocol"
import {WorkspaceAssignedPackagesModel} from "../../models/workspace-assigned-packages.model"
import {fail} from "../workspaces/workspace-error"
import {postToMiniappBackend, type MiniappFetcherConfig} from "./miniapp-fetcher"
import {consumeRegistration, verifyMiniappUrl} from "./registry.service"
import {assigningAdmin, challengeTokens, RegistryCheckRefused} from "./registry-service-api.service"

const logger = createLogger("core").child({service: "form-process"})

/**
 * How long the backend may take: reading a flat PDF's fields takes a vision model most of a minute. Below the 100 s
 * a proxy in front of Core commonly allows a request.
 */
export const FORM_PROCESS_TIMEOUT_MS = 90_000
/** The document in base64, with the rest of the request: Core reads at most this much. */
export const FORM_PROCESS_MAX_BODY_BYTES = 1024 * 1024

/** A document as Process takes and answers it: its bytes in base64. */
export interface FormProcessDocument {
  name: string
  type: string
  data: string
}

export interface FormProcessInput {
  workspaceId: string
  /** The admin pressing Process: a person. */
  mentraUserId: string
  /** The assigned miniapp's URL. */
  url: string
  /** The `form` setting's key, or the key of the list it is a field of. */
  key: string
  /** For a list's field: the field's key. */
  field?: string
  document: FormProcessDocument
  instructions?: string
}

export type FormProcessAnswer = Pick<FormTemplate, "fields" | "tables"> & {document?: FormProcessDocument}

/** The `form` setting a key (and, in a list, a field key) names in the entries a workspace may set, or null. */
export function formSetting(
  declaration: ConfigurationDeclaration,
  key: string,
  fieldKey?: string,
): Extract<ConfigurationField, {type: "form"}> | null {
  const entry = declaration.find((item) => item.key === key)
  if (!entry || !setByOf(entry).includes("workspace")) return null
  const field = fieldKey === undefined ? entry : entry.type === "list" ? entry.fields.find((item) => item.key === fieldKey) : undefined
  return field && field.type === "form" ? field : null
}

/** The backend Process posts to: a stamped variant's, else the shipped default. Null when there's none. */
export function backendUrlOf(manifest: Record<string, unknown>, declaration: ConfigurationDeclaration): string | null {
  const variant = (manifest.variant as {backendUrl?: unknown} | undefined)?.backendUrl
  const entry = declaration.find((item) => item.key === "backendUrl")
  const candidates = [variant, entry?.default]
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue
    if (entry && checkValue(entry, candidate, "shipped") === undefined) continue
    if (normalizeMiniappUrl(candidate)?.kind !== "public") continue
    return candidate.replace(/\/+$/, "")
  }
  return null
}

/** Whether a document's name or type is one the setting accepts (extensions or MIME types, as `<input accept>`). */
function accepted(field: Extract<ConfigurationField, {type: "form"}>, document: {name: string; type: string}): boolean {
  if (!field.accept || field.accept.length === 0) return true
  const name = document.name.toLowerCase()
  return field.accept.some((item) => (item.startsWith(".") ? name.endsWith(item.toLowerCase()) : item === document.type))
}

/** Press Process: answers the template the backend made, or fails with a `WorkspaceError` the admin can read. */
export async function processMiniappForm(
  input: FormProcessInput,
  config: MiniappFetcherConfig = {},
): Promise<FormProcessAnswer> {
  const {registrant, member} = await assigningAdmin(input.workspaceId, input.mentraUserId).catch((error: unknown) => {
    if (error instanceof RegistryCheckRefused) fail("forbidden", "This person can't process forms for this workspace.")
    throw error
  })
  const normalized = normalizeMiniappUrl(input.url)
  if (normalized?.kind !== "public") fail("invalid_request", "url must be a miniapp URL")
  const retryAfter = await consumeRegistration(registrant.mentraUserId)
  if (retryAfter !== null) fail("rate_limited", "Too many miniapp reads this hour. Try again later.", {retryAfterSeconds: retryAfter})

  const outcome = await verifyMiniappUrl(normalized.url, challengeTokens(registrant, member, input.workspaceId))
  if (outcome.kind !== "verified") fail("miniapp_unavailable", "The miniapp's settings can't be read right now. Try again.")
  const manifest = outcome.manifest as unknown as Record<string, unknown> & {packageName: string}
  const assigned = await WorkspaceAssignedPackagesModel.findOne({workspaceId: input.workspaceId})
    .select({_id: 0, packageNames: 1})
    .lean<{packageNames?: string[]}>()
  if (!assigned?.packageNames?.includes(manifest.packageName)) fail("not_found", "This workspace doesn't assign that miniapp.")

  const declaration = readConfigurationDeclaration(manifest)?.declaration ?? []
  const field = formSetting(declaration, input.key, input.field)
  if (!field?.process) fail("invalid_request", "That isn't a form setting with a process route.")
  if (!fits(field, input.document)) fail("invalid_request", "The setting doesn't take this document: its kind, or its size.")
  const backend = backendUrlOf(manifest, declaration)
  if (!backend) fail("miniapp_unavailable", "This miniapp names no backend that can process forms.")

  const token = await challengeTokens(registrant, member, input.workspaceId)(manifest.packageName)
  const json = JSON.stringify({
    document: input.document,
    ...(input.instructions?.trim() ? {instructions: input.instructions} : {}),
  })
  const answer = await postToMiniappBackend(`${backend}${field.process}`, {bearer: token, json, timeoutMs: FORM_PROCESS_TIMEOUT_MS}, config)
  if (answer.kind === "unreachable") {
    logger.warn({packageName: manifest.packageName, reason: answer.reason}, "form process: backend unreachable")
    fail("miniapp_unavailable", "The miniapp's backend didn't answer. Try again.")
  }
  let body: unknown
  try {
    body = JSON.parse(answer.body)
  } catch {
    body = null
  }
  if (answer.status >= 400 && answer.status < 500) {
    const message = (body as {error?: unknown} | null)?.error
    fail("form_not_processed", typeof message === "string" && message.trim() ? message.slice(0, 500) : "The miniapp couldn't process this document.")
  }
  const record = body as {fields?: unknown; tables?: unknown; document?: unknown} | null
  const template = answer.status === 200 ? FormTemplateSchema.safeParse({fields: record?.fields, tables: record?.tables}) : null
  const document = record?.document === undefined ? undefined : documentOf(record.document)
  if (!template?.success || (document !== undefined && !fits(field, document))) {
    logger.warn({packageName: manifest.packageName, status: answer.status}, "form process: backend answered no template")
    fail("miniapp_unavailable", "The miniapp's backend didn't answer with a form template.")
  }
  return {fields: template.data.fields, tables: template.data.tables, ...(document ? {document} : {})}
}

/** A document as the backend answers it, or null when it isn't one. */
function documentOf(value: unknown): FormProcessDocument | null {
  const record = value as Partial<FormProcessDocument> | null
  if (typeof record?.name !== "string" || typeof record.type !== "string" || typeof record.data !== "string") return null
  if (!record.name.trim() || record.name.length > 200 || record.type.length > 200) return null
  return {name: record.name, type: record.type, data: record.data}
}

/** Whether the setting takes this document: a kind it accepts, not empty, and no larger than its limit. */
function fits(field: Extract<ConfigurationField, {type: "form"}>, document: FormProcessDocument | null): boolean {
  if (!document || !accepted(field, document)) return false
  const size = Buffer.from(document.data, "base64").byteLength
  return size > 0 && size <= (field.maxBytes ?? CONFIGURATION_LIMITS.maxFileBytes)
}
