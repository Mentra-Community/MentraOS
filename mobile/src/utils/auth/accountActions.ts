import type {ActiveDeployment} from "@/services/deployment/types"

/** Sign-in providers that keep the person's password and email, so Mentra can't change them. */
const EXTERNAL_PROVIDERS = new Set(["google", "apple", "microsoft-entra"])

/**
 * What Profile shows of the account. A workspace manages its people's accounts itself. A company sign-in on hosted
 * Mentra has no Mentra account behind it: its password and email belong to the company's Microsoft account and it has
 * no Mentra creation date. Its delete deletes its Mentra data, confirmed by a fresh Microsoft sign-in instead of an
 * emailed code (`companyAccountDeletion.ts`). The data export, which reads this phone, stays.
 */
export function profileAccountActions(deployment: ActiveDeployment, provider: string | null | undefined) {
  if (deployment.kind !== "consumer") {
    return {createdAt: false, changePassword: false, changeEmail: false, requestDataExport: false, deleteAccount: false}
  }
  const mentraAccount = !deployment.companySignIn
  const mentraCredentials = mentraAccount && !EXTERNAL_PROVIDERS.has(provider ?? "")
  return {
    createdAt: mentraAccount,
    changePassword: mentraCredentials,
    changeEmail: mentraCredentials,
    requestDataExport: true,
    deleteAccount: true,
  }
}
