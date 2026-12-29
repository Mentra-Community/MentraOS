import { afterEach, describe, expect, test } from "bun:test";

import { secondsUntilNextDay, speechCallerAddress, speechSettings } from "./speech-limits";
import { startRedisStandIn } from "./speech-limits.fixture";

describe("speech settings", () => {
  const names = ["TTS_MAX_TEXT_CHARS", "TTS_DAILY_CHARS_PER_USER", "TTS_DAILY_CHARS_PER_ADDRESS", "TTS_SIGN_IN"];
  afterEach(() => names.forEach((name) => delete process.env[name]));

  test("defaults, own values, and nonsense falls back to the default", () => {
    const defaults = {
      maxTextChars: 3_000,
      dailyCharsPerUser: 30_000,
      dailyCharsPerAddress: 30_000,
      signIn: "optional" as const,
    };
    expect(speechSettings()).toEqual(defaults);
    process.env.TTS_MAX_TEXT_CHARS = "10";
    process.env.TTS_SIGN_IN = "checked";
    expect(speechSettings()).toEqual({ ...defaults, maxTextChars: 10, signIn: "checked" });
    process.env.TTS_MAX_TEXT_CHARS = "-5";
    process.env.TTS_SIGN_IN = "yes";
    expect(speechSettings()).toEqual(defaults);
  });
});

test("only the entry our ingress wrote counts as the caller's address", () => {
  expect(speechCallerAddress("198.51.100.7")).toBe("198.51.100.7");
  expect(speechCallerAddress("203.0.113.1, 198.51.100.7")).toBe("198.51.100.7");
  expect(speechCallerAddress(undefined)).toBe("unknown");
});

test("the day ends at midnight UTC", () => {
  expect(secondsUntilNextDay(Date.parse("2026-12-27T23:59:00Z"))).toBe(60);
  expect(secondsUntilNextDay(Date.parse("2026-12-27T00:00:00Z"))).toBe(86_400);
});

test("two Runtime copies share one count and one readiness check", async () => {
  const redis = startRedisStandIn();
  const start = async () => {
    const child = Bun.spawn([process.execPath, new URL("./speech-limits.fixture.ts", import.meta.url).pathname], {
      env: {
        ...process.env,
        REDIS_URL: redis.url,
        ELEVENLABS_API_KEY: "test-key",
        TTS_DAILY_CHARS_PER_ADDRESS: "10",
        LOG_LEVEL: "silent",
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    let out = "";
    for await (const chunk of child.stdout) {
      out += new TextDecoder().decode(chunk);
      const port = out.match(/listening (\d+)/)?.[1];
      if (port) return { child, url: `http://127.0.0.1:${port}/api/tts/speak` };
    }
    throw new Error("Runtime copy did not start");
  };
  const copies = await Promise.all([start(), start()]);
  try {
    const speak = async (copy: number, text: string) =>
      (await fetch(`${copies[copy]!.url}?text=${text}`, { headers: { "x-forwarded-for": "198.51.100.7" } })).status;
    expect(await speak(0, "123456")).toBe(200);
    expect(await speak(1, "123456")).toBe(429);
    // The refused request cost nothing, so what is left still fits.
    expect(await speak(1, "1234")).toBe(200);
    expect(await speak(0, "1")).toBe(429);
    expect([...redis.store.values()]).toEqual(["10"]);
  } finally {
    copies.forEach(({ child }) => child.kill());
    redis.stop();
  }
}, 20_000);
