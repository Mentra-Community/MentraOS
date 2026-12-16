/**
 * @fileoverview Camera: the managed-photo and managed-stream features, each a
 * REST request followed by awaiting the matching WebSocket push.
 *
 * Both flows are client-initiated REST on the runtime domain (any pod serves
 * them, no coupling to the audio session). The cloud is not in the image byte
 * path: it brokers a presigned upload and notifies the phone over the WebSocket
 * when capture completes. So each request here records a pending promise keyed by
 * `requestId` and resolves it when the matching push arrives, or rejects it on an
 * error push or a timeout.
 *
 * Only managed photo awaits a push (`photo.ready` / `photo.error`); managed
 * stream is fully answered by the REST response, so it just returns the
 * provisioned coordinates.
 *
 * See docs/issues/002-cloud-runtime/camera/spec.md and
 * docs/issues/004-cloud-client/design.md ("Camera").
 */
import type { HttpClient } from "../../http";
import { systemTimers, type CloudClientTimers } from "../../timers";
import type {
  CloudToClientMessage,
  StreamOptions,
  ManagedStream,
  StreamStatusResult,
} from "@mentra/cloud-protocol";

// The camera wire types are canonical in the protocol package (the cloud server
// uses the same ones); re-export them so a host gets them from this module.
export type {
  StreamOptions,
  ManagedStream,
  StreamStatusResult,
} from "@mentra/cloud-protocol";

const PHOTO_PATH = "/api/camera/photo";
const STREAM_PATH = "/api/camera/stream";

/** How long to wait for the completion push before failing a photo request. */
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_EARLY_PHOTO_COMPLETIONS = 64;

/** What `requestPhoto` resolves to once the cloud confirms the photo is ready. */
export interface PhotoResult {
  requestId: string;
  readUrl: string;
}

export interface CameraDeps {
  http: HttpClient;
  timers?: CloudClientTimers;
}

/**
 * A request that has been sent over REST and is waiting for its WebSocket push.
 *
 * Each caller waiting for the same photo shares the request's timeout.
 */
interface Pending<T> {
  waiters: Array<{ resolve: (value: T) => void; reject: (err: Error) => void }>;
  timer: unknown;
}

type PhotoCompletion =
  | { result: PhotoResult }
  | { error: Error };

export class Camera {
  private readonly http: HttpClient;
  private readonly timers: CloudClientTimers;

  /** In-flight photo requests, keyed by the `requestId` the cloud assigned. */
  private readonly pendingPhotos = new Map<string, Pending<PhotoResult>>();
  /** A capture can finish before the REST response reaches the caller. */
  private readonly earlyPhotoCompletions = new Map<
    string,
    { completion: PhotoCompletion; expiresAt: number }
  >();

  constructor(deps: CameraDeps) {
    this.http = deps.http;
    this.timers = deps.timers ?? systemTimers;
  }

  /**
   * Request a managed photo and resolve once the cloud pushes `photo.ready`.
   *
   * The POST returns immediately with the `requestId` and the presigned
   * `readUrl`; the actual capture happens out of band on the glasses, so we
   * wait for the `photo.ready` push (or reject on `photo.error` / timeout).
   * A push that reached this client before the REST response is consumed by
   * `awaitPhotoReady` using the returned request ID.
   */
  async requestPhoto(): Promise<PhotoResult> {
    const { requestId } = await this.startPhoto();
    return this.awaitPhotoReady(requestId);
  }

  /**
   * Step 1 of the managed-photo flow: presign and return the coordinates.
   * Hosts that act as the DEVICE side too (a phone driving glasses over BLE)
   * need the uploadUrl to deliver the captured bytes themselves before the
   * `photo.ready` push can fire; plain consumers can keep using
   * {@link requestPhoto}, which composes both steps.
   */
  async startPhoto(): Promise<{
    requestId: string;
    uploadUrl: string;
    readUrl: string;
  }> {
    return await this.http.post<{
      requestId: string;
      uploadUrl: string;
      readUrl: string;
    }>(PHOTO_PATH);
  }

  /** Step 2: resolve when the cloud pushes `photo.ready` for the request. */
  awaitPhotoReady(requestId: string): Promise<PhotoResult> {
    const early = this.earlyPhotoCompletions.get(requestId);
    this.earlyPhotoCompletions.delete(requestId);
    if (early && early.expiresAt > Date.now()) {
      const completion = early.completion;
      return "result" in completion
        ? Promise.resolve(completion.result)
        : Promise.reject(completion.error);
    }

    return new Promise<PhotoResult>((resolve, reject) => {
      const pending = this.pendingPhotos.get(requestId);
      if (pending) {
        pending.waiters.push({ resolve, reject });
        return;
      }

      const timer = this.timers.setTimeout(() => {
        const timedOut = this.takePending(requestId);
        const error = new Error(`Managed photo ${requestId} timed out`);
        for (const waiter of timedOut?.waiters ?? []) waiter.reject(error);
      }, REQUEST_TIMEOUT_MS);

      this.pendingPhotos.set(requestId, { waiters: [{ resolve, reject }], timer });
    });
  }

  /**
   * Provision a managed stream over REST.
   *
   * Unlike a photo, provisioning is fully answered by the REST response (ingest +
   * playback coordinates), so there is no push to await here. The client owns the
   * lifecycle from this point and polls/stops over REST.
   */
  async startStream(opts: StreamOptions): Promise<ManagedStream> {
    return await this.http.post<ManagedStream>(STREAM_PATH, opts);
  }

  /**
   * The provider's view of a managed stream's ingest: is the device's push
   * arriving? Clients poll this to surface what the far end of the pipe sees.
   */
  async streamStatus(streamId: string): Promise<StreamStatusResult> {
    return await this.http.get<StreamStatusResult>(
      `${STREAM_PATH}/${encodeURIComponent(streamId)}`,
    );
  }

  /**
   * Stop a managed stream by id. `DELETE /api/camera/stream/:id` is the
   * lifecycle end; the cloud tears down the provider stream.
   */
  async stopStream(streamId: string): Promise<void> {
    await this.http.delete<void>(`${STREAM_PATH}/${encodeURIComponent(streamId)}`);
  }

  /**
   * Route an inbound WebSocket push to the pending request it completes.
   *
   * Called for every cloud-to-client message; it only acts on photo pushes and
   * ignores everything else, so the runtime can hand it the whole message stream
   * without pre-filtering. Recent completions without a waiter are held briefly
   * so the caller can still receive them after the REST response.
   */
  handlePush(msg: CloudToClientMessage): void {
    // photo.ready / photo.error are in the validated message union, so the
    // discriminant narrows `msg.payload` to the typed camera payloads with no
    // cast. Any other message type is ignored here.
    if (msg.type === "photo.ready") {
      const { requestId, readUrl } = msg.payload;
      this.completePhoto(requestId, { result: { requestId, readUrl } });
      return;
    }

    if (msg.type === "photo.error") {
      const { requestId, reason } = msg.payload;
      this.completePhoto(requestId, {
        error: new Error(`Managed photo ${requestId} failed: ${reason}`),
      });
    }
  }

  private completePhoto(requestId: string, completion: PhotoCompletion): void {
    const pending = this.takePending(requestId);
    if (pending) {
      for (const waiter of pending.waiters) {
        if ("result" in completion) waiter.resolve(completion.result);
        else waiter.reject(completion.error);
      }
      return;
    }

    const now = Date.now();
    const known = this.earlyPhotoCompletions.get(requestId);
    if (known && known.expiresAt > now) return;
    this.earlyPhotoCompletions.delete(requestId);
    this.earlyPhotoCompletions.set(requestId, { completion, expiresAt: now + REQUEST_TIMEOUT_MS });
    if (this.earlyPhotoCompletions.size > MAX_EARLY_PHOTO_COMPLETIONS) {
      const oldest = this.earlyPhotoCompletions.keys().next();
      if (!oldest.done) this.earlyPhotoCompletions.delete(oldest.value);
    }
  }

  /**
   * Remove and return the pending entry for `requestId`, clearing its timeout.
   *
   * Pulling the entry out before settling guarantees a request settles exactly
   * once: a duplicate push for the same id finds nothing left to settle.
   */
  private takePending(requestId: string): Pending<PhotoResult> | undefined {
    const pending = this.pendingPhotos.get(requestId);
    if (!pending) return undefined;
    this.timers.clearTimeout(pending.timer);
    this.pendingPhotos.delete(requestId);
    return pending;
  }
}
