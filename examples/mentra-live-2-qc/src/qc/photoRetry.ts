import {errorDetail, msg, type CheckResult} from './checks';

/** An AE sequence failure is a transient camera callback, before any image is scored. */
export async function photoWithRetry(take: () => Promise<CheckResult>, signal: AbortSignal, wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))): Promise<CheckResult> {
  signal.throwIfAborted();
  try {
    return await take();
  } catch (error) {
    if (!(error instanceof Error) || !/\bAE sequence failed: 0\b/.test(error.message)) throw error;
    await wait(1500);
    signal.throwIfAborted();
    const second = await take();
    return {...second, detail: msg('{result} · second try after {reason}', {result: second.detail, reason: errorDetail(error)})};
  }
}
