import type {DeploymentManifest, MicrosoftEntraAuthConfig} from "./types"

/** The deployment's Microsoft sign-in source, if it lists one. */
export function microsoftSource(manifest: Pick<DeploymentManifest, "auth">): MicrosoftEntraAuthConfig | null {
  return manifest.auth.find((source): source is MicrosoftEntraAuthConfig => source.mode === "microsoft-entra") ?? null
}

/** Whether the deployment offers Mentra accounts (email, Google, Apple). */
export function offersMentraAccount(manifest: Pick<DeploymentManifest, "auth">): boolean {
  return manifest.auth.some((source) => source.mode === "mentra-account")
}
