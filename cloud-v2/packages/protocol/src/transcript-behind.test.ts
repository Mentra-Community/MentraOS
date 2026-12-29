import { describe, expect, test } from "bun:test";
import { transcriptBehindMs, type TranscriptionToken } from "./audio";

const token = (text: string, startMs: number, endMs: number, offsetMs?: number, sessionTag = 7): TranscriptionToken => ({
  text,
  startMs,
  endMs,
  confidence: 1,
  isFinal: true,
  ...(offsetMs === undefined ? {} : { audioPosition: { sessionTag, offsetMs } }),
});

describe("transcriptBehindMs", () => {
  test("measures from the end of the last positioned token", () => {
    const tokens = [token("check", 0, 300, 10_000), token(" engine", 300, 700, 10_300), token(".", 700, 700)];
    expect(transcriptBehindMs({ sessionTag: 7, offsetMs: 12_700 }, tokens)).toBe(2000);
  });

  test("is undefined without a position on the same stream", () => {
    expect(transcriptBehindMs(null, [token("a", 0, 100, 0)])).toBeUndefined();
    expect(transcriptBehindMs({ sessionTag: 7, offsetMs: 500 }, [token("a", 0, 100)])).toBeUndefined();
    expect(transcriptBehindMs({ sessionTag: 8, offsetMs: 500 }, [token("a", 0, 100, 0)])).toBeUndefined();
  });
});
