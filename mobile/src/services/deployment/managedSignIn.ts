import EntraAuth, {type ManagedSignInConfiguration} from "@mentra/entra-auth"

export type {ManagedSignInConfiguration}

interface ManagedSignInSource {
  getManagedSignInConfiguration(): Promise<ManagedSignInConfiguration>
}

/** Where a managed phone's sign-in opens, from its company's configuration. */
export type ManagedSignInStart =
  | {kind: "none"}
  /** The configured work email or organization address, which the company screen continues with at once. */
  | {kind: "company"; address: string}

/**
 * The managed app configuration for sign-in, narrowed: only non-empty strings and a real boolean count, so a
 * misconfigured key is ignored rather than trusted. Empty when the build or the platform has none.
 */
export async function readManagedSignInConfiguration(
  source: ManagedSignInSource | null = EntraAuth,
): Promise<ManagedSignInConfiguration> {
  if (!source) return {}
  let raw: unknown
  try {
    raw = await source.getManagedSignInConfiguration()
  } catch (error) {
    console.warn("Managed sign-in configuration could not be read", error)
    return {}
  }
  if (!raw || typeof raw !== "object") return {}
  const value = raw as Record<string, unknown>
  const text = (key: string) => {
    const field = value[key]
    return typeof field === "string" && field.trim() ? field.trim() : undefined
  }
  const workEmail = text("workEmail")
  const organizationAddress = text("organizationAddress")
  return {
    ...(workEmail ? {workEmail} : {}),
    ...(organizationAddress ? {organizationAddress} : {}),
    ...(typeof value.hidePersonalSignIn === "boolean" ? {hidePersonalSignIn: value.hidePersonalSignIn} : {}),
  }
}

/**
 * A managed phone skips the company screen's typing: the organization address opens that Private Cloud (it is also
 * how an air-gapped site finds its server, so it wins), else the work email finds the company as if typed. With
 * neither, it's hosted Mentra's first screen.
 */
export function managedSignInStart(configuration: ManagedSignInConfiguration): ManagedSignInStart {
  if (configuration.organizationAddress) return {kind: "company", address: configuration.organizationAddress}
  if (configuration.workEmail) return {kind: "company", address: configuration.workEmail}
  return {kind: "none"}
}
