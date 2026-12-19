import type {AcsMeetingCredential} from "@mentra/cloud-client"
import type {CreatedMeeting, MeetingConfiguration, MeetingCreateOptions, MeetingIdentity} from "@mentra/miniapp"

export type {MeetingIdentity} from "@mentra/miniapp"

import {getAuth, getConfigValues, isFeatureEnabled} from "../runtime/bootstrap"
import {cloudClientService} from "./CloudClientService"

/**
 * Runtime mints the meeting credential in a private workspace, and wherever the host has the person's Teams token (a
 * company sign-in on hosted Mentra): then they join and call as their own Teams user. A Mentra account joins with the
 * miniapp's guest credential. Creation stays with the miniapp outside a private workspace.
 */
export function meetingConfiguration(): MeetingConfiguration {
  const privateMeetings = getConfigValues().privateMeetings === true
  const teamsIdentity = typeof getAuth()?.getTeamsToken === "function"
  return {
    enabled: isFeatureEnabled("nativeMeetings"),
    credentialSource: privateMeetings || teamsIdentity ? "runtime" : "miniapp",
    externalBackendAllowed: !privateMeetings,
    managedStreams: isFeatureEnabled("managedStreams"),
    creationSource: privateMeetings ? "runtime" : "miniapp",
  }
}

/** Reuses Runtime's license decision, returning only public identity metadata. */
export async function meetingIdentity(): Promise<MeetingIdentity> {
  const config = meetingConfiguration()
  if (!config.enabled) throw new Error("Native meetings are disabled by this deployment")
  if (config.credentialSource === "miniapp") return {identityMode: "guest", guestReason: "legacy-credential"}
  const auth = getAuth()
  const deployment = getConfigValues()
  const account = await auth?.getMeetingAccount?.()
  if (auth !== getAuth() || deployment !== getConfigValues())
    throw new Error("Deployment changed while checking the meeting identity")
  const {identityMode, guestReason} = await meetingCredential()
  if (auth !== getAuth() || deployment !== getConfigValues())
    throw new Error("Deployment changed while checking the meeting identity")
  return {
    identityMode,
    ...(guestReason ? {guestReason} : {}),
    ...(account ? {account: {displayName: account.displayName, email: account.email}} : {}),
  }
}

export async function createMeeting(options: MeetingCreateOptions): Promise<CreatedMeeting> {
  assertRuntimeCreation()
  if (
    options.provider !== "acs-teams" ||
    (options.subject !== undefined &&
      (typeof options.subject !== "string" || !options.subject.trim() || options.subject.trim().length > 120)) ||
    (options.durationMinutes !== undefined &&
      (!Number.isInteger(options.durationMinutes) || options.durationMinutes < 1 || options.durationMinutes > 1440))
  ) {
    throw new Error("Invalid meeting creation options")
  }
  const auth = getAuth()
  const deployment = getConfigValues()
  const assertCurrent = () => {
    if (auth !== getAuth() || deployment !== getConfigValues())
      throw new Error("Deployment changed while creating the meeting")
  }
  const teamsToken = auth?.getTeamsToken ? await auth.getTeamsToken() : undefined
  assertCurrent()
  const result = await cloudClientService.createTeamsMeeting(
    {subject: options.subject, durationMinutes: options.durationMinutes},
    teamsToken,
  )
  assertCurrent()
  return result
}

export async function retireMeeting(meetingRef: string): Promise<void> {
  assertRuntimeCreation()
  if (typeof meetingRef !== "string" || !meetingRef || meetingRef.length > 8192)
    throw new Error("Invalid meeting ownership reference")
  const deployment = getConfigValues()
  await cloudClientService.retireTeamsMeeting(meetingRef)
  if (deployment !== getConfigValues()) throw new Error("Deployment changed while retiring the meeting")
}

function assertRuntimeCreation(): void {
  const config = meetingConfiguration()
  if (!config.enabled) throw new Error("Native meetings are disabled by this deployment")
  if (config.creationSource !== "runtime") throw new Error("This deployment uses miniapp-owned meeting creation")
}

export async function meetingCredential(
  legacyToken?: string,
): Promise<Omit<AcsMeetingCredential, "guestReason"> & MeetingIdentity> {
  const config = meetingConfiguration()
  if (!config.enabled) throw new Error("Native meetings are disabled by this deployment")
  if (config.credentialSource === "miniapp") {
    if (!legacyToken?.trim()) throw new Error("This deployment requires a miniapp-supplied meeting credential")
    return {token: legacyToken, expiresOn: "", identityMode: "guest", guestReason: "legacy-credential"}
  }
  const auth = getAuth()
  const deployment = getConfigValues()
  const assertCurrentDeployment = () => {
    if (auth !== getAuth() || deployment !== getConfigValues()) {
      throw new Error("Deployment changed while obtaining meeting credentials")
    }
  }
  // No identity is different from a failed identity acquisition. Consent, expiry and network
  // errors must propagate; only the Runtime can establish that a Teams license is absent.
  const teamsToken = auth?.getTeamsToken ? await auth.getTeamsToken() : undefined
  // The acquisition can outlive a workspace switch. Check before a request can forward
  // its subject token to the current client, as well as before accepting the response.
  assertCurrentDeployment()
  const value = await cloudClientService.getMeetingCredential(teamsToken)
  assertCurrentDeployment()
  return {
    ...value,
    ...(value.identityMode === "guest" ? {guestReason: value.guestReason ?? "no-entra-identity"} : {}),
  }
}
