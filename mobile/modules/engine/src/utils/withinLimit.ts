import {BgTimer} from "./timers"

/**
 * `work`'s own result, or a rejection with `error` once `limitMs` pass. What it was doing isn't cancelled:
 * `onLate` gets a result that comes after the limit, to undo it.
 */
export function withinLimit<T>(
  work: Promise<T>,
  limitMs: number,
  error: Error,
  onLate?: (late: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let expired = false
    const timer = BgTimer.setTimeout(() => {
      expired = true
      reject(error)
    }, limitMs)
    work.then(
      (value) => {
        if (expired) return onLate?.(value)
        BgTimer.clearTimeout(timer)
        resolve(value)
      },
      (failure) => {
        if (expired) return
        BgTimer.clearTimeout(timer)
        reject(failure)
      },
    )
  })
}
