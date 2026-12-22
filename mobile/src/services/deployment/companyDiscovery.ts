import {type CompanyDiscovery, isPersonalEmailDomain} from "@mentra/cloud-protocol/company-sign-in"
import {z} from "zod"

export type {CompanyDiscovery}

/** What the company screen's one field was given, decided on the phone before anything is asked. */
export type SignInAddress =
  /** No `@`: a Private Cloud's organization address, resolved from its deployment manifest as before. */
  | {kind: "organization"; address: string}
  /** A personal email provider's address: a Mentra account, which signs in on the first screen. */
  | {kind: "personal-email"; email: string; domain: string}
  /** Any other email: Core finds its company. */
  | {kind: "work-email"; email: string; domain: string}
  | {kind: "invalid"}

const DOMAIN_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/

export function classifySignInAddress(raw: string): SignInAddress {
  const value = raw.trim()
  if (!value) return {kind: "invalid"}
  if (!value.includes("@")) return {kind: "organization", address: value}
  const email = value.toLowerCase()
  const at = email.indexOf("@")
  if (at <= 0 || at !== email.lastIndexOf("@") || /\s/.test(email) || email.length > 320) return {kind: "invalid"}
  const domain = email.slice(at + 1).replace(/\.$/, "")
  const labels = domain.split(".")
  if (labels.length < 2 || !labels.every((label) => DOMAIN_LABEL.test(label))) return {kind: "invalid"}
  return isPersonalEmailDomain(domain) ? {kind: "personal-email", email, domain} : {kind: "work-email", email, domain}
}

const domain = z.string().min(1)
const discoverySchema: z.ZodType<CompanyDiscovery> = z.discriminatedUnion("result", [
  z.object({
    result: z.literal("connected"),
    domain,
    organizationName: z.string().min(1),
    signIn: z.literal("microsoft"),
  }),
  z.object({
    result: z.literal("not_connected"),
    domain,
    connectUrl: z.string().url().nullable(),
    connectStartUrl: z.string().url().nullish(),
  }),
  z.object({result: z.literal("personal"), domain}),
  z.object({result: z.literal("unsupported_cloud"), domain}),
  z.object({result: z.literal("not_found"), domain}),
  z.object({result: z.literal("unavailable"), domain}),
  z.object({result: z.literal("invalid_email")}),
  z.object({result: z.literal("not_offered")}),
])

const DISCOVER_TIMEOUT_MS = 10_000

/**
 * Ask Core which company a work email signs in with (`POST /api/client/auth/discover`). Core looks up the domain,
 * never the person. Every failure to get an answer, a Core without the endpoint aside, is `unavailable`: the person
 * tries again.
 */
export async function discoverCompany(
  email: string,
  options: {coreUrl: string; fetchImpl?: typeof fetch; timeoutMs?: number},
): Promise<CompanyDiscovery> {
  const fetchImpl = options.fetchImpl ?? fetch
  const emailDomain = email.slice(email.lastIndexOf("@") + 1)
  const unavailable: CompanyDiscovery = {result: "unavailable", domain: emailDomain}
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DISCOVER_TIMEOUT_MS)
  try {
    const response = await fetchImpl(`${options.coreUrl.replace(/\/+$/, "")}/api/client/auth/discover`, {
      method: "POST",
      headers: {"content-type": "application/json", "accept": "application/json"},
      body: JSON.stringify({email}),
      signal: controller.signal,
    })
    // A Core from before company sign-in has no such endpoint.
    if (response.status === 404) return {result: "not_offered"}
    const body: unknown = await response.json().catch(() => null)
    const parsed = discoverySchema.safeParse(body)
    return parsed.success ? parsed.data : unavailable
  } catch (error) {
    console.warn("Company sign-in: Core's discovery could not be reached", error)
    return unavailable
  } finally {
    clearTimeout(timer)
  }
}

/** Where the company screen goes with what was typed. */
export type CompanySignInStep =
  /** Resolve a Private Cloud's organization address, as the screen always did. */
  | {next: "organization"; address: string}
  /** The company has connected: open its Microsoft sign-in, hinted with the email and its domain. */
  | {next: "microsoft"; email: string; domain: string; organizationName: string}
  /** A Microsoft directory that hasn't connected Mentra: send IT the connect link, or connect it as the admin. */
  | {next: "not-connected"; email: string; domain: string; connectUrl: string | null; connectStartUrl?: string | null}
  /** Stay on the screen with this message under the field; `personal` offers the way back to Mentra accounts. */
  | {next: "message"; reason: CompanySignInMessage; domain?: string}

export type CompanySignInMessage =
  | "invalid"
  | "personal"
  | "not-found"
  | "unsupported-cloud"
  | "unavailable"
  | "not-offered"

/** Decide, from the one field, where company sign-in goes; only a work email asks Core. */
export async function decideCompanySignIn(
  raw: string,
  discover: (email: string) => Promise<CompanyDiscovery>,
): Promise<CompanySignInStep> {
  const address = classifySignInAddress(raw)
  switch (address.kind) {
    case "invalid":
      return {next: "message", reason: "invalid"}
    case "organization":
      return {next: "organization", address: address.address}
    case "personal-email":
      return {next: "message", reason: "personal", domain: address.domain}
    case "work-email":
      break
  }
  const {email, domain} = address
  const found = await discover(email)
  switch (found.result) {
    case "connected":
      return {next: "microsoft", email, domain, organizationName: found.organizationName}
    case "not_connected":
      return {
        next: "not-connected",
        email,
        domain,
        connectUrl: found.connectUrl,
        connectStartUrl: found.connectStartUrl,
      }
    case "personal":
      return {next: "message", reason: "personal", domain}
    case "not_found":
      return {next: "message", reason: "not-found", domain}
    case "unsupported_cloud":
      return {next: "message", reason: "unsupported-cloud", domain}
    case "unavailable":
      return {next: "message", reason: "unavailable", domain}
    case "invalid_email":
      return {next: "message", reason: "invalid"}
    case "not_offered":
      return {next: "message", reason: "not-offered", domain}
  }
}
