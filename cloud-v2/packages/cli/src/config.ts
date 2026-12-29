/**
 * @fileoverview What the CLI talks to. Every command that talks to a Core names
 * it: `--env prod|staging|dev` for one of Mentra's, or `--core-url <url>` for a
 * Mentra Private Cloud or a local Core. There is no default and nothing is
 * remembered, so a command does exactly what its arguments say.
 *
 * `MENTRA_CLI_OIDC_ISSUER` and `MENTRA_CLI_CLIENT_ID` name the sign-in server
 * and CLI client, when both are set. Otherwise the CLI asks Core
 * (`/api/cli/config`).
 */

/** Mentra's Cores, and the dev relay through which `mentra dev` reaches a phone of that environment from any network. */
export const ENVIRONMENTS = {
  prod: {coreUrl: "https://core.mentraglass.com", devRelay: "https://mentra.run"},
  staging: {coreUrl: "https://core.staging.us-west-2.mentraglass.com", devRelay: "https://staging.mentra.run"},
  dev: {coreUrl: "https://core.dev.us-west-2.mentraglass.com", devRelay: "https://dev.mentra.run"},
} as const

export type MentraEnv = keyof typeof ENVIRONMENTS
export const ENV_NAMES = Object.keys(ENVIRONMENTS) as MentraEnv[]

/** A command's choice of Core, from its `--env` and `--core-url` options. */
export interface CoreChoice {
  env?: string
  coreUrl?: string
}

export interface CliConfig {
  /** The Core every request goes to. */
  coreUrl: string
  /** The environment's name (`staging`), or the Core's URL. */
  name: string
  /** How the command named it: `--env staging` or `--core-url <url>`, for the commands the CLI tells you to run. */
  coreArgs: string
  /** The Core's dev relay; null for a Private Cloud or a local Core. */
  devRelay: string | null
  /** `MENTRA_CLI_OIDC_ISSUER`, or "" to ask Core. */
  oidcIssuer: string
  /** `MENTRA_CLI_CLIENT_ID`, or "" to ask Core. */
  cliClientId: string
}

export const CHOOSE_CORE =
  "Choose the environment: --env prod (the Mentra App everyone uses), --env staging or --env dev. " +
  "For a Mentra Private Cloud or a local Core, give --core-url <url> instead."

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])

function setting(value: string | undefined): string {
  return (value ?? "").trim()
}

export function getConfig(choice: CoreChoice): CliConfig {
  const env = setting(choice.env)
  const url = setting(choice.coreUrl)
  if (env && url) throw new Error("Give --env or --core-url, not both.")
  if (!env && !url) throw new Error(CHOOSE_CORE)
  if (env && !Object.hasOwn(ENVIRONMENTS, env)) throw new Error(`Unknown environment "${env}". ${CHOOSE_CORE}`)
  const coreUrl = env ? ENVIRONMENTS[env as MentraEnv].coreUrl : normalizeUrl(url, "--core-url")
  return {
    coreUrl,
    name: env || coreUrl,
    coreArgs: env ? `--env ${env}` : `--core-url ${coreUrl}`,
    devRelay: Object.values(ENVIRONMENTS).find(each => each.coreUrl === coreUrl)?.devRelay ?? null,
    oidcIssuer: setting(process.env.MENTRA_CLI_OIDC_ISSUER),
    cliClientId: setting(process.env.MENTRA_CLI_CLIENT_ID),
  }
}

/** Whether `url` is plain HTTP to this machine, the only place the CLI sends tokens without TLS. */
export function isLoopbackHttp(url: URL): boolean {
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)
}

/**
 * `value` as an origin with an optional path, no trailing slash, query or
 * fragment. HTTPS, or plain HTTP to a loopback address (local development).
 */
export function normalizeUrl(value: string, label = "URL"): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${label} is not a URL: ${value}`)
  }
  if (url.username || url.password || (url.protocol !== "https:" && !isLoopbackHttp(url))) {
    throw new Error(`${label} must be an HTTPS URL without credentials (plain HTTP only on 127.0.0.1, localhost or [::1])`)
  }
  url.pathname = url.pathname.replace(/\/+$/, "")
  url.search = ""
  url.hash = ""
  return url.toString().replace(/\/$/, "")
}
