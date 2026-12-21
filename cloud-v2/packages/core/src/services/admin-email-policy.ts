/** Shared by admin authorization and incident categorization. Read at use time. */
export function getAdminEmailAllowlist() {
  return {
    emails: parseList(process.env.CLOUD_CORE_ADMIN_EMAILS),
    domains: parseList(process.env.CLOUD_CORE_ADMIN_EMAIL_DOMAINS).map(domain => domain.replace(/^@/, "")),
  };
}

export function isAdminEmail(email: string, allowlist = getAdminEmailAllowlist()): boolean {
  const normalized = email.trim().toLowerCase();
  const [local, domain, ...extra] = normalized.split("@");
  if (!local || !domain || extra.length || /\s/.test(normalized)) return false;
  const plus = local.indexOf("+");
  // Only the submitted address loses its tag. An explicitly allowlisted tagged
  // address must not grant access to its base mailbox or sibling tags.
  const base = plus > 0 && plus < local.length - 1 ? `${local.slice(0, plus)}@${domain}` : normalized;
  return allowlist.emails.includes(normalized)
    || allowlist.emails.includes(base)
    || allowlist.domains.includes(domain);
}

function parseList(value: string | undefined): string[] {
  return (value ?? "").split(",").map(part => part.trim().toLowerCase()).filter(Boolean);
}

/** Core's tenant for the people of a company's Microsoft directory: `entra:<tid>` (`microsoftTenantId`). */
const COMPANY_DIRECTORY_TENANT_PREFIX = "entra:";

/**
 * Whether a person is an Organization Admin, Mentra's own staff admin: an email
 * the sign-in source verified, on the allowlist, of an account that is not a
 * company directory's. Evaluated on every request, so an allowlist change
 * applies on the next one. An unverified allowlisted email is not an
 * Organization Admin: claiming an address is not enough.
 *
 * A person who signed in with a company's Microsoft directory, the account
 * `(entra:<tid>, oid)`, never is, whatever their email and whichever the
 * directory, Mentra's own included: Microsoft calls an email verified when its
 * domain is verified in that directory, which the directory's own admins
 * decide. So staff admin comes only from Core's other sign-ins (the Mentra
 * account's Google and email sign-ins, or a Private Cloud's own provider).
 * Their roles inside a workspace (Owner, Admin, Member) are unaffected.
 *
 * `tenantId` is the account's tenant, or null for a record no account is
 * behind (a converted legacy admin key's address).
 */
export function isOrganizationAdminEmail(trusted: {tenantId: string | null; email: string | null; verified: boolean}): boolean {
  if (trusted.tenantId?.startsWith(COMPANY_DIRECTORY_TENANT_PREFIX)) return false;
  return trusted.verified && trusted.email !== null && isAdminEmail(trusted.email);
}
