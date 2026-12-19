import {microsoftSource} from "@/services/deployment/authSources"
import {createOfficialManifest} from "@/services/deployment/officialManifest"
import type {ActiveDeployment, WorkspaceDeployment} from "@/services/deployment/types"
import type {DeploymentAuthProvider} from "./DeploymentAuthProvider"
import {MicrosoftEntraDeploymentAuthProvider} from "./MicrosoftEntraDeploymentAuthProvider"

// One provider per deployment, so a sign-out started outside AuthContext (a
// Core URL switch) reaches the listener AuthContext registered on it.
const providers = new WeakMap<WorkspaceDeployment, DeploymentAuthProvider>()
let companyProvider: DeploymentAuthProvider | null = null

export function createDeploymentAuthProvider(deployment: WorkspaceDeployment): DeploymentAuthProvider {
  const existing = providers.get(deployment)
  if (existing) return existing
  const provider = newProvider(deployment)
  providers.set(deployment, provider)
  return provider
}

/**
 * Company sign-in on hosted Mentra: the official manifest's Microsoft source, Mentra's multitenant app. One
 * instance for the app's lifetime, whatever consumer deployment object is active, so AuthContext, Engine and sign-out
 * share its listeners.
 */
export function companySignInProvider(): DeploymentAuthProvider {
  if (companyProvider) return companyProvider
  const manifest = createOfficialManifest()
  if (!microsoftSource(manifest)) throw new Error("This Mentra App build has no company sign-in")
  companyProvider = new MicrosoftEntraDeploymentAuthProvider({manifest})
  return companyProvider
}

/**
 * The Microsoft sign-in the active deployment is signed in with: a workspace's own, or hosted Mentra's company
 * sign-in. Null for a Mentra account, which `mentraAuth` signs in.
 */
export function microsoftSignInProvider(deployment: ActiveDeployment): DeploymentAuthProvider | null {
  if (deployment.kind === "workspace") return createDeploymentAuthProvider(deployment)
  return deployment.companySignIn ? companySignInProvider() : null
}

function newProvider(deployment: WorkspaceDeployment): DeploymentAuthProvider {
  if (microsoftSource(deployment.manifest)) return new MicrosoftEntraDeploymentAuthProvider(deployment)
  throw new Error("mentra-account workspace auth is not supported in deployment schema v1")
}
