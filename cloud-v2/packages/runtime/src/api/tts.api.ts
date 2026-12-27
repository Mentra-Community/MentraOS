/**
 * @fileoverview TTS service REST routes (Hono). Mounted at `/api/tts`.
 */
import { Hono, type Context } from "hono";
import { createLogger } from "@mentra/cloud-shared";
import {
  DEFAULT_TTS_AUDIO_FORMAT,
  isTtsAudioFormat,
  ttsService,
  type TtsAudioFormat,
} from "../services/tts/tts.service";
import {
  fitsSpeechChars,
  hasSignedInCheck,
  noteSignedInCheck,
  secondsUntilNextDay,
  speechCallerAddress,
  speechSettings,
  spendSpeechChars,
  type SpeechCaller,
} from "../services/tts/speech-limits";
import { authenticateRuntimeRequest } from "./runtime-auth";

const logger = createLogger("tts").child({ service: "tts.api" });

export const ttsApi = new Hono();

type SpeakRequest =
  | {
      ok: true;
      text: string;
      voiceId?: string;
      voiceSettings?: Record<string, unknown>;
      format: TtsAudioFormat;
    }
  | { ok: false; response: Response };

function parseSpeakRequest(c: Context): SpeakRequest {
  const text = c.req.query("text");
  const voiceId = c.req.query("voice_id");
  const voiceSettingsRaw = c.req.query("voice_settings");
  const formatRaw = c.req.query("format") || DEFAULT_TTS_AUDIO_FORMAT;

  if (!text) {
    return {
      ok: false,
      response: c.json(
        {
          success: false,
          message: "Text parameter is required and must be a string",
        },
        400,
      ),
    };
  }

  if (voiceId && !/^[A-Za-z0-9_-]{1,64}$/.test(voiceId)) {
    return {
      ok: false,
      response: c.json({ success: false, message: "Invalid voice_id" }, 400),
    };
  }

  if (!isTtsAudioFormat(formatRaw)) {
    return {
      ok: false,
      response: c.json(
        {
          success: false,
          message: `Unsupported format: ${formatRaw}`,
        },
        400,
      ),
    };
  }

  let voiceSettings: Record<string, unknown> | undefined;
  if (voiceSettingsRaw) {
    try {
      voiceSettings = JSON.parse(voiceSettingsRaw) as Record<string, unknown>;
    } catch (error) {
      logger.error({ error }, "invalid voice_settings JSON format");
      return {
        ok: false,
        response: c.json(
          {
            success: false,
            message: "Invalid voice_settings JSON format",
          },
          400,
        ),
      };
    }
  }

  return {
    ok: true,
    text,
    voiceId,
    voiceSettings,
    format: formatRaw,
  };
}

function textTooLong(c: Context, maxTextChars: number): Response {
  return c.json(
    { success: false, code: "speech_text_too_long", message: `Text is longer than ${maxTextChars} characters` },
    413,
  );
}

function limitReached(c: Context): Response {
  c.header("Retry-After", String(secondsUntilNextDay()));
  return c.json(
    { success: false, code: "speech_limit_reached", message: "Speech limit reached for today" },
    429,
  );
}

function signInNeeded(c: Context): Response {
  return c.json({ success: false, code: "sign_in_required", message: "Sign in to use speech" }, 401);
}

/**
 * GET /api/tts/speak
 *
 * Stream TTS audio for host playback. The cloud-client owns this endpoint
 * shape and preflights it before handing a source URL to the mobile player.
 * Hono dispatches HEAD through GET and strips the body, so branch here to keep
 * preflight from synthesizing audio.
 *
 * `format` selects the encoding: `mp3` (default) or `pcm_24000`, raw signed
 * 16-bit little-endian mono PCM at 24 kHz that the Mentra App streams into its
 * PCM player as it arrives.
 *
 * The Mentra App sends its runtime token as a Bearer header. Released apps send
 * none here, only on the preflight, and stay allowed until `TTS_SIGN_IN` says
 * otherwise (see speech-limits.ts). An invalid token is refused like on every
 * signed-in route. A `model_id` in the request is ignored: the default model
 * speaks everything.
 */
ttsApi.get("/speak", async (c) => {
  const parsed = parseSpeakRequest(c);
  if (!parsed.ok) return parsed.response;
  const { maxTextChars, signIn } = speechSettings();
  const characters = parsed.text.length;
  if (maxTextChars > 0 && characters > maxTextChars) return textTooLong(c, maxTextChars);

  const address = speechCallerAddress(c.req.header("x-forwarded-for"));
  const auth = c.req.header("authorization") ? await authenticateRuntimeRequest(c) : undefined;

  if (c.req.method === "HEAD") {
    // The audio request that follows a released app's preflight carries no
    // sign-in, so answer what that one will get: its budget, and a refusal once
    // every audio request needs its own sign-in. The app then speaks offline.
    const signedIn = auth !== undefined && "identity" in auth;
    if (signIn === "required" || (signIn === "checked" && !signedIn)) return signInNeeded(c);
    if (signedIn) await noteSignedInCheck(address);
    if (!(await fitsSpeechChars({ kind: "unknown", address }, characters))) return limitReached(c);
    return ttsService.preflight(parsed.format);
  }

  if (auth && "error" in auth) return auth.error;
  const caller: SpeechCaller = auth
    ? { kind: "signed-in", userId: auth.identity.mentraUserId }
    : { kind: (await hasSignedInCheck(address)) ? "checked" : "unknown", address };
  const allowed =
    caller.kind === "signed-in" || signIn === "optional" || (signIn === "checked" && caller.kind === "checked");
  const fits = allowed && (await spendSpeechChars(caller, characters));
  // Counts how requests are known, to see when a sign-in can be required.
  logger.info(
    { caller: caller.kind, characters, outcome: !allowed ? "sign_in_required" : fits ? "spoken" : "limit_reached" },
    "speech request",
  );
  if (!allowed) return signInNeeded(c);
  if (!fits) return limitReached(c);

  return ttsService.speak(parsed.text, {
    voiceId: parsed.voiceId,
    voiceSettings: parsed.voiceSettings,
    format: parsed.format,
  });
});
