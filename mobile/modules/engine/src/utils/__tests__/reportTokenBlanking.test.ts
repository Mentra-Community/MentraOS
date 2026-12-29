import {describe, expect, mock, test} from "bun:test"

let pauses = 0
mock.module("../timers", () => ({
  BgTimer: {
    setTimeout: (callback: () => void, delay: number) => {
      pauses++
      return setTimeout(callback, delay) as unknown as number
    },
    clearTimeout: (id: number) => clearTimeout(id),
  },
}))

const {blankTokensInLogs, blankTokensInReportData, UNCHECKED_PLACEHOLDER} = await import("../reportTokenBlanking")

const blank = (text: string) => blankTokensInReportData({text}).text
const OPAQUE = "made-up_opaque.value~0123456789+/="
const JWT = `eyJ${"h".repeat(20)}.${"p".repeat(40)}.${"s".repeat(43)}`

describe("text", () => {
  test.each([
    ["a Bearer value", `authorization: Bearer ${OPAQUE} sent`, "authorization: Bearer [REDACTED] sent"],
    [
      "a Bearer value in a JSON header",
      `{"Authorization":"bearer ${OPAQUE}"}`,
      '{"Authorization":"bearer [REDACTED]"}',
    ],
    ["a Basic value", `Authorization: Basic ${OPAQUE}`, "Authorization: Basic [REDACTED]"],
    ["a JWT on its own", `got ${JWT}, stored`, "got [REDACTED], stored"],
    ["a JWT cut off in its signature", `got ${JWT.slice(0, 80)}`, "got [REDACTED]"],
    ["a named value", `core_token=${OPAQUE}; ok`, "core_token=[REDACTED]; ok"],
    ["a spaced named value", `Refresh-Token : ${OPAQUE}`, "Refresh-Token : [REDACTED]"],
    ["JSON", `{"refresh_token":"${OPAQUE}","n":1}`, '{"refresh_token":"[REDACTED]","n":1}'],
    ["JSON inside a string", `"{\\"accessToken\\":\\"${OPAQUE}\\"}"`, '"{\\"accessToken\\":\\"[REDACTED]\\"}"'],
    [
      "a URL",
      `wss://x.example/ws?token=${OPAQUE}&v=2#session_token=${OPAQUE}`,
      "wss://x.example/ws?token=[REDACTED]&v=2#session_token=[REDACTED]",
    ],
    ["a URL inside a URL", `next=%2Fa%3Faccess_token%3D${JWT}`, "next=%2Fa%3Faccess_token%3D[REDACTED]"],
  ])("blanks %s", (_name, text, expected) => {
    expect(blank(text)).toBe(expected)
  })

  test.each([
    "LIVE: Sending coreToken to ASG client",
    "Token expires at: 1766800000000",
    "MENTRA AUTH: clearing tokens, refresh rejected after /me probe (HTTP 401)",
    '{"hasAccessToken":true,"core_token":"","displayToken":"42","tokensPerSecond":200}',
    "coreToken: undefined, bearer token was refused, authorization=provisional",
    '{"email":"person@example.com","ssid":"Home Wi-Fi","latitude":37.7749,"sessionId":"0b5f2c1e-1111-4222-8333-123456789abc"}',
    "frame eyJhIjoxLCJiIjoyLCJjIjozfQ is base64 without a signature",
    "",
  ])("leaves normal text unchanged: %s", (text) => {
    expect(blank(text)).toBe(text)
  })
})

describe("report data", () => {
  test("blanks token fields and nested text, and keeps everything else", () => {
    const context = {
      settings: {core_token: "short", theme: "dark", tokens: 3, nested: [{sessionToken: "s"}, null, 1.5, false]},
      runtime: {url: `https://x.example/?token=${OPAQUE}`, idToken: "", deviceToken: null},
      note: `Bearer ${OPAQUE}`,
    }
    const before = JSON.stringify(context)

    expect(blankTokensInReportData(context)).toEqual({
      settings: {
        core_token: "[REDACTED]",
        theme: "dark",
        tokens: 3,
        nested: [{sessionToken: "[REDACTED]"}, null, 1.5, false],
      },
      runtime: {url: "https://x.example/?token=[REDACTED]", idToken: "", deviceToken: null},
      note: "Bearer [REDACTED]",
    })
    expect(JSON.stringify(context)).toBe(before)
    expect(blankTokensInReportData(`broken, token=${OPAQUE}`)).toBe("broken, token=[REDACTED]")
  })

  test("replaces only the part that cannot be checked", () => {
    const loop: Record<string, unknown> = {secretText: OPAQUE}
    loop.self = loop
    expect(blankTokensInReportData({loop, app: {version: "3.6.0"}})).toEqual({
      loop: UNCHECKED_PLACEHOLDER,
      app: {version: "3.6.0"},
    })
  })
})

describe("logs", () => {
  const line = (message: string) => ({timestamp: 1, level: "info", source: "console", message})

  test("keeps order and fields, and replaces a message that cannot be checked", async () => {
    const unreadable = line("")
    Object.defineProperty(unreadable, "message", {
      enumerable: true,
      value: {
        toJSON() {
          throw new Error("unreadable")
        },
      },
    })
    expect(
      await blankTokensInLogs([line("first"), unreadable, {...line(`jwt ${JWT}`), metadata: {token: "t"}}]),
    ).toEqual([
      line("first"),
      line(UNCHECKED_PLACEHOLDER),
      {...line("jwt [REDACTED]"), metadata: {token: "[REDACTED]"}},
    ] as never)
  })

  test("blanks a full log of 30,000 lines quickly and gives other work its turn", async () => {
    const usual = `MANTLE: ${JSON.stringify({battery: 80, wifi: {connected: true}, id: "a".repeat(150)})}`
    const entries = Array.from({length: 30_000}, (_, i) => line(i % 10 ? usual : `"core_token":"${JWT}"`))
    pauses = 0

    const startedAt = performance.now()
    const blanked = await blankTokensInLogs(entries)

    expect(performance.now() - startedAt).toBeLessThan(3000)
    expect(pauses).toBeGreaterThan(0)
    expect(blanked).toHaveLength(entries.length)
    expect(blanked[0].message).toBe('"core_token":"[REDACTED]"')
    expect(blanked[1].message).toBe(usual)
  })

  // Quadratic patterns need minutes for these; linear ones need milliseconds.
  test.each(["eyJ-", "eyJa.", "eyJaaaaaaaaaaa.", "a", "token", "token  ", "token\\", "token=a", "Bearer ", "basic "])(
    "blanks one line of 2 MB of %j quickly",
    async (unit) => {
      const message = `token${unit.repeat(Math.ceil((2 * 1024 * 1024) / unit.length))}`
      const startedAt = performance.now()
      await blankTokensInLogs([line(message)])
      expect(performance.now() - startedAt).toBeLessThan(1000)
    },
  )
})
