/**
 * The parts of a glasses update (system, glasses app, BES) as the progress screen lists them, and
 * the whole update's percent they make: derived from the progress the update already reports.
 */
import type {OtaStatus} from "@mentra/bluetooth-sdk"

import type {OtaArtifactDownloadProgress} from "./OtaArtifactDownloader"
import {PHONE_ASG_SESSION_ID} from "./live2AsgUpdate"
import {PHONE_BES_SESSION_ID} from "./phoneBesSession"

/** One part of the update the progress screen lists: the system, the glasses app or the BES. */
export type OtaInstallPart = {
  kind: "apk" | "mtk" | "bes"
  state: "waiting" | "active" | "done" | "failed"
  /** What an active part is doing: the phone getting it ready, a transfer, or its install. */
  phase: "prepare" | "download" | "install" | null
  /** An active part's own percent; null when it reports none (an app install, getting ready). */
  percent: number | null
  /** While the phone downloads this part's package: the bytes it has and the package's size. */
  phoneDownload?: {bytesWritten: number; contentLength: number}
}

/** The order the glasses run their steps in, one at a time (Mentra Live). */
export const PART_ORDER = ["apk", "mtk", "bes"] as const

function waitingPart(kind: OtaInstallPart["kind"]): OtaInstallPart {
  return {kind, state: "waiting", phase: null, percent: null}
}

export function settledPart(kind: OtaInstallPart["kind"], state: "done" | "failed"): OtaInstallPart {
  return {kind, state, phase: null, percent: null}
}

/**
 * A part underway. Its percent counts its whole work, the transfer as the first half and the
 * install as the second, so it never falls back when the install starts: the phone's own steps
 * report it so in overallPercent; the glasses' report each phase from 0 in stepPercent.
 */
function activePart(status: OtaStatus, simulatedInstallPercent: number | null = null): OtaInstallPart {
  const phoneRun = status.sessionId === PHONE_ASG_SESSION_ID || status.sessionId === PHONE_BES_SESSION_ID
  const step = Math.max(status.stepPercent ?? 0, status.phase === "install" ? (simulatedInstallPercent ?? 0) : 0)
  const percent = phoneRun
    ? (status.overallPercent ?? 0)
    : status.stepType === "apk" && status.phase === "install"
      ? null
      : status.phase === "download"
        ? Math.floor(step / 2)
        : 50 + Math.floor(step / 2)
  return {
    kind: status.stepType,
    state: "active",
    phase: status.phase,
    percent: percent === null ? null : Math.max(0, Math.min(99, Math.round(percent))),
  }
}

/**
 * Every part an update touches, listed from the start: `parts` underway in this pass, then
 * those planned for it (`updates`) or for an earlier pass of the same approved update
 * (`chainPlanned`). A planned part this pass no longer offers was done by an earlier one.
 */
export function plannedInstallParts(
  parts: readonly OtaInstallPart[],
  updates: readonly string[],
  chainPlanned: readonly string[],
  order: readonly OtaInstallPart["kind"][],
): OtaInstallPart[] {
  return order.flatMap((kind) => {
    const part = parts.find((candidate) => candidate.kind === kind)
    if (part) return [part]
    if (updates.includes(kind)) return [waitingPart(kind)]
    return chainPlanned.includes(kind) ? [settledPart(kind, "done")] : []
  })
}

/**
 * The whole update's percent: each part's share of the work on the glasses, done or not. The
 * phone getting a part ready counts as none of it. Below 100 until the update completes, which
 * only the glasses' reported versions decide.
 */
export function installPartsPercent(parts: readonly OtaInstallPart[]): number {
  if (parts.length === 0) return 0
  const total = parts.reduce(
    (sum, part) =>
      sum +
      (part.state === "done"
        ? 100
        : part.state === "active" && part.phase !== "prepare"
          ? (part.percent ?? (part.phase === "install" ? 50 : 0))
          : 0),
    0,
  )
  return Math.min(99, Math.floor(total / parts.length))
}

/**
 * The parts of a sequential update, from what the glasses already report: the planned
 * `updates`, run in the glasses' order (app, system, BES), and the step `status` is on.
 */
export function sequentialInstallParts(
  updates: readonly string[],
  status: OtaStatus | null,
  simulatedInstallPercent: number | null = null,
): OtaInstallPart[] {
  const current = status && status.status !== "idle" ? status : null
  const kinds = PART_ORDER.filter((kind) => updates.includes(kind) || current?.stepType === kind)
  const at = current ? kinds.indexOf(current.stepType) : -1
  return kinds.map((kind, index) => {
    if (!current || index > at) return waitingPart(kind)
    // A BES's burn ends before it restarts and the glasses report its version.
    if (current.status === "step_complete" && kind === "bes") {
      return {kind, state: "active", phase: "install", percent: null}
    }
    if (index < at || current.status === "complete" || current.status === "step_complete") {
      return settledPart(kind, "done")
    }
    if (current.status === "failed") return settledPart(kind, "failed")
    return activePart(current, kind === "mtk" ? simulatedInstallPercent : null)
  })
}

function preparingPart(kind: OtaInstallPart["kind"], download: OtaArtifactDownloadProgress | null): OtaInstallPart {
  const prepare = {kind, state: "active" as const, phase: "prepare" as const}
  if (!download || download.kind !== kind || download.contentLength <= 0) return {...prepare, percent: null}
  return {
    ...prepare,
    percent: Math.max(0, Math.min(99, Math.floor((download.bytesWritten / download.contentLength) * 100))),
    phoneDownload: {bytesWritten: download.bytesWritten, contentLength: download.contentLength},
  }
}

/**
 * Mentra Live 2's legs, which run at the same time: the system or app beside the BES. Before
 * the glasses start the system or app, the phone is getting it ready (`preparing`). While the
 * phone downloads that part's package (`download`), its row shows the download's own progress;
 * otherwise it shows none. Only the glasses' progress counts in the overall percent, so that
 * does not go back when the transfer to the glasses starts.
 */
export function parallelInstallParts(
  legs: {
    /** The system's or app's own progress, once the glasses start it. */
    asg: OtaStatus | null
    asgType: "mtk" | "apk"
    /** The BES's own progress, or null before it starts. */
    bes: OtaStatus | null
    /** The glasses report the BES this update installs. */
    besDone: boolean
    hasBes: boolean
    /** The leg whose failure ended the update. */
    failedLeg: "asg" | "bes" | null
  },
  preparing: boolean,
  download: OtaArtifactDownloadProgress | null = null,
): OtaInstallPart[] {
  const asg =
    legs.failedLeg === "asg"
      ? settledPart(legs.asgType, "failed")
      : legs.asg?.status === "complete"
        ? settledPart(legs.asgType, "done")
        : legs.asg
          ? activePart(legs.asg)
          : preparing
            ? preparingPart(legs.asgType, download)
            : waitingPart(legs.asgType)
  // A failed leg stops the other, which a retry runs again.
  const stopped = (part: OtaInstallPart) => (legs.failedLeg && part.state === "active" ? waitingPart(part.kind) : part)
  if (!legs.hasBes) return [asg]
  // The BES burn ends before it restarts; it is done once the glasses report its version.
  const bes =
    legs.failedLeg === "bes"
      ? settledPart("bes", "failed")
      : legs.besDone
        ? settledPart("bes", "done")
        : legs.bes
          ? activePart(legs.bes)
          : waitingPart("bes")
  return [stopped(asg), stopped(bes)]
}
