/**
 * @fileoverview Tests for SonioxProvider's utterance lifecycle.
 *
 * Focus: the transcript pile-up bug. Soniox delivers a ROLLING WINDOW that it
 * RE-DIARIZES across results, so a token's `speaker` label can flip between
 * rounds within ONE real utterance. The provider must NOT finalize / mint a new
 * utteranceId on that per-token flicker — it must emit interims under a single
 * stable utteranceId and commit exactly one FINAL on the Soniox `endpoint`
 * boundary (or on close()).
 *
 * We inject a fake Soniox client/session so we can drive `result` / `endpoint`
 * events deterministically without a network or API key.
 */
import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";

// Shrink the self-heal backoff so reconnect tests run in milliseconds. Read
// per-provider inside createSonioxProvider, so setting it here (before any
// provider is constructed) is sufficient.
process.env.SONIOX_RECONNECT_BASE_MS = "1";
process.env.SONIOX_RECONNECT_MAX_MS = "4";
process.env.SONIOX_RECONNECT_MAX_ATTEMPTS = "5";
process.env.SONIOX_ENDPOINT_DEBOUNCE_MS = "1";

import { createSonioxProvider, sonioxClientReferenceId, sonioxLanguageHints, sonioxTranslationTarget } from "./soniox";
import type { TranscriptEvent } from "./provider";

// Minimal shape of a Soniox realtime token we care about in these tests.
type FakeToken = {
  text: string;
  confidence: number;
  is_final: boolean;
  speaker?: string;
  language?: string;
  start_ms?: number;
  end_ms?: number;
  /** Set on translation-session tokens; absent for same-language passthrough. */
  translation_status?: "original" | "translation";
};

/**
 * A fake `RealtimeSttSession` that records event handlers so the test can
 * synthesize Soniox `result` / `endpoint` events. Stands in for the real
 * `@soniox/node` session, which is otherwise a live WebSocket.
 */
class FakeSession {
  private handlers = new Map<string, Array<(arg?: unknown) => void>>();

  on(event: string, handler: (arg?: unknown) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return this;
  }

  off(event: string, handler: (arg?: unknown) => void): this {
    const list = this.handlers.get(event);
    if (list) this.handlers.set(event, list.filter((h) => h !== handler));
    return this;
  }

  emit(event: string, arg?: unknown): void {
    for (const h of this.handlers.get(event) ?? []) h(arg);
  }

  // Lifecycle methods the provider calls. Instrumented so self-heal tests can
  // assert connect/sendAudio/close behavior and inject a connect failure.
  connectCount = 0;
  sendAudioCount = 0;
  closeCount = 0;
  pauseCount = 0;
  resumeCount = 0;
  /** When > 0, the next N connect() calls reject (simulate a flaky reconnect). */
  failNextConnects = 0;

  async connect(): Promise<void> {
    this.connectCount += 1;
    if (this.failNextConnects > 0) {
      this.failNextConnects -= 1;
      throw new Error("fake connect failure");
    }
  }
  sendAudio(_bytes?: Uint8Array): void {
    this.sendAudioCount += 1;
  }
  pause(): void {
    this.pauseCount += 1;
    this.emit("finalized");
  }
  resume(): void {
    this.resumeCount += 1;
  }
  async finish(): Promise<void> {}
  async close(): Promise<void> {
    this.closeCount += 1;
  }

  /** Simulate an unexpected upstream drop (not triggered by our close()). */
  disconnect(reason = "upstream closed"): void {
    this.emit("disconnected", reason);
  }

  /** Convenience: push a Soniox result with the given rolling token window. */
  result(tokens: FakeToken[]): void {
    this.emit("result", { tokens });
  }

  /** Convenience: fire the endpoint (real utterance boundary). */
  endpoint(): void {
    this.emit("endpoint");
  }
}

/** Build a fake SonioxNodeClient whose `realtime.stt()` returns our session. */
function fakeClient(session: FakeSession): any {
  return {
    realtime: {
      stt: () => session,
    },
  };
}

/**
 * A fake client that hands out a NEW session per `realtime.stt()` call, in
 * order. Mirrors the real client, which mints a fresh session each call — the
 * self-heal path builds a replacement session, so the test needs more than one.
 * Records every session it produced so the test can drive/inspect them.
 */
function multiSessionClient(): { client: any; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];
  const client = {
    realtime: {
      stt: () => {
        const s = new FakeSession();
        sessions.push(s);
        return s;
      },
    },
  };
  return { client, sessions };
}

// Every test runs on a fake clock: the provider's backoff, cooldown, gap and
// idle timers, its Date.now() checks, and the tests' own pumps all move only
// when `wait` moves them (or a test sets the time), so a slow or loaded CI
// machine runs the same sequence as a fast one. (They used real milliseconds,
// and a stalled event loop let an idle close fire, or a pump stop, before the
// check that needed it.)
beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

/**
 * Run every promise continuation already queued. setImmediate is not faked,
 * and it runs only once the microtask queue is empty, so the provider's
 * awaited connects and replays have all finished when this resolves.
 */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Let `ms` of fake time pass, one millisecond at a time, settling after each
 * so a timer's async work (a reconnect's connect()) finishes before the next
 * timer is due, as it would on an idle machine.
 */
async function wait(ms: number): Promise<void> {
  await settle();
  for (let i = 0; i < ms; i++) {
    jest.advanceTimersByTime(1);
    await settle();
  }
}

/**
 * Let fake time pass until `cond` holds, one millisecond per turn. Bounded by
 * turns, not by elapsed time, so a slow machine only makes it slower.
 */
async function until(cond: () => boolean, turns = 1000): Promise<void> {
  for (let i = 0; i < turns && !cond(); i++) await wait(1);
}

const gaveUpMessage = "could not reconnect";

/**
 * Kill a provider's sessions one at a time, each once it is open and has its
 * frame, until SONIOX_RECONNECT_MAX_ATTEMPTS=5 have died before turning
 * healthy: the initial session and four replacements. Each connects, so a bare
 * connect must not reset the count. Checks that the provider gives up on the
 * fifth drop and not before.
 */
async function killUnhealthySessionsUntilGiveUp(
  provider: { writeAudio(pcm: Int16Array): void },
  sessions: FakeSession[],
  errors: Error[],
): Promise<void> {
  for (let i = 0; i < 5; i++) {
    expect(errors.some((e) => e.message.includes(gaveUpMessage))).toBe(false);
    provider.writeAudio(new Int16Array([1]));
    await until(() => (sessions[i]?.sendAudioCount ?? 0) > 0);
    expect(sessions.length).toBe(i + 1);
    expect(sessions[i]!.sendAudioCount).toBe(1);
    sessions[i]!.disconnect();
  }
  expect(errors.filter((e) => e.message.includes(gaveUpMessage)).length).toBe(1);
  expect(sessions.length).toBe(5);
}

async function withFastGapConfig<T>(fn: () => Promise<T>): Promise<T> {
  const prevCheck = process.env.SONIOX_GAP_CHECK_INTERVAL_MS;
  const prevThreshold = process.env.SONIOX_AUDIO_GAP_THRESHOLD_MS;
  process.env.SONIOX_GAP_CHECK_INTERVAL_MS = "5";
  process.env.SONIOX_AUDIO_GAP_THRESHOLD_MS = "20";
  try {
    return await fn();
  } finally {
    if (prevCheck == null) {
      delete process.env.SONIOX_GAP_CHECK_INTERVAL_MS;
    } else {
      process.env.SONIOX_GAP_CHECK_INTERVAL_MS = prevCheck;
    }
    if (prevThreshold == null) {
      delete process.env.SONIOX_AUDIO_GAP_THRESHOLD_MS;
    } else {
      process.env.SONIOX_AUDIO_GAP_THRESHOLD_MS = prevThreshold;
    }
  }
}

async function makeProvider(): Promise<{
  session: FakeSession;
  events: TranscriptEvent[];
  provider: Awaited<ReturnType<typeof createSonioxProvider>>;
}> {
  const session = new FakeSession();
  const events: TranscriptEvent[] = [];
  const provider = await createSonioxProvider({
    scope: "user_test",
    language: "auto",
    client: fakeClient(session) as never,
    onTranscript: (e) => events.push(e),
  });
  return { session, events, provider };
}

async function makeTranslationProvider(target: string): Promise<{
  session: FakeSession;
  events: TranscriptEvent[];
  provider: Awaited<ReturnType<typeof createSonioxProvider>>;
}> {
  const session = new FakeSession();
  const events: TranscriptEvent[] = [];
  const provider = await createSonioxProvider({
    scope: "user_xlate_test",
    language: "auto",
    targetLanguage: target,
    client: fakeClient(session) as never,
    onTranscript: (e) => events.push(e),
  });
  return { session, events, provider };
}

describe("SonioxProvider translation same-language passthrough", () => {
  test("untagged tokens (spoken language == target) emit as transcription text with their source language", async () => {
    const { session, events, provider } = await makeTranslationProvider("es-ES");

    // Soniox emits NO translation_status when there is nothing to translate
    // (verified live: EN speech -> target en). Simulate Spanish speech with a
    // Spanish target: plain untagged tokens.
    session.result([
      { text: "Hola ", confidence: 0.9, is_final: false, language: "es" },
      { text: "mundo", confidence: 0.9, is_final: false, language: "es" },
    ]);
    session.endpoint();
    await wait(5);

    const finals = events.filter((e) => e.isFinal);
    expect(finals.length).toBe(1);
    expect(finals[0]!.text).toBe("Hola mundo");
    expect(finals[0]!.sourceLanguage).toBe("es");
    expect(finals[0]!.originalText).toBeUndefined();

    await provider.close();
  });

  test("cross-language windows still emit only the translation half with originalText", async () => {
    const { session, events, provider } = await makeTranslationProvider("es-ES");

    session.result([
      { text: "Hello ", confidence: 0.9, is_final: false, language: "en", translation_status: "original" },
      { text: "world", confidence: 0.9, is_final: false, language: "en", translation_status: "original" },
      { text: "Hola ", confidence: 0.9, is_final: false, language: "es", translation_status: "translation" },
      { text: "mundo", confidence: 0.9, is_final: false, language: "es", translation_status: "translation" },
    ]);
    session.endpoint();
    await wait(5);

    const finals = events.filter((e) => e.isFinal);
    expect(finals.length).toBe(1);
    expect(finals[0]!.text).toBe("Hola mundo");
    expect(finals[0]!.originalText).toBe("Hello world");
    expect(finals[0]!.sourceLanguage).toBe("en");

    await provider.close();
  });
});

describe("sonioxLanguageHints", () => {
  test("a specific language becomes its own bare-code hint (region stripped)", () => {
    expect(sonioxLanguageHints("fr-FR", undefined)).toEqual(["fr"]);
    expect(sonioxLanguageHints("en-US", ["ja"])).toEqual(["en"]); // specific wins; hints ignored
    expect(sonioxLanguageHints("ZH-hans", undefined)).toEqual(["zh"]);
  });

  test("auto with no hints yields undefined (never a BCP-47 tag)", () => {
    expect(sonioxLanguageHints("auto", undefined)).toBeUndefined();
    expect(sonioxLanguageHints("auto", [])).toBeUndefined();
    expect(sonioxLanguageHints(undefined, undefined)).toBeUndefined();
  });

  test("auto passes detection hints, reduced to bare codes and deduped", () => {
    expect(sonioxLanguageHints("auto", ["en", "ja"])).toEqual(["en", "ja"]);
    expect(sonioxLanguageHints("auto", ["en-US", "en-GB"])).toEqual(["en"]);
    expect(sonioxLanguageHints("auto", ["fr-FR", "ja"])).toEqual(["fr", "ja"]);
  });
});

describe("sonioxTranslationTarget", () => {
  test("strips the region to a bare code (Soniox rejects BCP-47 targets)", () => {
    expect(sonioxTranslationTarget("es-ES")).toBe("es");
    expect(sonioxTranslationTarget("zh-CN")).toBe("zh");
    expect(sonioxTranslationTarget("en")).toBe("en");
    expect(sonioxTranslationTarget("PT-BR")).toBe("pt");
  });
});

describe("Soniox language codes for registry tags whose primary subtag differs", () => {
  // The registry canonicalizes the captions picker's "tl" (Tagalog) to
  // "fil-PH" and "no"/"nb" (Norwegian) to "nb-NO". Soniox lists these languages
  // as "tl" and "no"; "fil" and "nb" are not Soniox codes.
  test("a specific Filipino or Norwegian subscription hints the Soniox code", () => {
    expect(sonioxLanguageHints("fil-PH", undefined)).toEqual(["tl"]);
    expect(sonioxLanguageHints("nb-NO", undefined)).toEqual(["no"]);
  });

  test("auto-mode detection hints use the Soniox codes", () => {
    expect(sonioxLanguageHints("auto", ["nb", "en"])).toEqual(["no", "en"]);
    expect(sonioxLanguageHints("auto", ["no", "nb-NO"])).toEqual(["no"]);
  });

  test("a Filipino or Norwegian translation target uses the Soniox code", () => {
    expect(sonioxTranslationTarget("fil-PH")).toBe("tl");
    expect(sonioxTranslationTarget("nb-NO")).toBe("no");
  });

  test("a Tagalog captions subscription configures the session with language_hints [\"tl\"]", async () => {
    const session = new FakeSession();
    let sessionConfig: Record<string, unknown> | undefined;
    const client = {
      realtime: {
        stt: (config: Record<string, unknown>) => {
          sessionConfig = config;
          return session;
        },
      },
    };

    // toTranscriptionLanguage("tl") === "fil-PH" is what reaches the worker.
    const provider = await createSonioxProvider({
      scope: "user_tl",
      language: "fil-PH",
      client: client as never,
      onTranscript: () => {},
    });

    expect(sessionConfig).toMatchObject({ language_hints: ["tl"] });

    await provider.close();
  });
});

describe("SonioxProvider session configuration", () => {
  test("asks Soniox for its most patient end-of-turn detection", async () => {
    let sessionConfig: Record<string, unknown> | undefined;
    const client = {
      realtime: {
        stt: (config: Record<string, unknown>) => {
          sessionConfig = config;
          return new FakeSession();
        },
      },
    };

    const provider = await createSonioxProvider({
      scope: "user_endpoint",
      language: "en-US",
      client: client as never,
      onTranscript: () => {},
    });

    expect(sessionConfig).toMatchObject({
      enable_endpoint_detection: true,
      endpoint_sensitivity: -1,
      endpoint_latency_adjustment_level: 0,
      max_endpoint_delay_ms: 3_000,
    });

    await provider.close();
  });

  test("configures one-way translation with a bare target_language", async () => {
    const session = new FakeSession();
    let sessionConfig: Record<string, unknown> | undefined;
    const client = {
      realtime: {
        stt: (config: Record<string, unknown>) => {
          sessionConfig = config;
          return session;
        },
      },
    };

    const provider = await createSonioxProvider({
      scope: "user_xlate",
      language: "auto",
      targetLanguage: "es-ES",
      client: client as never,
      onTranscript: () => {},
    });

    expect(sessionConfig).toMatchObject({
      translation: { type: "one_way", target_language: "es" },
    });

    await provider.close();
  });

  test("passes auto-mode detection hints to Soniox language_hints", async () => {
    const session = new FakeSession();
    let sessionConfig: Record<string, unknown> | undefined;
    const client = {
      realtime: {
        stt: (config: Record<string, unknown>) => {
          sessionConfig = config;
          return session;
        },
      },
    };

    const provider = await createSonioxProvider({
      scope: "user_hints",
      language: "auto",
      languageHints: ["ja", "en-US"],
      client: client as never,
      onTranscript: () => {},
    });

    expect(sessionConfig).toMatchObject({
      enable_language_identification: true,
      language_hints: ["ja", "en"],
    });

    await provider.close();
  });

  test("sends the Mentra activation phrase as recognition context", async () => {
    const session = new FakeSession();
    let sessionConfig: Record<string, unknown> | undefined;
    const client = {
      realtime: {
        stt: (config: Record<string, unknown>) => {
          sessionConfig = config;
          return session;
        },
      },
    };

    const provider = await createSonioxProvider({
      scope: "user_test",
      language: "auto",
      client: client as never,
      onTranscript: () => {},
    });

    expect(sessionConfig).toMatchObject({
      context: {
        terms: ["Mentra", "Hey Mentra"],
        text: "Mentra, Hey Mentra (an AI assistant)",
      },
    });

    await provider.close();
  });
});

describe("SonioxProvider utterance lifecycle", () => {
  test("endpoint character overlap keeps token timing without losing interim/final text", async () => {
    const {session, provider, events} = await makeProvider();
    try {
      provider.writeAudio(new Int16Array(480), {sessionTag: 1, offsetMs: 0});
      session.result([{text: "Hello wonderful world", confidence: 1, is_final: false, start_ms: 0, end_ms: 10}]);
      session.endpoint();
      session.result([{text: "wonderful world again", confidence: 1, is_final: false, start_ms: 10, end_ms: 20}]);
      const interim = events.at(-1)!;
      expect(interim.text).toBe("Hello wonderful world again");
      expect(interim.tokens?.map((t) => t.text).join("")).toBe(interim.text);
      expect(interim.tokens?.at(-1)?.audioPosition).toEqual({sessionTag: 1, offsetMs: 10});
      session.emit("finalized");
      expect(events.at(-1)?.tokens?.map((t) => t.text).join("")).toBe("Hello wonderful world again");
    } finally {await provider.close()}
  });
  test("timing survives repeated/compacted windows, endpoint merge and mapping pruning", async () => {
    const {session, events, provider} = await makeProvider();
    const word = (text: string, start_ms: number): FakeToken => ({
      text, start_ms, end_ms: start_ms + 10, confidence: 1, is_final: true,
    });
    try {
      provider.writeAudio(new Int16Array(320), {sessionTag: 1, offsetMs: 100});
      provider.writeAudio(new Int16Array(320), {sessionTag: 1, offsetMs: 120});
      const before = word("BEFORE ", 0), after = word("AFTER", 10), more = word(" MORE", 20);
      session.emit("result", {tokens: [before, after], final_audio_proc_ms: 20});
      session.endpoint();
      session.result([before, after, more]);
      session.result([more]);
      session.emit("finalized");
      const final = events.at(-1)!;
      expect(final.text).toBe("BEFORE AFTER MORE");
      expect(final.tokens?.map((t) => t.text)).toEqual(["BEFORE ", "AFTER", " MORE"]);
      expect(final.tokens?.map((t) => t.audioPosition)).toEqual([
        {sessionTag: 1, offsetMs: 100}, {sessionTag: 1, offsetMs: 110}, {sessionTag: 1, offsetMs: 120},
      ]);
      expect(events.filter((event) => event.isFinal)).toHaveLength(1);
    } finally {await provider.close()}
  });

  test("provider replacement restarts its sample clock without reusing old frame positions", async () => {
    const {client, sessions} = multiSessionClient();
    const events: TranscriptEvent[] = [];
    const provider = await createSonioxProvider({scope: "timed-heal", language: "auto", client: client as never, onTranscript: (event) => events.push(event)});
    const timed = (text: string): FakeToken => ({text, confidence: 1, is_final: true, start_ms: 0, end_ms: 10});
    try {
      provider.writeAudio(new Int16Array(160), {sessionTag: 1, offsetMs: 10});
      sessions[0]!.result([timed("BEFORE ")]);
      sessions[0]!.disconnect();
      await wait(50);
      provider.writeAudio(new Int16Array(160), {sessionTag: 1, offsetMs: 100});
      sessions[1]!.result([timed("AFTER")]);
      expect(events.at(-1)?.text).toBe("BEFORE AFTER");
      expect(events.at(-1)?.tokens?.map((t) => t.audioPosition?.offsetMs)).toEqual([10, 100]);
    } finally {await provider.close()}
  });

  test("retains timed confirmed tokens and replaces interims through the final", async () => {
    const session = new FakeSession();
    const events: TranscriptEvent[] = [];
    const provider = await createSonioxProvider({
      scope: "timing",
      language: "auto",
      client: fakeClient(session),
      onTranscript: (event) => events.push(event),
    });
    try {
      provider.writeAudio(new Int16Array(160), { sessionTag: 1, offsetMs: 0 });
      provider.writeAudio(new Int16Array(320), { sessionTag: 1, offsetMs: 20 });
      const before = {
        text: "BEFORE ",
        is_final: true,
        confidence: 1,
        start_ms: 0,
        end_ms: 10,
      };
      session.result([
        before,
        {
          text: "guess",
          is_final: false,
          confidence: 1,
          start_ms: 10,
          end_ms: 20,
        },
      ]);
      session.result([
        {
          text: "AFTER",
          is_final: true,
          confidence: 1,
          start_ms: 10,
          end_ms: 20,
        },
      ]);
      expect(events.at(-1)?.text).toBe("BEFORE AFTER");
      expect(
        events.at(-1)?.tokens?.map((token) => token.audioPosition),
      ).toEqual([
        { sessionTag: 1, offsetMs: 0 },
        { sessionTag: 1, offsetMs: 20 },
      ]);
      session.emit("finalized");
      expect(events.at(-1)?.isFinal).toBe(true);
      expect(events.at(-1)?.tokens?.map((token) => token.text)).toEqual([
        "BEFORE ",
        "AFTER",
      ]);
      expect(events.at(-1)?.tokens?.every((token) => token.isFinal)).toBe(true);
      expect(events.at(-1)?.frameTimelineVersion).toBe(1);
    } finally {
      await provider.close();
    }
  });
  test("missing token timing retains the negotiated occurrence capability through its final", async () => {
    const {session, provider, events} = await makeProvider();
    try {
      provider.writeAudio(new Int16Array(160), {sessionTag: 1, offsetMs: 0});
      session.result([{text: "unknown", confidence: 1, is_final: false}]);
      expect(events.at(-1)?.frameTimelineVersion).toBe(1);
      expect(events.at(-1)?.tokens).toEqual([]);
      session.endpoint();
      // A legacy frame arriving while the prior final is pending does not
      // change that positioned occurrence's missing-timing policy.
      provider.writeAudio(new Int16Array(160));
      session.emit("finalized");
      expect(events.at(-1)?.frameTimelineVersion).toBe(1);
      expect(events.at(-1)?.tokens).toEqual([]);
    } finally {await provider.close()}
  });
  test("does not churn finals/utteranceIds when the rolling window's speaker flips mid-utterance", async () => {
    const { session, events, provider } = await makeProvider();

    // Round 1: rolling window where the (single, non-final) token is speaker "1".
    session.result([
      { text: "Okay ", confidence: 0.9, is_final: false, speaker: "1" },
    ]);

    // Round 2: SAME logical utterance, but Soniox re-diarized the window — the
    // first token now reads speaker "2", and more text has streamed in. Under
    // the old per-token speaker-compare this would emitFinal + mint a new id.
    session.result([
      { text: "Okay ", confidence: 0.9, is_final: false, speaker: "2" },
      { text: "um I should ", confidence: 0.9, is_final: false, speaker: "2" },
    ]);

    // Round 3: window keeps growing, speaker flips back to "1" — still one
    // logical utterance, no endpoint yet.
    session.result([
      { text: "Okay um I should ", confidence: 0.9, is_final: false, speaker: "1" },
      { text: "buy my ticket", confidence: 0.9, is_final: false, speaker: "1" },
    ]);

    // Before the endpoint: every event so far must be an interim, all sharing
    // ONE utteranceId. No finals, no new ids — i.e. no pile-up.
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.isFinal === false)).toBe(true);
    const interimIds = new Set(events.map((e) => e.utteranceId));
    expect(interimIds.size).toBe(1);
    const utteranceId = events[0]!.utteranceId;
    expect(utteranceId).toBeDefined();

    // The interim text grows in place (cumulative) under the same card.
    expect(events.at(-1)!.text).toBe("Okay um I should buy my ticket");

    // Now the real utterance boundary fires: exactly ONE final, same id.
    session.endpoint();
    await wait(5);

    const finals = events.filter((e) => e.isFinal);
    expect(finals.length).toBe(1);
    expect(finals[0]!.utteranceId).toBe(utteranceId);
    expect(finals[0]!.text).toBe("Okay um I should buy my ticket");

    await provider.close();
  });

  test("emits one final per endpoint-bounded utterance and starts a fresh id after", async () => {
    const { session, events, provider } = await makeProvider();

    // Utterance A.
    session.result([
      { text: "first utterance", confidence: 0.9, is_final: false, speaker: "1" },
    ]);
    session.endpoint();

    // Utterance B (after a commit, a fresh id is minted lazily on next token).
    session.result([
      { text: "second utterance", confidence: 0.9, is_final: false, speaker: "1" },
    ]);
    session.endpoint();
    await wait(5);

    const finals = events.filter((e) => e.isFinal);
    expect(finals.length).toBe(2);
    expect(finals[0]!.text).toBe("first utterance");
    expect(finals[1]!.text).toBe("second utterance");
    // Distinct utterances → distinct ids.
    expect(finals[0]!.utteranceId).not.toBe(finals[1]!.utteranceId);

    await provider.close();
  });

  test("merges a repeated rolling window after endpoint instead of emitting a duplicate utterance", async () => {
    const { session, events, provider } = await makeProvider();

    session.result([
      { text: "Can you hear me?", confidence: 0.9, is_final: false, speaker: "1" },
    ]);
    const utteranceId = events.at(-1)!.utteranceId;

    // Soniox can fire an endpoint, then keep the previous words in the next
    // rolling window. This is the exact shape that produced a duplicate local
    // captions card in E2E testing.
    session.endpoint();
    session.result([
      { text: " Can", confidence: 0.9, is_final: false, speaker: "1" },
    ]);
    session.result([
      {
        text: " Can you hear me? What did you do?",
        confidence: 0.9,
        is_final: false,
        speaker: "1",
      },
    ]);
    session.endpoint();
    await wait(5);

    const finals = events.filter((e) => e.isFinal);
    expect(finals.length).toBe(1);
    expect(finals[0]!.utteranceId).toBe(utteranceId);
    expect(finals[0]!.text).toBe("Can you hear me? What did you do?");

    const ids = new Set(events.map((e) => e.utteranceId));
    expect(ids.size).toBe(1);

    await provider.close();
  });

  test("keeps fuller interim when Soniox later emits a shorter finalized window", async () => {
    const { session, events, provider } = await makeProvider();

    const fullText =
      "Two app fan out test, local captions and local merge should both receive this final transcript.";
    const regressedText =
      "Two app fan out test, local cap both receive this final transcript.";

    session.result([
      { text: fullText, confidence: 0.9, is_final: false, speaker: "1" },
    ]);
    session.result([
      { text: regressedText, confidence: 0.9, is_final: true, speaker: "1" },
    ]);
    session.endpoint();
    await wait(5);

    expect(events.some((e) => e.text === regressedText)).toBe(false);
    expect(events.at(-1)).toMatchObject({
      text: fullText,
      isFinal: true,
    });

    await provider.close();
  });

  test("does not reuse the first utterance id across provider instances with the same scope", async () => {
    const sessionA = new FakeSession();
    const eventsA: TranscriptEvent[] = [];
    const providerA = await createSonioxProvider({
      scope: "user_test",
      language: "auto",
      client: fakeClient(sessionA) as never,
      onTranscript: (e) => eventsA.push(e),
    });

    const sessionB = new FakeSession();
    const eventsB: TranscriptEvent[] = [];
    const providerB = await createSonioxProvider({
      scope: "user_test",
      language: "auto",
      client: fakeClient(sessionB) as never,
      onTranscript: (e) => eventsB.push(e),
    });

    sessionA.result([
      { text: "first provider", confidence: 0.9, is_final: false, speaker: "1" },
    ]);
    sessionB.result([
      { text: "second provider", confidence: 0.9, is_final: false, speaker: "1" },
    ]);

    expect(eventsA[0]!.utteranceId).toBeDefined();
    expect(eventsB[0]!.utteranceId).toBeDefined();
    expect(eventsA[0]!.utteranceId).not.toBe(eventsB[0]!.utteranceId);

    await providerA.close();
    await providerB.close();
  });

  test("close() flushes an in-flight utterance as a single final", async () => {
    const { session, events, provider } = await makeProvider();

    session.result([
      { text: "dangling text", confidence: 0.9, is_final: false, speaker: "3" },
    ]);

    // No endpoint — detach mid-utterance. close() should commit it once.
    await provider.close();

    const finals = events.filter((e) => e.isFinal);
    expect(finals.length).toBe(1);
    expect(finals[0]!.text).toBe("dangling text");
  });
});

describe("SonioxProvider audio-gap pause/resume", () => {
  test("auto-pauses after an idle audio gap and commits buffered interim text", async () => {
    await withFastGapConfig(async () => {
      const { session, events, provider } = await makeProvider();

      session.result([
        { text: "pending words", confidence: 0.9, is_final: false, speaker: "1" },
      ]);
      const utteranceId = events.at(-1)!.utteranceId;

      await wait(50);

      expect(session.pauseCount).toBe(1);
      const finals = events.filter((e) => e.isFinal);
      expect(finals.length).toBe(1);
      expect(finals[0]!.text).toBe("pending words");
      expect(finals[0]!.utteranceId).toBe(utteranceId);

      await provider.close();
    });
  });

  test("resumes before sending the first audio chunk after an idle pause", async () => {
    await withFastGapConfig(async () => {
      const { session, provider } = await makeProvider();

      await wait(50);
      expect(session.pauseCount).toBe(1);

      provider.writeAudio(new Int16Array([1, 2, 3, 4]));

      expect(session.resumeCount).toBe(1);
      expect(session.sendAudioCount).toBe(1);

      await provider.close();
    });
  });

  test("does not auto-pause repeatedly while already paused", async () => {
    await withFastGapConfig(async () => {
      const { session, provider } = await makeProvider();

    await wait(80);

      expect(session.pauseCount).toBe(1);

      await provider.close();
    });
  });
});

/**
 * Self-heal: the "captions freeze after a hostile network drop" wedge.
 *
 * The underlying Soniox session can die WITHOUT our close() (network blip,
 * Soniox idle timeout). The provider object stays in the worker's per-user
 * provider map, keyed by subscription identity, and the worker's reconcile is
 * idempotent by that key — so it never recreates the provider. These tests
 * assert the provider reopens its own session in place, without losing the
 * audio that arrived meanwhile, and only while audio is arriving.
 */
describe("SonioxProvider self-heal reconnect", () => {
  test("resumes transcripts after an unexpected upstream disconnect", async () => {
    const { client, sessions } = multiSessionClient();
    const events: TranscriptEvent[] = [];
    const provider = await createSonioxProvider({
      scope: "user_heal",
      language: "auto",
      client: client as never,
      onTranscript: (e) => events.push(e),
    });

    const first = sessions[0]!;
    // Audio and transcripts flow on the original session.
    provider.writeAudio(new Int16Array([1, 2, 3, 4]));
    first.result([{ text: "hello", confidence: 0.9, is_final: false, speaker: "1" }]);
    expect(events.at(-1)!.text).toBe("hello");

    // The upstream session dies unexpectedly while audio is flowing: the
    // provider reopens at once.
    first.disconnect();
    await until(() => sessions.length >= 2);
    expect(sessions.length).toBe(2);
    const second = sessions[1]!;
    expect(second.connectCount).toBe(1);

    // Audio after the heal reaches the NEW session, and its transcripts reach
    // the consumer — captions resume, no restart needed.
    provider.writeAudio(new Int16Array([1, 2, 3, 4]));
    expect(second.sendAudioCount).toBe(1);
    second.result([{ text: "world", confidence: 0.9, is_final: false, speaker: "1" }]);
    expect(events.at(-1)!.text).toBe("world");

    await provider.close();
  });

  test("buffers the frames that arrive while it reconnects and replays them in order", async () => {
    const { client, sessions, sent } = recordingClient();
    let releaseConnect: () => void = () => {};
    const provider = await createSonioxProvider({
      scope: "user_replay",
      language: "auto",
      client: client as never,
      onTranscript: () => {},
    });
    provider.writeAudio(new Int16Array([1]));

    // The replacement's connect hangs until released, like a slow handshake.
    nextConnectGate = new Promise<void>((resolve) => (releaseConnect = resolve));
    sessions[0]!.disconnect();
    provider.writeAudio(new Int16Array([2]));
    provider.writeAudio(new Int16Array([3]));
    await until(() => sessions.length >= 2);
    expect(sessions.length).toBe(2);
    expect(sent.get(sessions[1]!) ?? []).toEqual([]);

    releaseConnect();
    await until(() => (sent.get(sessions[1]!)?.length ?? 0) >= 2);
    provider.writeAudio(new Int16Array([4]));
    // Nothing is lost and nothing is reordered: the dead session took [1], the
    // new one the buffered [2, 3] and then live [4].
    expect(sent.get(sessions[0]!)).toEqual([1]);
    expect(sent.get(sessions[1]!)).toEqual([2, 3, 4]);

    await provider.close();
  });

  test("keeps the buffered frames for the next session when the replay itself fails", async () => {
    const { client, sessions, sent } = recordingClient();
    let releaseConnect: () => void = () => {};
    const provider = await createSonioxProvider({
      scope: "user_replay_fail",
      language: "auto",
      client: client as never,
      onTranscript: () => {},
      onError: () => {},
    });
    provider.writeAudio(new Int16Array([1]));

    nextConnectGate = new Promise<void>((resolve) => (releaseConnect = resolve));
    sessions[0]!.disconnect();
    provider.writeAudio(new Int16Array([2]));
    provider.writeAudio(new Int16Array([3]));
    await until(() => sessions.length >= 2);
    expect(sessions.length).toBe(2);
    // The replacement connects, then its socket dies on the first replayed frame.
    const record = sessions[1]!.sendAudio;
    sessions[1]!.sendAudio = () => {
      throw new Error("socket closed");
    };

    releaseConnect();
    await until(() => (sent.get(sessions[2]!)?.length ?? 0) >= 2);
    expect(sessions.length).toBe(3);
    sessions[1]!.sendAudio = record;
    provider.writeAudio(new Int16Array([4]));
    // The third session gets everything the second one couldn't take, in order.
    expect(sent.get(sessions[1]!) ?? []).toEqual([]);
    expect(sent.get(sessions[2]!)).toEqual([2, 3, 4]);

    await provider.close();
  });

  test("stays dormant after a drop with no audio arriving, instead of reconnecting in a loop", async () => {
    // The prod loop: Soniox drops a session that gets no audio ("No audio
    // received"), the provider reconnected at once, and the counter reset on
    // every connect, so it never stopped (~1 reconnect every 0.75 s).
    const { client, sessions } = multiSessionClient();
    const provider = await createSonioxProvider({
      scope: "user_silent",
      language: "auto",
      client: client as never,
      onTranscript: () => {},
      onError: () => {},
    });
    sessions[0]!.emit("error", new Error("No audio received"));
    await wait(40);
    expect(sessions.length).toBe(1);

    // The next frame opens a session, and gets there.
    provider.writeAudio(new Int16Array([7]));
    await until(() => (sessions[1]?.sendAudioCount ?? 0) > 0);
    expect(sessions.length).toBe(2);
    expect(sessions[1]!.sendAudioCount).toBe(1);

    await provider.close();
  });

  test("retries with backoff when a reconnect attempt fails, then succeeds", async () => {
    // Mint sessions where the FIRST replacement's connect() rejects once, so the
    // self-heal loop must back off and try again before it gets a live session.
    const sessions: FakeSession[] = [];
    let nextFailCount = 0;
    const client = {
      realtime: {
        stt: () => {
          const s = new FakeSession();
          s.failNextConnects = nextFailCount;
          nextFailCount = 0;
          sessions.push(s);
          return s;
        },
      },
    };
    const errors: Error[] = [];
    const provider = await createSonioxProvider({
      scope: "user_retry",
      language: "auto",
      client: client as never,
      onTranscript: () => {},
      onError: (e) => errors.push(e),
    });

    const first = sessions[0]!;
    provider.writeAudio(new Int16Array([1, 2]));
    // Arm the next-built session to fail its first connect, then drop the live
    // one. Heal builds replacement #1 (connect rejects) → backs off → builds
    // replacement #2 (connect ok), which gets the frame buffered meanwhile.
    nextFailCount = 1;
    first.disconnect();
    provider.writeAudio(new Int16Array([3]));

    await until(() => (sessions[2]?.sendAudioCount ?? 0) > 0);

    expect(sessions.length).toBe(3);
    expect(errors.length).toBe(0);
    const last = sessions.at(-1)!;
    expect(last.sendAudioCount).toBe(1);
    provider.writeAudio(new Int16Array([4]));
    expect(last.sendAudioCount).toBe(2);

    await provider.close();
  });

  test("gives up after max unhealthy sessions in a row, even when each one connects", async () => {
    // Every replacement connects, then dies before a result: a bare connect
    // must not reset the count (soniox.ts used to reset it there).
    const { client, sessions } = multiSessionClient();
    const errors: Error[] = [];
    const provider = await createSonioxProvider({
      scope: "user_giveup",
      language: "auto",
      client: client as never,
      onTranscript: () => {},
      onError: (e) => errors.push(e),
    });

    await killUnhealthySessionsUntilGiveUp(provider, sessions, errors);

    // It stays stopped through the cooldown (300 s by default): a frame opens nothing.
    provider.writeAudio(new Int16Array([1]));
    await wait(20);
    expect(sessions.length).toBe(5);

    await provider.close();
  });

  test("tries again once the cooldown after giving up has passed", async () => {
    // The cooldown runs on Date.now(), so the test sets the clock instead of
    // sleeping through it: a busy CI machine can then neither stall past the
    // cooldown before the check inside it, nor leave the give-up unreached.
    const prev = process.env.SONIOX_RECONNECT_COOLDOWN_MS;
    const cooldownMs = 300_000;
    process.env.SONIOX_RECONNECT_COOLDOWN_MS = String(cooldownMs);
    const start = new Date("2026-01-01T00:00:00Z").getTime();
    setSystemTime(new Date(start));
    let provider: Awaited<ReturnType<typeof createSonioxProvider>> | undefined;
    try {
      const { client, sessions } = multiSessionClient();
      const errors: Error[] = [];
      provider = await createSonioxProvider({
        scope: "user_cooldown",
        language: "auto",
        client: client as never,
        onTranscript: () => {},
        onError: (e) => errors.push(e),
      });

      await killUnhealthySessionsUntilGiveUp(provider, sessions, errors);
      // The backoff between those sessions moved the fake clock on from
      // `start`; the cooldown counts from the give-up, at the fifth drop.
      const gaveUpAt = Date.now();

      // Until the last millisecond of the cooldown, a frame opens nothing.
      setSystemTime(new Date(gaveUpAt + cooldownMs - 1));
      provider.writeAudio(new Int16Array([1]));
      await wait(20);
      expect(sessions.length).toBe(5);

      // Once it has passed, the next frame opens a session and reaches it.
      setSystemTime(new Date(gaveUpAt + cooldownMs));
      provider.writeAudio(new Int16Array([1]));
      await until(() => sessions.length > 5 && sessions[5]!.sendAudioCount > 0);
      expect(sessions.length).toBe(6);
      expect(sessions[5]!.sendAudioCount).toBe(1);
    } finally {
      await provider?.close();
      setSystemTime();
      if (prev == null) delete process.env.SONIOX_RECONNECT_COOLDOWN_MS;
      else process.env.SONIOX_RECONNECT_COOLDOWN_MS = prev;
    }
  });

  test("a session that produced a result resets the retry count", async () => {
    const { client, sessions } = multiSessionClient();
    const errors: Error[] = [];
    const provider = await createSonioxProvider({
      scope: "user_healthy",
      language: "auto",
      client: client as never,
      onTranscript: () => {},
      onError: (e) => errors.push(e),
    });
    // Twelve drops, each after a result: none counts toward giving up.
    for (let i = 0; i < 12; i++) {
      provider.writeAudio(new Int16Array([1]));
      sessions.at(-1)!.result([{ text: "hi", confidence: 0.9, is_final: false }]);
      sessions.at(-1)!.disconnect();
      await until(() => sessions.length >= i + 2);
    }
    expect(sessions.length).toBe(13);
    expect(errors.length).toBe(0);

    await provider.close();
  });

  test("does NOT reconnect on an expected close()", async () => {
    const { client, sessions } = multiSessionClient();
    const provider = await createSonioxProvider({
      scope: "user_close",
      language: "auto",
      client: client as never,
      onTranscript: () => {},
    });

    provider.writeAudio(new Int16Array([1]));
    // close() finishes the session, which fires a `disconnected` on the real
    // SDK. That expected disconnect must NOT spin up a replacement session.
    await provider.close();
    sessions[0]!.disconnect(); // late teardown event, post-close
    provider.writeAudio(new Int16Array([1]));
    await wait(30);

    expect(sessions.length).toBe(1);
  });
});

/**
 * Idle close: Soniox bills a session for every second it is open, paused or
 * not, and half of prod's billed hours had no audio arriving at all. A session
 * with no audio for SONIOX_IDLE_CLOSE_MS is closed; the next frame opens a new
 * one without losing words.
 */
describe("SonioxProvider idle close", () => {
  async function withIdleClose<T>(fn: () => Promise<T>): Promise<T> {
    const prev = process.env.SONIOX_IDLE_CLOSE_MS;
    process.env.SONIOX_IDLE_CLOSE_MS = "60";
    try {
      return await withFastGapConfig(fn);
    } finally {
      if (prev == null) delete process.env.SONIOX_IDLE_CLOSE_MS;
      else process.env.SONIOX_IDLE_CLOSE_MS = prev;
    }
  }

  test("the \"No audio received\" Soniox sends while it idle-closes is not an error", async () => {
    await withIdleClose(async () => {
      const { client, sessions } = multiSessionClient();
      const errors: Error[] = [];
      const provider = await createSonioxProvider({
        scope: "user_idle_noaudio",
        language: "auto",
        client: client as never,
        onTranscript: () => {},
        onError: (e) => errors.push(e),
      });
      const s = sessions[0]!;
      s.finish = async () => {
        s.emit("error", new Error("No audio received."));
        s.emit("disconnected", "closed");
      };
      provider.writeAudio(new Int16Array([1]));

      await wait(120);

      expect(s.closeCount).toBe(1);
      expect(errors).toEqual([]);
      // Nothing reopened on the error, and the next frame still does.
      expect(sessions.length).toBe(1);
      provider.writeAudio(new Int16Array([2]));
      await wait(10);
      expect(sessions.length).toBe(2);

      await provider.close();
    });
  });

  test("closes a session that gets no audio, committing its utterance first", async () => {
    await withIdleClose(async () => {
      const { client, sessions } = multiSessionClient();
      const events: TranscriptEvent[] = [];
      const errors: Error[] = [];
      const provider = await createSonioxProvider({
        scope: "user_idle",
        language: "auto",
        client: client as never,
        onTranscript: (e) => events.push(e),
        onError: (e) => errors.push(e),
      });
      provider.writeAudio(new Int16Array([1]));
      sessions[0]!.result([{ text: "last words", confidence: 0.9, is_final: false }]);

      await wait(120);

      // Paused at the 2 s gap (20 ms here), then closed at the idle limit.
      expect(sessions[0]!.pauseCount).toBe(1);
      expect(sessions[0]!.closeCount).toBe(1);
      expect(sessions.length).toBe(1);
      const finals = events.filter((e) => e.isFinal);
      expect(finals.map((e) => e.text)).toEqual(["last words"]);
      // Subscribers see no error: closing for silence is not a failure.
      expect(errors.length).toBe(0);

      await provider.close();
    });
  });

  test("commits the tokens finish() returns into the same caption, not a second one", async () => {
    // An idle limit below the gap pause, so the utterance is still in flight
    // (no finalize) when the session is closed, and Soniox's answer to
    // finish() carries its last tokens.
    await withIdleClose(async () => {
      const prevThreshold = process.env.SONIOX_AUDIO_GAP_THRESHOLD_MS;
      process.env.SONIOX_AUDIO_GAP_THRESHOLD_MS = "1000";
      try {
        const { client, sessions } = multiSessionClient();
        const events: TranscriptEvent[] = [];
        const provider = await createSonioxProvider({
          scope: "user_idle_drain",
          language: "auto",
          client: client as never,
          onTranscript: (e) => events.push(e),
          onError: () => {},
        });
        const s = sessions[0]!;
        s.finish = async () => {
          s.result([{ text: "Hello world", confidence: 0.9, is_final: true }]);
          s.emit("finished");
        };
        provider.writeAudio(new Int16Array([1]));
        s.result([{ text: "Hello", confidence: 0.9, is_final: false }]);

        await wait(120);

        expect(s.pauseCount).toBe(0);
        expect(s.closeCount).toBe(1);
        const finals = events.filter((e) => e.isFinal);
        expect(finals.map((e) => e.text)).toEqual(["Hello world"]);
        // The interim and its final are one caption.
        expect(new Set(events.map((e) => e.utteranceId)).size).toBe(1);

        await provider.close();
      } finally {
        process.env.SONIOX_AUDIO_GAP_THRESHOLD_MS = prevThreshold;
      }
    });
  });

  test("close() commits the tokens finish() returns into the same caption", async () => {
    const { client, sessions } = multiSessionClient();
    const events: TranscriptEvent[] = [];
    const provider = await createSonioxProvider({
      scope: "user_close_drain",
      language: "auto",
      client: client as never,
      onTranscript: (e) => events.push(e),
    });
    const s = sessions[0]!;
    s.finish = async () => {
      s.result([{ text: "Goodbye now", confidence: 0.9, is_final: true }]);
      s.emit("finished");
    };
    provider.writeAudio(new Int16Array([1]));
    s.result([{ text: "Goodbye", confidence: 0.9, is_final: false }]);
    await provider.close();

    expect(events.filter((e) => e.isFinal).map((e) => e.text)).toEqual(["Goodbye now"]);
    expect(new Set(events.map((e) => e.utteranceId)).size).toBe(1);
  });

  test("reopens on the next frame and replays what arrived while connecting", async () => {
    await withIdleClose(async () => {
      const { client, sessions, sent } = recordingClient();
      const events: TranscriptEvent[] = [];
      const provider = await createSonioxProvider({
        scope: "user_reopen",
        language: "auto",
        client: client as never,
        onTranscript: (e) => events.push(e),
      });
      await wait(120);
      expect(sessions[0]!.closeCount).toBe(1);

      let releaseConnect: () => void = () => {};
      nextConnectGate = new Promise<void>((resolve) => (releaseConnect = resolve));
      provider.writeAudio(new Int16Array([10]));
      await wait(5);
      // Frames written while the connect is in flight open nothing more.
      provider.writeAudio(new Int16Array([11]));
      await wait(5);
      expect(sessions.length).toBe(2);
      releaseConnect();
      await wait(5);
      provider.writeAudio(new Int16Array([12]));

      expect(sent.get(sessions[1]!)).toEqual([10, 11, 12]);
      sessions[1]!.result([{ text: "first words", confidence: 0.9, is_final: false }]);
      expect(events.at(-1)!.text).toBe("first words");

      await provider.close();
    });
  });

  test("keeps a session open while audio keeps coming", async () => {
    await withIdleClose(async () => {
      const { client, sessions } = multiSessionClient();
      const provider = await createSonioxProvider({
        scope: "user_busy",
        language: "auto",
        client: client as never,
        onTranscript: () => {},
      });
      const pump = setInterval(() => provider.writeAudio(new Int16Array([1])), 5);
      await wait(150);
      clearInterval(pump);
      expect(sessions.length).toBe(1);
      expect(sessions[0]!.closeCount).toBe(0);
      await provider.close();
    });
  });

  test("SONIOX_IDLE_CLOSE_MS=0 keeps the old pause-only behavior", async () => {
    const prev = process.env.SONIOX_IDLE_CLOSE_MS;
    process.env.SONIOX_IDLE_CLOSE_MS = "0";
    try {
      await withFastGapConfig(async () => {
        const { client, sessions } = multiSessionClient();
        const provider = await createSonioxProvider({
          scope: "user_noidle",
          language: "auto",
          client: client as never,
          onTranscript: () => {},
        });
        await wait(120);
        expect(sessions[0]!.pauseCount).toBe(1);
        expect(sessions[0]!.closeCount).toBe(0);
        await provider.close();
      });
    } finally {
      if (prev == null) delete process.env.SONIOX_IDLE_CLOSE_MS;
      else process.env.SONIOX_IDLE_CLOSE_MS = prev;
    }
  });
});

describe("Soniox client_reference_id", () => {
  test("names the deployment and the subscription, capped at 256 characters", () => {
    expect(sonioxClientReferenceId("prod", "t:a:en")).toBe("prod:t:a:en");
    expect(sonioxClientReferenceId("staging", "x:a:>ko-KR")).toBe("staging:x:a:>ko-KR");
    expect(sonioxClientReferenceId("dev", "t:a:" + "en,".repeat(200)).length).toBe(256);
  });

  test("is sent with every session the provider opens", async () => {
    const configs: unknown[] = [];
    const sessions: FakeSession[] = [];
    const client = {
      realtime: {
        stt: (config: unknown) => {
          configs.push(config);
          const s = new FakeSession();
          sessions.push(s);
          return s;
        },
      },
    };
    const provider = await createSonioxProvider({
      scope: "user_ref",
      language: "auto",
      client: client as never,
      clientReferenceId: "prod:t:a:",
      onTranscript: () => {},
    });
    provider.writeAudio(new Int16Array([1]));
    sessions[0]!.disconnect();
    await wait(20);
    expect(configs.length).toBe(2);
    for (const config of configs) {
      expect((config as { client_reference_id?: string }).client_reference_id).toBe("prod:t:a:");
    }
    await provider.close();
  });
});

/**
 * When set, the next session's connect() waits for this promise. Lets a test
 * hold a reconnect in flight and write audio meanwhile.
 */
let nextConnectGate: Promise<void> | null = null;

/**
 * A client whose sessions record the first sample of every frame sent to
 * them, so a test can check order and loss across a reopen.
 */
function recordingClient(): { client: any; sessions: FakeSession[]; sent: Map<FakeSession, number[]> } {
  const sessions: FakeSession[] = [];
  const sent = new Map<FakeSession, number[]>();
  const client = {
    realtime: {
      stt: () => {
        const s = new FakeSession();
        const gate = nextConnectGate;
        nextConnectGate = null;
        const connect = s.connect.bind(s);
        s.connect = async () => {
          if (gate) await gate;
          await connect();
        };
        s.sendAudio = (bytes?: Uint8Array) => {
          s.sendAudioCount += 1;
          const samples = new Int16Array(bytes!.buffer, bytes!.byteOffset, bytes!.byteLength / 2);
          sent.set(s, [...(sent.get(s) ?? []), samples[0]!]);
        };
        sessions.push(s);
        return s;
      },
    },
  };
  return { client, sessions, sent };
}
