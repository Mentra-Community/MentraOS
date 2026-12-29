/**
 * The Mentra deployment each relay serves. A relay trusts one Core: its CLI sign-ins and its miniapp tokens.
 */
export interface RelayEnvironment {
  /** The relay's own host: the tunnels' addresses are `https://<host>/<tunnel>/`. */
  host: string
  /** The Core whose JWKS signs both tokens. */
  coreUrl: string
  /** The sign-in server that issues `mentra login`'s access tokens (their `iss`). */
  issuer: string
  /** `mentra login`'s client at that sign-in server (the tokens' `client_id`). */
  cliClientId: string
}

export const RELAY_ENVIRONMENTS: Record<string, RelayEnvironment> = {
  prod: {
    host: "mentra.run",
    coreUrl: "https://core.mentraglass.com",
    issuer: "https://account.mentraglass.com",
    cliClientId: "mentra-cli-prod",
  },
  staging: {
    host: "staging.mentra.run",
    coreUrl: "https://core.staging.us-west-2.mentraglass.com",
    issuer: "https://account.staging.mentraglass.com",
    cliClientId: "mentra-cli-staging",
  },
  dev: {
    host: "dev.mentra.run",
    coreUrl: "https://core.dev.us-west-2.mentraglass.com",
    issuer: "https://account.dev.mentraglass.com",
    cliClientId: "mentra-cli-dev",
  },
}

/** A tunnel's id: the first path segment of its address. */
export const TUNNEL_ID = /^[a-z2-7]{16}$/
