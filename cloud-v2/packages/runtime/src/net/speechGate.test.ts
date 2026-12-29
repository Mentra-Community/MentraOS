import { describe, expect, test } from "bun:test";
import { connectionAckPayloadSchema } from "@mentra/cloud-protocol";
import { phoneSpeechGate } from "./ws";

describe("connection.ack speechGate", () => {
  test("on by default, with the phone's own padding", () => {
    expect(phoneSpeechGate({})).toEqual({ enabled: true });
  });

  test("AUDIO_PHONE_SPEECH_GATE=off turns it off for every phone", () => {
    expect(phoneSpeechGate({ AUDIO_PHONE_SPEECH_GATE: "off" })).toEqual({ enabled: false });
    expect(phoneSpeechGate({ AUDIO_PHONE_SPEECH_GATE: " OFF " }).enabled).toBe(false);
    expect(phoneSpeechGate({ AUDIO_PHONE_SPEECH_GATE: "on" }).enabled).toBe(true);
  });

  test("padding overrides, ignoring values that aren't milliseconds", () => {
    expect(
      phoneSpeechGate({
        AUDIO_PHONE_SPEECH_GATE_PRE_ROLL_MS: "1000",
        AUDIO_PHONE_SPEECH_GATE_HANGOVER_MS: "1500",
      }),
    ).toEqual({ enabled: true, preRollMs: 1000, hangoverMs: 1500 });
    expect(
      phoneSpeechGate({
        AUDIO_PHONE_SPEECH_GATE_PRE_ROLL_MS: "soon",
        AUDIO_PHONE_SPEECH_GATE_HANGOVER_MS: "-1",
      }),
    ).toEqual({ enabled: true });
  });

  test("the ack validates with it, and an ack without it still validates", () => {
    const base = { sessionId: "s", negotiatedVersion: "2.0.0" };
    expect(
      connectionAckPayloadSchema.parse({ ...base, speechGate: phoneSpeechGate({}) }).speechGate,
    ).toEqual({ enabled: true });
    expect(connectionAckPayloadSchema.parse(base).speechGate).toBeUndefined();
  });
});
