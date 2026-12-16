import {describe, expect, mock, test} from "bun:test"

import {PhotoWifiPrompt} from "../PhotoWifiPrompt"

/** A phone whose Wi-Fi radio the test sets, and a sheet the test answers. */
function phone(initially: boolean | null) {
  const radio = {on: initially}
  const answers: Array<(result: {enabled: boolean | null; cancelled: boolean}) => void> = []
  const isWifiEnabled = mock(async () => radio.on)
  const requestWifiEnable = mock(
    (_reason?: string, _options?: {purpose?: "glasses-photos"}) =>
      new Promise<{enabled: boolean | null; cancelled: boolean}>((resolve) => answers.push(resolve)),
  )
  const prompt = new PhotoWifiPrompt(() => ({isWifiEnabled, requestWifiEnable}))
  return {radio, answers, isWifiEnabled, requestWifiEnable, prompt}
}

const turn = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("PhotoWifiPrompt", () => {
  test("Wi-Fi already on: nothing is asked", async () => {
    const {prompt, requestWifiEnable} = phone(true)
    expect(await prompt.ensureWifi("com.mentra.realtime")).toBe(true)
    expect(requestWifiEnable).not.toHaveBeenCalled()
  })

  test("a radio the phone can't read (iOS) is not prompted, and photos fall back", async () => {
    const {prompt, requestWifiEnable} = phone(null)
    expect(await prompt.ensureWifi("com.mentra.realtime")).toBe(false)
    expect(requestWifiEnable).not.toHaveBeenCalled()
  })

  test("Wi-Fi off: asks with the photos sheet, and the re-checked radio decides", async () => {
    const {prompt, answers, requestWifiEnable} = phone(false)
    const ensured = prompt.ensureWifi("com.mentra.realtime")
    await turn()
    expect(requestWifiEnable).toHaveBeenCalledWith(undefined, {purpose: "glasses-photos"})
    answers[0]({enabled: true, cancelled: false})
    expect(await ensured).toBe(true)
    expect(prompt.hasDeclined("com.mentra.realtime")).toBe(false)
  })

  test("not now: falls back, and the miniapp is not asked again until it closes", async () => {
    const {prompt, answers, requestWifiEnable} = phone(false)
    const first = prompt.ensureWifi("com.mentra.realtime")
    await turn()
    answers[0]({enabled: false, cancelled: true})
    expect(await first).toBe(false)
    expect(prompt.hasDeclined("com.mentra.realtime")).toBe(true)
    expect(await prompt.ensureWifi("com.mentra.realtime")).toBe(false)
    expect(requestWifiEnable).toHaveBeenCalledTimes(1)
    // Another miniapp is its own decision.
    const other = prompt.ensureWifi("com.mentra.ai")
    await turn()
    expect(requestWifiEnable).toHaveBeenCalledTimes(2)
    answers[1]({enabled: false, cancelled: true})
    await other
    // Closed and opened again: asked again.
    prompt.forget("com.mentra.realtime")
    void prompt.ensureWifi("com.mentra.realtime")
    await turn()
    expect(requestWifiEnable).toHaveBeenCalledTimes(3)
  })

  test("a decline is forgotten once Wi-Fi is on again: on is on", async () => {
    const {prompt, answers, radio} = phone(false)
    const first = prompt.ensureWifi("com.mentra.realtime")
    await turn()
    answers[0]({enabled: false, cancelled: true})
    await first
    radio.on = true
    expect(await prompt.ensureWifi("com.mentra.realtime")).toBe(true)
  })

  test("not now after turning Wi-Fi on from the quick settings still counts as on", async () => {
    const {prompt, answers, radio} = phone(false)
    const ensured = prompt.ensureWifi("com.mentra.realtime")
    await turn()
    radio.on = true
    answers[0]({enabled: false, cancelled: true})
    expect(await ensured).toBe(true)
    expect(prompt.hasDeclined("com.mentra.realtime")).toBe(false)
  })

  test("sessions asking at once share one sheet", async () => {
    const {prompt, answers, requestWifiEnable} = phone(false)
    const a = prompt.ensureWifi("com.mentra.realtime")
    const b = prompt.ensureWifi("com.mentra.realtime")
    await turn()
    expect(requestWifiEnable).toHaveBeenCalledTimes(1)
    answers[0]({enabled: true, cancelled: false})
    expect(await Promise.all([a, b])).toEqual([true, true])
  })

  test("a sheet that could not be shown (app in the background) falls back without counting as a decline", async () => {
    const isWifiEnabled = mock(async () => false)
    const requestWifiEnable = mock(async () => {
      throw Object.assign(new Error("not in the foreground"), {code: "REQUEST_ABORTED"})
    })
    const prompt = new PhotoWifiPrompt(() => ({isWifiEnabled, requestWifiEnable}))
    const heard: string[] = []
    prompt.onAnswer((_pkg, answer) => heard.push(answer))
    expect(await prompt.ensureWifi("com.mentra.realtime")).toBe(false)
    expect(prompt.hasDeclined("com.mentra.realtime")).toBe(false)
    expect(heard).toEqual(["unavailable"])
  })

  test("a host without the sheet falls back unasked, as before", async () => {
    const prompt = new PhotoWifiPrompt(() => ({isWifiEnabled: async () => false}))
    expect(await prompt.ensureWifi("com.mentra.realtime")).toBe(false)
  })
})
