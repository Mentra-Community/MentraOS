import { describe, expect, test } from "bun:test";

import type { HttpClient } from "../../http";
import { systemTimers } from "../../timers";
import { Tts } from "./tts";

function fakeHttp(head: HttpClient["head"]): HttpClient {
  return {
    get: async () => undefined as never,
    head,
    post: async () => undefined as never,
    postForm: async () => undefined as never,
    put: async () => undefined as never,
    delete: async () => undefined as never,
    url: (path: string) => `https://runtime.test${path}`,
  };
}

describe("Runtime TTS", () => {
  test("preflights runtime TTS and returns a playable source URL", async () => {
    let seenPath = "";
    const tts = new Tts({
      http: fakeHttp(async (path) => {
        seenPath = path;
        return new Response(null, {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }),
    });

    const source = await tts.speak("Hello from MentraJS", {
      voice_id: "voice-1",
      model_id: "model-1",
      voice_settings: { speed: 1.1 },
    });

    expect(seenPath).toStartWith("/api/tts/speak?");
    expect(seenPath).toContain("text=Hello+from+MentraJS");
    expect(seenPath).toContain("voice_id=voice-1");
    expect(seenPath).toContain("model_id=model-1");
    expect(source).toEqual({
      audioUrl: `https://runtime.test${seenPath}`,
      contentType: "audio/mpeg",
      source: "cloud",
    });
  });

  test("rejects a non-audio runtime response before playback", async () => {
    const tts = new Tts({
      http: fakeHttp(async () => {
        return new Response(null, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }),
    });

    await expect(tts.speak("Hello")).rejects.toThrow("non-audio content-type");
  });
});

test("opt-in readiness caching reuses only the route check, not the spoken text", async () => {
  let heads = 0;
  const tts = new Tts({
    http: fakeHttp(async () => {
      heads++;
      return new Response(null, { headers: { "content-type": "audio/mpeg" } });
    }),
  });
  const first = await tts.speak("First answer", { reusePreflight: true });
  const second = await tts.speak("Second answer", { reusePreflight: true });
  expect(heads).toBe(1);
  expect(first.audioUrl).toContain("First+answer");
  expect(second.audioUrl).toContain("Second+answer");
  await tts.speak("Default behavior");
  expect(heads).toBe(2);
});

test("a different runtime endpoint requires a new readiness check", async () => {
  let heads = 0;
  let origin = "https://first.test";
  const http = fakeHttp(async () => {
    heads++;
    return new Response(null, { headers: { "content-type": "audio/mpeg" } });
  });
  http.url = (path) => origin + path;
  const tts = new Tts({ http });
  await tts.speak("First", { reusePreflight: true });
  origin = "https://second.test";
  const source = await tts.speak("Second", { reusePreflight: true });
  expect(heads).toBe(2);
  expect(source.audioUrl).toStartWith("https://second.test/");
});

test("pcm_24000 returns the stream URL at once, with no readiness check", async () => {
  let heads = 0;
  const tts = new Tts({
    http: fakeHttp(async () => {
      heads++;
      return new Response(null, { headers: { "content-type": "audio/mpeg" } });
    }),
  });
  const pcm = await tts.speak("Streamed", { format: "pcm_24000" });
  expect(heads).toBe(0);
  expect(pcm).toEqual({
    audioUrl: "https://runtime.test/api/tts/speak?text=Streamed&format=pcm_24000",
    contentType: "audio/pcm;encoding=s16le;rate=24000;channels=1",
    source: "cloud",
  });
  const mp3 = await tts.speak("Clip");
  expect(heads).toBe(1);
  expect(mp3.audioUrl).not.toContain("format=");
});

describe("the user's sign-in", () => {
  const http = () => fakeHttp(async () => new Response(null, { headers: { "content-type": "audio/mpeg" } }));

  test("comes with both formats as a header, never in the URL", async () => {
    const tts = new Tts({ http: http(), getToken: async () => "token-1" });
    for (const format of ["pcm_24000", "mp3"] as const) {
      const source = await tts.speak("Hello", { format });
      expect(source.headers).toEqual({ Authorization: "Bearer token-1" });
      expect(source.audioUrl).not.toContain("token-1");
    }
  });

  test("a failed or slow sign-in still returns a source, without headers", async () => {
    const failed = new Tts({ http: http(), getToken: () => Promise.reject(new Error("signed out")) });
    expect((await failed.speak("Hello", { format: "pcm_24000" })).headers).toBeUndefined();
    const timers = {
      ...systemTimers,
      setTimeout: (run: () => void) => systemTimers.setTimeout(run, 0),
    };
    const slow = new Tts({ http: http(), getToken: () => new Promise(() => {}), timers });
    expect((await slow.speak("Hello", { format: "pcm_24000" })).headers).toBeUndefined();
  });

  test("renewSignIn asks for a new token and never fails", async () => {
    const asked: unknown[] = [];
    const tts = new Tts({ http: http(), getToken: async (opts) => (asked.push(opts), "token-2") });
    await tts.renewSignIn();
    expect(asked).toEqual([{ forceRefresh: true }]);
    await new Tts({ http: http(), getToken: () => Promise.reject(new Error("signed out")) }).renewSignIn();
    await new Tts({ http: http() }).renewSignIn();
  });
});
