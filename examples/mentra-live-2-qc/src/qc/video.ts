import {errorDetail, msg, type CheckResult} from './checks';

/** The SDK's video calls the Video row uses. */
export type VideoSdk = {
  startVideoRecording(requestId: string, save: boolean, sound: boolean): Promise<unknown>;
  stopVideoRecording(requestId: string): Promise<unknown>;
};

const RECORD_MS = 5_000;
/** Before the second try: long enough for a camera still busy after the photo, or a link that blinked, to come back. */
const RETRY_AFTER_MS = 3_000;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * A 5 s video, saved on the glasses for the gallery step. A start the glasses refuse is tried once more, as a worker
 * would: two factory units refused the start right after the photo and nothing else was wrong with them. The row still
 * says the first try failed, and why, so a unit that only passes on its second try shows it.
 */
export async function recordTestVideo(sdk: VideoSdk, wait: (ms: number) => Promise<unknown> = sleep, signal?: AbortSignal, beforeStart?: () => void): Promise<CheckResult> {
  const first = `qc-video-${Date.now()}`;
  let requestId = first;
  let firstFailure: CheckResult['detail'] | undefined;
  signal?.throwIfAborted();
  beforeStart?.();
  try {
    await sdk.startVideoRecording(first, true, true);
  } catch (error) {
    firstFailure = errorDetail(error);
    // A start that timed out on the phone may still begin on the glasses: stop it, or the retry finds it recording.
    await sdk.stopVideoRecording(first).catch(() => undefined);
    signal?.throwIfAborted();
    await wait(RETRY_AFTER_MS);
    signal?.throwIfAborted();
    beforeStart?.();
    requestId = `${first}-retry`;
    try {
      await sdk.startVideoRecording(requestId, true, true);
    } catch (retryError) {
      await sdk.stopVideoRecording(requestId).catch(() => undefined);
      throw retryError;
    }
  }
  if (!signal?.aborted) await wait(RECORD_MS);
  await sdk.stopVideoRecording(requestId);
  return {pass: true, detail: firstFailure ? msg('5 s, on the second try. First try: {reason}', {reason: firstFailure}) : msg('5 s')};
}
