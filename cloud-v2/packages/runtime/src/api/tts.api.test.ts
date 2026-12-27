import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { resetMentraKeyCache, signRuntimeToken } from "@mentra/cloud-shared";

import { elevenLabsStreamUrl } from "../services/tts/providers/elevenlabs.provider";
import { resetLocalSpeechCounts } from "../services/tts/speech-limits";
import { ttsApi } from "./tts.api";

const PCM_CONTENT_TYPE = "audio/pcm;encoding=s16le;rate=24000;channels=1";

function app(): Hono {
  const root = new Hono();
  root.route("/api/tts", ttsApi);
  return root;
}

describe("runtime TTS formats", () => {
  const previousKey = process.env.ELEVENLABS_API_KEY;
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  let requestedUrls: string[];

  beforeEach(() => {
    process.env.ELEVENLABS_API_KEY = "test-key";
    requestedUrls = [];
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(new Uint8Array([1, 0, 2, 0]), { status: 200 });
    }) as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    if (previousKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = previousKey;
  });

  test("MP3 stays the default for preflight and speech", async () => {
    const head = await app().request("/api/tts/speak?text=Hi", { method: "HEAD" });
    expect(head.headers.get("content-type")).toBe("audio/mpeg");
    expect(requestedUrls).toEqual([]);

    const speech = await app().request("/api/tts/speak?text=Hi");
    expect(speech.headers.get("content-type")).toBe("audio/mpeg");
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).not.toContain("output_format");
    expect(new Uint8Array(await speech.arrayBuffer())).toEqual(new Uint8Array([1, 0, 2, 0]));
  });

  test("pcm_24000 asks ElevenLabs for raw PCM and labels its sample format", async () => {
    const head = await app().request("/api/tts/speak?text=Hi&format=pcm_24000", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe(PCM_CONTENT_TYPE);
    expect(requestedUrls).toEqual([]);

    const speech = await app().request("/api/tts/speak?text=Hi&format=pcm_24000");
    expect(speech.headers.get("content-type")).toBe(PCM_CONTENT_TYPE);
    expect(requestedUrls[0]).toEndWith("/stream?output_format=pcm_24000");
    // Samples 1 and 2, raised 10.8 dB (pcm-loudness.ts).
    expect(new Uint8Array(await speech.arrayBuffer())).toEqual(new Uint8Array([3, 0, 7, 0]));
  });

  test("rejects an unknown format before synthesizing", async () => {
    const response = await app().request("/api/tts/speak?text=Hi&format=opus_48000_32");
    expect(response.status).toBe(400);
    expect(requestedUrls).toEqual([]);
  });

  test("accepts a voice ID and rejects other text in its place", async () => {
    expect((await app().request("/api/tts/speak?text=Hi&voice_id=8IRrZoKuYTPnpLc6lM6a")).status).toBe(200);
    for (const voice of ["a b", "a.b", "a/b", "a?b", "a%2Fb", "x".repeat(65)]) {
      const url = `/api/tts/speak?text=Hi&voice_id=${encodeURIComponent(voice)}`;
      expect((await app().request(url)).status).toBe(400);
      expect((await app().request(url, { method: "HEAD" })).status).toBe(400);
    }
    expect(requestedUrls).toHaveLength(1);
  });

  test("builds the stream URL per format", () => {
    expect(elevenLabsStreamUrl("voice", "mp3")).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/voice/stream",
    );
    expect(elevenLabsStreamUrl("voice", "pcm_24000")).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/voice/stream?output_format=pcm_24000",
    );
  });
});

describe("runtime TTS callers and limits", () => {
  const keys = crypto.generateKeyPairSync("ed25519");
  const publicPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const privatePem = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const settings: Record<string, string> = {
    ELEVENLABS_API_KEY: "test-key",
    MENTRA_JWT_PUBLIC_KEY: publicPem,
    CLOUD_RUNTIME_AUTH_ISSUERS: JSON.stringify([
      { issuer: "test-core", publicKeyEnv: "MENTRA_JWT_PUBLIC_KEY", userIdClaim: "sub", tenantIdClaim: "tenant_id" },
    ]),
  };
  const names = [
    ...Object.keys(settings),
    "TTS_MAX_TEXT_CHARS",
    "TTS_DAILY_CHARS_PER_USER",
    "TTS_DAILY_CHARS_PER_ADDRESS",
    "TTS_SIGN_IN",
  ];
  let previous: Record<string, string | undefined>;
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  let spoken: { text: string; model_id: string }[];

  beforeEach(() => {
    previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    names.forEach((name) => delete process.env[name]);
    Object.assign(process.env, settings);
    resetMentraKeyCache();
    resetLocalSpeechCounts();
    spoken = [];
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
      spoken.push(JSON.parse(String(init?.body)));
      return new Response(new Uint8Array([1, 0, 2, 0]));
    }) as unknown as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    resetMentraKeyCache();
  });

  const token = (subject: string, expiresInSeconds = 600) =>
    signRuntimeToken({
      privateKey: privatePem,
      issuer: "test-core",
      subject,
      tenantId: "mentra",
      expiresInSeconds,
    });
  const send = (
    text: string,
    { method = "GET", bearer, address = "198.51.100.7", query = "" }: { method?: string; bearer?: string; address?: string; query?: string } = {},
  ) =>
    app().request(`/api/tts/speak?text=${encodeURIComponent(text)}${query}`, {
      method,
      headers: { "x-forwarded-for": address, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    });

  test("a 3.4 app: signed-in preflight, then the MP3 without a sign-in", async () => {
    expect((await send("Hello", { method: "HEAD", bearer: await token("a") })).status).toBe(200);
    const audio = await send("Hello");
    expect([audio.status, audio.headers.get("content-type")]).toEqual([200, "audio/mpeg"]);
    process.env.TTS_SIGN_IN = "checked";
    expect((await send("Hello")).status).toBe(200);
  });

  test("a 3.5 app: one signed-in preflight, then several PCM lines without a sign-in", async () => {
    process.env.TTS_SIGN_IN = "checked";
    const query = "&format=pcm_24000";
    expect((await send("One", { method: "HEAD", bearer: await token("a"), query })).status).toBe(200);
    for (const text of ["One", "Two", "Three"]) {
      const audio = await send(text, { query });
      expect([audio.status, audio.headers.get("content-type")]).toEqual([200, PCM_CONTENT_TYPE]);
    }
  });

  test("without any sign-in, speech works until a sign-in is asked for", async () => {
    expect((await send("Hi")).status).toBe(200);
    for (const signIn of ["checked", "required"]) {
      process.env.TTS_SIGN_IN = signIn;
      expect((await send("Hi")).status).toBe(401);
      expect((await send("Hi", { method: "HEAD" })).status).toBe(401);
      expect((await send("Hi", { bearer: await token("a") })).status).toBe(200);
    }
    // Once the request itself must be signed in, the preflight says so too.
    expect((await send("Hi", { method: "HEAD", bearer: await token("a") })).status).toBe(401);
    expect((await send("Hi")).status).toBe(401);
    expect(spoken).toHaveLength(3);
  });

  test("an expired sign-in is refused, but never breaks a released app's preflight", async () => {
    const expired = await token("a", -3_600);
    const refused = await send("Hi", { bearer: expired });
    expect(refused.status).toBe(401);
    expect(spoken).toEqual([]);
    expect((await send("Hi", { method: "HEAD", bearer: expired })).status).toBe(200);
    process.env.TTS_SIGN_IN = "checked";
    expect((await send("Hi")).status).toBe(401);
  });

  test("the default model speaks whatever model is named", async () => {
    await send("Hi");
    expect((await send("Hi", { query: "&model_id=some_other_model" })).status).toBe(200);
    expect(spoken[1]!.model_id).toBe(spoken[0]!.model_id);
  });

  test("a voice ID is letters, digits, - and _, on the preflight too", async () => {
    expect((await send("Hi", { query: "&voice_id=8IRrZoKuYTPnpLc6lM6a" })).status).toBe(200);
    for (const voice of ["a/b", "../a", "a?b", "a#b", "a%2Fb", "a.b", "x".repeat(65)]) {
      const query = `&voice_id=${encodeURIComponent(voice)}`;
      expect((await send("Hi", { query })).status).toBe(400);
      expect((await send("Hi", { method: "HEAD", query })).status).toBe(400);
    }
    expect(spoken).toHaveLength(1);
  });

  test("a text over the length limit is refused before synthesis, on the preflight too", async () => {
    expect((await send("x".repeat(3_000))).status).toBe(200);
    const refused = await send("x".repeat(3_001));
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([413, "speech_text_too_long"]);
    expect((await send("x".repeat(3_001), { method: "HEAD" })).status).toBe(413);
    expect(spoken).toHaveLength(1);
  });

  test("the daily limit is per address without a sign-in, and a client can't pick its address", async () => {
    process.env.TTS_DAILY_CHARS_PER_ADDRESS = "10";
    expect((await send("123456")).status).toBe(200);
    const refused = await send("123456", { address: "203.0.113.99, 198.51.100.7" });
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([429, "speech_limit_reached"]);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await send("123456", { method: "HEAD", bearer: await token("a") })).status).toBe(429);
    expect((await send("123456", { address: "198.51.100.8" })).status).toBe(200);
    expect(spoken).toHaveLength(2);
  });

  test("the daily limit is per user when signed in, wherever they are", async () => {
    process.env.TTS_DAILY_CHARS_PER_USER = "10";
    process.env.TTS_DAILY_CHARS_PER_ADDRESS = "1";
    const [a, b] = [await token("a"), await token("b")];
    expect((await send("123456", { bearer: a })).status).toBe(200);
    expect((await send("123456", { bearer: a, address: "198.51.100.8" })).status).toBe(429);
    expect((await send("123456", { bearer: b })).status).toBe(200);
    process.env.TTS_DAILY_CHARS_PER_USER = "0";
    expect((await send("123456", { bearer: a })).status).toBe(200);
  });
});
