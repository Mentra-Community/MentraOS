/**
 * Whether this deployment goes without trusted issuers. A Private Cloud, whose own provider is in
 * `CLOUD_CORE_OIDC_PROVIDERS`, has them. Hosted Core (`CLOUD_CORE_SUPABASE_ISSUER`, see
 * `signin/config.ts`) doesn't: companies connect Microsoft there (`services/microsoft`).
 */
export function trustedIssuersClosed(): boolean {
  return Boolean(process.env.CLOUD_CORE_SUPABASE_ISSUER?.trim());
}
