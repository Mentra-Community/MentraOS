/**
 * Company sign-in from the sign-in page: the person types their work email,
 * Core says which company it belongs to (`POST /api/client/auth/discover`,
 * relayed to Core on this origin), and a company that has connected Mentra
 * signs in with its Microsoft directory at the provider's own step,
 * `/interaction/:uid/microsoft?email=` (Core starts Microsoft's sign-in there,
 * with the email as a hint).
 *
 * Core looks up the email's domain, never the person: the answer says only
 * whether that company has connected. Every answer becomes a fixed state; no
 * text from the response is shown, except the domain the person typed and the
 * connected company's workspace name.
 */
import { MESSAGES } from "./messages";

export type FoundCompany =
  | { kind: "connected"; domain: string; organizationName: string }
  | { kind: "not_connected"; domain: string; connectUrl: string | null }
  | { kind: "personal"; domain: string }
  | { kind: "unsupported_cloud"; domain: string }
  | { kind: "not_found"; domain: string }
  | { kind: "unavailable" }
  | { kind: "invalid_email" }
  | { kind: "not_offered" }
  | { kind: "rate-limited" }
  | { kind: "error" };

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export const DISCOVER_PATH = "/api/client/auth/discover";

/** A domain as Core echoes it: letters, digits, dots and hyphens only, so it is safe to show. */
const DOMAIN_PATTERN = /^[a-z0-9.-]{1,253}$/;

function domainOf(value: unknown): string | null {
  return typeof value === "string" && DOMAIN_PATTERN.test(value) ? value : null;
}

/** A company this browser was signed in with, which isn't connected to Mentra any more; Core names neither part it doesn't know. */
export interface NotConnectedCompany {
  domain: string | null;
  connectUrl: string | null;
}

/** The sign-in's `companyNotConnected`, checked as the lookup's answers are; null when there is none. */
export function notConnectedCompany(value: unknown): NotConnectedCompany | null {
  if (typeof value !== "object" || value === null) return null;
  const { domain, connectUrl } = value as Record<string, unknown>;
  return { domain: domainOf(domain), connectUrl: connectLink(connectUrl) };
}

/** The Portal's connect page Core named, followed only as an absolute https (or local http) link. */
function connectLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const local = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    if ((url.protocol !== "https:" && !local) || url.username || url.password || url.pathname !== "/connect") return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Asks Core which company `email` signs in with. */
export async function discoverCompany(email: string, fetchImpl: Fetch = (input, init) => fetch(input, init)): Promise<FoundCompany> {
  let response: Response;
  try {
    response = await fetchImpl(DISCOVER_PATH, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
  } catch {
    return { kind: "error" };
  }
  if (response.status === 429) return { kind: "rate-limited" };
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const result = body?.result;
  if (response.status === 400 || result === "invalid_email") return { kind: "invalid_email" };
  if (response.status === 503 || result === "unavailable") return { kind: "unavailable" };
  if (!response.ok || !body) return { kind: "error" };
  if (result === "not_offered") return { kind: "not_offered" };
  const domain = domainOf(body.domain);
  if (!domain) return { kind: "error" };
  switch (result) {
    case "connected":
      return typeof body.organizationName === "string" && body.organizationName.trim()
        ? { kind: "connected", domain, organizationName: body.organizationName.trim() }
        : { kind: "error" };
    case "not_connected":
      return { kind: "not_connected", domain, connectUrl: connectLink(body.connectUrl) };
    case "personal":
    case "unsupported_cloud":
    case "not_found":
      return { kind: result, domain };
    default:
      return { kind: "error" };
  }
}

/** The provider's step that starts Microsoft's sign-in for this interaction, with the email as a hint. */
export function microsoftSignInPath(interactionId: string, email: string): string {
  return `/interaction/${encodeURIComponent(interactionId)}/microsoft?email=${encodeURIComponent(email)}`;
}

/** The fixed words under the field for an answer that keeps the person on the form; null for one that doesn't. */
export function companyFieldError(found: FoundCompany): string | null {
  switch (found.kind) {
    case "personal":
      return MESSAGES.personalEmail;
    case "not_found":
      return MESSAGES.companyNotFound(found.domain);
    case "unsupported_cloud":
      return MESSAGES.governmentCloud(found.domain);
    case "unavailable":
      return MESSAGES.microsoftUnavailable;
    case "invalid_email":
      return MESSAGES.workEmailInvalid;
    case "rate-limited":
      return MESSAGES.rateLimited;
    case "not_offered":
      return MESSAGES.companySignInNotOffered;
    case "error":
      return MESSAGES.signInFailed;
    case "connected":
    case "not_connected":
      return null;
  }
}
