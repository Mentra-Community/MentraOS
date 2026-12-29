import type {IdentitySnapshot} from "./PairingIdentity"
import {isMentraLive} from "../types"

/** Pairing identity, not Phone Mode's logical connection, determines device evidence. */
export function requiredDeviceReportLogSources(identity: IdentitySnapshot) {
  return identity.kind === "paired" && isMentraLive(identity.model)
    ? (["phone", "glasses", "glasses_firmware"] as const)
    : (["phone"] as const)
}
