/**
 * Gallery sync transfer rules.
 *
 * 1. Transfer order is by size, smallest first: a sync that gets interrupted has already
 *    brought over as many items as it could. Transfer order is only about moving bytes; the
 *    gallery always lists items by capture time, whatever order they arrive in.
 * 2. Every item is saved and listed in the gallery the moment its bytes are complete, before
 *    the next transfer starts, so an interrupted sync keeps everything that already arrived.
 */

export interface TransferableCapture {
  capture_id: string
  timestamp: number
  total_size: number
}

/** A size or time the glasses did not report sorts after every known one. */
function known(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  return Number.isFinite(n) && n >= 0 ? n : Number.POSITIVE_INFINITY
}

function compareKnown(a: number, b: number): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/** Captures in transfer order: size ascending, then capture time ascending, then id. */
export function orderCapturesForTransfer<T extends TransferableCapture>(captures: readonly T[]): T[] {
  return [...captures].sort(
    (a, b) =>
      compareKnown(known(a.total_size), known(b.total_size)) ||
      compareKnown(known(a.timestamp), known(b.timestamp)) ||
      a.capture_id.localeCompare(b.capture_id),
  )
}

/** Old-firmware flat files in transfer order: size ascending, then modified time, then name. */
export function orderFilesForTransfer<T extends {name: string; size: number; modified: number | string}>(
  files: readonly T[],
): T[] {
  return [...files].sort(
    (a, b) =>
      compareKnown(known(a.size), known(b.size)) ||
      compareKnown(known(a.modified), known(b.modified)) ||
      a.name.localeCompare(b.name),
  )
}

/** Gallery display order: capture time, newest first. Independent of transfer order. */
export function orderForGallery<T extends {modified: number | string}>(items: readonly T[]): T[] {
  const time = (value: number | string) =>
    typeof value === "string" && !/^\d+$/.test(value) ? new Date(value).getTime() || 0 : Number(value) || 0
  return [...items].sort((a, b) => time(b.modified) - time(a.modified))
}

export interface CaptureTransferSteps<C, R> {
  /** Called before each transfer starts; returning false stops the run (e.g. aborted). */
  before(capture: C, index: number): Promise<boolean>
  /** Moves the capture's bytes to their final location on disk. */
  download(capture: C, index: number): Promise<R>
  /** Lists the arrived capture in the gallery. Runs before the next transfer starts. */
  persist(capture: C, result: R, index: number): Promise<void>
  /** Follow-up work that must not hold up the next transfer (post-processing, export). */
  after(capture: C, result: R, index: number): void
  /** A failure of this capture alone; the run continues with the next one. */
  onFailure(capture: C, error: unknown, index: number): void
  /** True when the whole run was stopped (cancel, teardown): stop without recording failures. */
  isAborted(): boolean
}

export type CaptureTransferOutcome = "completed" | "aborted"

/**
 * Runs transfers one at a time in the given order. Each capture is persisted before the next
 * starts. "Sync cancelled" (and an abort) end the run; any other error fails only that capture.
 */
export async function runCaptureTransfers<C, R>(
  captures: readonly C[],
  steps: CaptureTransferSteps<C, R>,
): Promise<CaptureTransferOutcome> {
  for (let i = 0; i < captures.length; i++) {
    const capture = captures[i]
    if (steps.isAborted()) throw new Error("Sync cancelled")
    if (!(await steps.before(capture, i))) return "aborted"
    try {
      const result = await steps.download(capture, i)
      // Bytes that are complete are kept even if the run was stopped in the meantime.
      await steps.persist(capture, result, i)
      if (steps.isAborted()) return "aborted"
      steps.after(capture, result, i)
    } catch (error) {
      if (steps.isAborted()) return "aborted"
      if (error instanceof Error && error.message === "Sync cancelled") throw error
      steps.onFailure(capture, error, i)
    }
  }
  return "completed"
}
