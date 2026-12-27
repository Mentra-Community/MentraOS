/**
 * @fileoverview Runtime TTS API.
 *
 * The host owns the actual playback device (phone speaker / glasses audio
 * route), but the cloud-client owns the runtime endpoint, auth, and fast
 * validation. An MP3 source is returned only after the runtime confirms the
 * route exists and returns audio. A PCM source is returned at once: the
 * streaming player checks the status and content type of the response itself.
 */
import type { HttpClient } from "../../http";
import { systemTimers, type CloudClientTimers } from "../../timers";

const TTS_PATH = "/api/tts/speak";

/**
 * Audio encoding of the returned source. `mp3` (default) plays in a media
 * player. `pcm_24000` is raw signed 16-bit little-endian mono PCM at 24 kHz,
 * for hosts that stream it into a PCM player as it downloads.
 */
export type RuntimeTtsFormat = "mp3" | "pcm_24000";

/** The longest a line waits for a sign-in; then it is requested without one, and the runtime decides. */
const TOKEN_WAIT_MS = 3_000;

/** Content type of a `pcm_24000` source. */
const PCM_CONTENT_TYPE = "audio/pcm;encoding=s16le;rate=24000;channels=1";

export interface RuntimeTtsSpeakOptions {
  /** MP3 only: reuse a successful runtime readiness check for 30 seconds. */
  reusePreflight?: boolean;
  /**
   * Audio encoding to request. Default `mp3`. `pcm_24000` sends no readiness
   * check: its player must refuse a non-2xx or non-PCM response itself.
   */
  format?: RuntimeTtsFormat;
  voiceId?: string;
  voice_id?: string;
  modelId?: string;
  model_id?: string;
  voiceSettings?: Record<string, unknown>;
  voice_settings?: Record<string, unknown>;
}

export interface RuntimeTtsSpeechSource {
  audioUrl: string;
  contentType: string;
  source: "cloud";
  /** Send these with the request for `audioUrl`: the user's sign-in. Never log them. */
  headers?: Record<string, string>;
}

export interface TtsDeps {
  http: HttpClient;
  /** The runtime token the player sends with the audio request. */
  getToken?: (opts?: { forceRefresh?: boolean }) => Promise<string>;
  timers?: CloudClientTimers;
}

export class Tts {
  private readonly http: HttpClient;
  private readonly getToken?: (opts?: { forceRefresh?: boolean }) => Promise<string>;
  private readonly timers: CloudClientTimers;
  private ready?: { endpoint: string; contentType: string; expiresAt: number };

  constructor(deps: TtsDeps) {
    this.http = deps.http;
    this.getToken = deps.getToken;
    this.timers = deps.timers ?? systemTimers;
  }

  /**
   * Prepare cloud TTS for host playback.
   *
   * This intentionally returns an audio source rather than playing audio itself:
   * React Native and Node hosts have different playback devices. The important
   * boundary is that callers do not construct runtime URLs or discover 404s via
   * a media player timeout.
   */
  async speak(text: string, options: RuntimeTtsSpeakOptions = {}): Promise<RuntimeTtsSpeechSource> {
    if (!text.trim()) {
      throw new Error("runtime.tts.speak requires text");
    }

    const format = options.format ?? "mp3";
    const path = this.buildTtsPath(text, options);
    // A streaming PCM player opens the URL itself and fails at once on an HTTP
    // error or a compressed body, so a readiness check would only add a round
    // trip before every line.
    if (format === "pcm_24000") {
      return {
        audioUrl: this.http.url(path),
        contentType: PCM_CONTENT_TYPE,
        source: "cloud",
        ...(await this.signIn()),
      };
    }

    const endpoint = this.http.url(TTS_PATH);
    let contentType: string;
    const ready = this.ready;
    if (options.reusePreflight && ready?.endpoint === endpoint && ready.expiresAt > Date.now()) {
      contentType = ready.contentType;
    } else {
      const res = await this.http.head(path, { idempotent: true });
      contentType = res.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().startsWith("audio/")) {
        throw new Error(`Runtime TTS returned non-audio content-type: ${contentType || "missing"}`);
      }
      if (options.reusePreflight) this.ready = { endpoint, contentType, expiresAt: Date.now() + 30_000 };
    }

    return {
      audioUrl: this.http.url(path),
      contentType,
      source: "cloud",
      ...(await this.signIn()),
    };
  }

  /** After the runtime refused the sign-in: fetch a new token, so that the next line is sent with it. */
  async renewSignIn(): Promise<void> {
    await this.getToken?.({ forceRefresh: true }).catch(() => undefined);
  }

  /** The user's sign-in as request headers, or nothing when no token comes in time. */
  private async signIn(): Promise<{ headers?: Record<string, string> }> {
    if (!this.getToken) return {};
    let timer: unknown;
    const tooLate = new Promise<undefined>((resolve) => {
      timer = this.timers.setTimeout(() => resolve(undefined), TOKEN_WAIT_MS);
    });
    try {
      const token = await Promise.race([this.getToken(), tooLate]);
      return token ? { headers: { Authorization: `Bearer ${token}` } } : {};
    } catch {
      return {};
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  private buildTtsPath(text: string, options: RuntimeTtsSpeakOptions): string {
    const query = new URLSearchParams();
    query.set("text", text);

    const voiceId = options.voiceId ?? options.voice_id;
    if (voiceId) query.set("voice_id", voiceId);

    const modelId = options.modelId ?? options.model_id;
    if (modelId) query.set("model_id", modelId);

    const voiceSettings = options.voiceSettings ?? options.voice_settings;
    if (voiceSettings) query.set("voice_settings", JSON.stringify(voiceSettings));

    // MP3 is the runtime default; leave its URL unchanged for older runtimes.
    if (options.format && options.format !== "mp3") query.set("format", options.format);

    return `${TTS_PATH}?${query.toString()}`;
  }
}
