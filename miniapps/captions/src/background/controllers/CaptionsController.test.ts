import {afterEach, describe, expect, mock, test} from "bun:test"

import {DEFAULT_CAPTION_TIMEOUT_SECONDS} from "../../shared/types"
import {CaptionsController, isSupportedCaptionTimeoutSeconds} from "./CaptionsController"

describe("CaptionsController caption position", () => {
  test("sends source text and line preferences, leaving fitting to the host", async () => {
    const render = mock(() =>
      Promise.resolve({
        status: "displayed",
        textLayout: {
          caption: {
            lines: [{text: "newest words", start: 12, end: 24}],
            lineStarts: [0, 12],
            capacity: 3,
            truncated: true,
          },
        },
      }),
    )
    const controller = new CaptionsController({
      capabilities: {display: {width: 500, height: 220, canPosition: true}},
      display: {render},
    } as never) as unknown as {
      settings: {captionPosition: string; displayWidth: number; displayLines: number}
      ui: {send: ReturnType<typeof mock>}
      showOnGlasses: (text: string, final: boolean) => void
      lastDisplayPreview: {text: string; isFinal: boolean}
    }
    controller.settings.captionPosition = "bottom"
    controller.settings.displayWidth = 2
    controller.ui = {send: mock(() => {})}
    controller.showOnGlasses("older words newest words", false)
    await Promise.resolve()
    expect(render).toHaveBeenCalledWith(
      [
        {
          type: "text",
          id: "caption",
          box: {x: 0, y: 0, w: 500, h: 220},
          text: "older words newest words",
          style: {maxLines: 3, textWindow: "end", breakMode: "word", verticalAlign: "bottom"},
        },
      ],
      {includeTextLayout: true},
    )
    expect(controller.lastDisplayPreview).toMatchObject({text: "newest words", isFinal: false})
  })

  test("position changes preserve interim source and ignore stale render feedback", async () => {
    const resolve: Array<(value: unknown) => void> = []
    const render = mock(() => new Promise((done) => resolve.push(done)))
    const controller = new CaptionsController({
      capabilities: {display: {width: 576, height: 288, canPosition: true}},
      display: {render},
      storage: {set: mock(() => Promise.resolve())},
    } as never) as unknown as {
      ui: {send: ReturnType<typeof mock>}
      showOnGlasses: (text: string, final: boolean) => void
      setCaptionPosition: (position: "bottom") => Promise<void>
      lastDisplayPreview: {text: string}
    }
    controller.ui = {send: mock(() => {})}
    controller.showOnGlasses("interim words", false)
    await controller.setCaptionPosition("bottom")
    const feedback = (text: string) => ({textLayout: {caption: {lines: [{text}]}}})
    resolve[1](feedback("latest"))
    await Promise.resolve()
    resolve[0](feedback("stale"))
    await Promise.resolve()
    expect(controller.lastDisplayPreview.text).toBe("latest")
    expect(render.mock.calls[1][0][0].text).toBe("interim words")
    expect(render.mock.calls[1][0][0].style.verticalAlign).toBe("bottom")
  })

  test("restores bottom and defaults unknown stored values to top", async () => {
    const bottomController = new CaptionsController({
      storage: {get: mock((key: string) => Promise.resolve(key === "captionPosition" ? "bottom" : null))},
    } as never) as unknown as {
      settings: {captionPosition: string}
      loadSettings: () => Promise<void>
    }
    await bottomController.loadSettings()
    expect(bottomController.settings.captionPosition).toBe("bottom")

    const invalidController = new CaptionsController({
      storage: {get: mock((key: string) => Promise.resolve(key === "captionPosition" ? "middle" : null))},
    } as never) as unknown as {
      settings: {captionPosition: string}
      loadSettings: () => Promise<void>
    }
    await invalidController.loadSettings()
    expect(invalidController.settings.captionPosition).toBe("top")
  })
})

describe("CaptionsController caption timeout", () => {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout

  afterEach(() => {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  })

  test("supports each timeout preset and rejects arbitrary values", () => {
    expect([3, 5, 10, 30, 40].every(isSupportedCaptionTimeoutSeconds)).toBe(true)
    expect(isSupportedCaptionTimeoutSeconds(0)).toBe(false)
    expect(isSupportedCaptionTimeoutSeconds(4)).toBe(false)
    expect(isSupportedCaptionTimeoutSeconds(60)).toBe(false)
  })

  test("uses the configured timeout before clearing the glasses", () => {
    let scheduledCallback: (() => void) | undefined
    let scheduledDelay: number | undefined
    globalThis.setTimeout = ((callback: () => void, delay?: number) => {
      scheduledCallback = callback
      scheduledDelay = delay
      return 1 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    globalThis.clearTimeout = mock(() => {}) as unknown as typeof clearTimeout

    const clearFormatter = mock(() => {})
    const render = mock(() => Promise.resolve({status: "displayed" as const}))
    const controller = new CaptionsController({display: {render}} as never) as unknown as {
      settings: {captionTimeoutSeconds: number}
      formatter: {clear: () => void}
      lastSpeakerId: string | undefined
      resetInactivityTimer: () => void
    }
    controller.settings.captionTimeoutSeconds = 5
    controller.formatter = {clear: clearFormatter}
    controller.lastSpeakerId = "1"

    controller.resetInactivityTimer()

    expect(scheduledDelay).toBe(5000)
    expect(clearFormatter).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()

    scheduledCallback?.()

    expect(clearFormatter).toHaveBeenCalledTimes(1)
    expect(render).toHaveBeenCalledWith([])
    expect(controller.lastSpeakerId).toBeUndefined()
  })

  test("preserves the existing 40-second default", () => {
    expect(DEFAULT_CAPTION_TIMEOUT_SECONDS).toBe(40)
  })
})

describe("CaptionsController offline speech to text", () => {
  test("restores the persisted setting", async () => {
    const get = mock((key: string) => Promise.resolve(key === "useOfflineStt" ? "true" : null))
    const controller = new CaptionsController({
      storage: {get},
    } as never) as unknown as {
      settings: {useOfflineStt: boolean}
      loadSettings: () => Promise<void>
    }

    await controller.loadSettings()

    expect(controller.settings.useOfflineStt).toBe(true)
  })

  test("persists the setting and rebuilds the subscription on-device only", async () => {
    const previousCleanup = mock(() => {})
    const nextCleanup = mock(() => {})
    const on = mock((_handler: (data: unknown) => void, _options?: {processing?: string}) => nextCleanup)
    const set = mock(() => Promise.resolve())
    const send = mock(() => {})

    const controller = new CaptionsController({
      storage: {set},
      transcription: {
        configure: mock(() => Promise.resolve()),
        on,
      },
    } as never) as unknown as {
      settings: {useOfflineStt: boolean}
      ui: {send: typeof send}
      transcriptionCleanup: () => void
      setUseOfflineStt: (enabled: boolean) => Promise<void>
    }
    controller.ui = {send}
    controller.transcriptionCleanup = previousCleanup

    await controller.setUseOfflineStt(true)

    expect(previousCleanup).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith("useOfflineStt", "true")
    expect(on).toHaveBeenCalledTimes(1)
    expect(on.mock.calls[0]?.[1]).toEqual({processing: "localOnly"})
    expect(send).toHaveBeenCalledWith("captions:settings-update", expect.objectContaining({useOfflineStt: true}))
  })

  test("returns to cloud transcription when the setting is disabled", async () => {
    const on = mock((_handler: (data: unknown) => void, _options?: {processing?: string}) => mock(() => {}))
    const controller = new CaptionsController({
      storage: {set: mock(() => Promise.resolve())},
      transcription: {
        configure: mock(() => Promise.resolve()),
        on,
      },
    } as never) as unknown as {
      settings: {useOfflineStt: boolean}
      ui: {send: () => void}
      setUseOfflineStt: (enabled: boolean) => Promise<void>
    }
    controller.settings.useOfflineStt = true
    controller.ui = {send: mock(() => {})}

    await controller.setUseOfflineStt(false)

    expect(on).toHaveBeenCalledTimes(1)
    expect(on.mock.calls[0]?.[1]).toEqual({})
  })

  test("uses the local model for a selected language", () => {
    const forLanguage = mock(
      (_language: string, _handler: (data: unknown) => void, _options?: {processing?: string}) => mock(() => {}),
    )
    const controller = new CaptionsController({
      transcription: {
        configure: mock(() => Promise.resolve()),
        forLanguage,
      },
    } as never) as unknown as {
      settings: {
        language: string
        languageHints: string[]
        useOfflineStt: boolean
      }
      subscribeTranscription: () => void
    }
    controller.settings.language = "fr-FR"
    controller.settings.languageHints = []
    controller.settings.useOfflineStt = true

    controller.subscribeTranscription()

    expect(forLanguage).toHaveBeenCalledTimes(1)
    expect(forLanguage.mock.calls[0]?.[0]).toBe("fr-FR")
    expect(forLanguage.mock.calls[0]?.[2]).toEqual({processing: "localOnly"})
  })
})

describe("CaptionsController offline model status", () => {
  test("forwards the phone's on-device model state to the UI and keeps it for the snapshot", () => {
    let report: (status: unknown) => void = () => {}
    const send = mock(() => {})
    const controller = new CaptionsController({
      transcription: {
        onModelStatus: mock((handler: (status: unknown) => void) => {
          report = handler
          return () => {}
        }),
      },
    } as never) as unknown as {
      settings: {useOfflineStt: boolean}
      ui: {send: typeof send}
      subscribeOfflineModelStatus: () => void
      sendSnapshot: () => void
      getDisplayCapabilities: () => unknown
    }
    controller.ui = {send}
    controller.settings.useOfflineStt = true
    controller.getDisplayCapabilities = () => ({canPosition: false})
    controller.subscribeOfflineModelStatus()

    const unavailable = {language: "en-US", state: "unavailable", reason: "No on-device speech model for ru-RU"}
    report(unavailable)
    expect(send).toHaveBeenCalledWith("captions:offline-model-status", unavailable)

    controller.sendSnapshot()
    expect(send).toHaveBeenLastCalledWith(
      "captions:snapshot",
      expect.objectContaining({offlineModelStatus: unavailable}),
    )
  })

  test("a phone without model status leaves it unknown", () => {
    const controller = new CaptionsController({transcription: {}} as never) as unknown as {
      ui: {send: () => void}
      offlineModelStatus: unknown
      subscribeOfflineModelStatus: () => void
    }
    controller.ui = {send: mock(() => {})}
    controller.subscribeOfflineModelStatus()
    expect(controller.offlineModelStatus).toBeNull()
  })
})

describe("CaptionsController speaker labels", () => {
  test("a speaker's second sentence stays on the labelled line", () => {
    const render = mock(() => Promise.resolve({status: "displayed" as const}))
    const controller = new CaptionsController({display: {render}} as never) as unknown as {
      ui: {send: ReturnType<typeof mock>}
      resetInactivityTimer: () => void
      processAndDisplay: (text: string, isFinal: boolean, speakerId?: string) => void
      currentDisplayText: string
    }
    controller.ui = {send: mock(() => {})}
    controller.resetInactivityTimer = () => {}

    controller.processAndDisplay("Hello", false, "1")
    controller.processAndDisplay("Hello.", true, "1")
    controller.processAndDisplay("How are", false, "1")
    expect(controller.currentDisplayText).toBe("[1]: Hello. How are")
    controller.processAndDisplay("How are you?", true, "1")
    expect(controller.currentDisplayText).toBe("[1]: Hello. How are you?")
  })
})
