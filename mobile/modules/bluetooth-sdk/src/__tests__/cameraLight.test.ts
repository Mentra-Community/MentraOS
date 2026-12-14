import {CAMERA_LIGHT_LEASE_MS, CAMERA_LIGHT_RENEW_MS, holdCameraLight} from "../camera-light"

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

/** A Bluetooth SDK whose camera-light sends are delivered, or not while `away`. */
function sdk() {
  const calls: string[] = []
  let away = false
  const fake = {
    holdCameraLightLease: async (requestId: string, durationMs: number) => {
      calls.push(`hold ${requestId} ${durationMs}`)
      if (away) throw new Error("not_delivered")
    },
    releaseCameraLight: async (requestId: string) => void calls.push(`release ${requestId}`),
  }
  return {fake, calls, setAway: (value: boolean) => (away = value)}
}
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

test("a hold renews the same lease well before it lapses and releases it once", async () => {
  const {fake, calls} = sdk()
  const hold = await holdCameraLight(fake)
  expect(calls).toEqual([`hold ${hold.requestId} ${CAMERA_LIGHT_LEASE_MS}`])
  expect(CAMERA_LIGHT_RENEW_MS * 2).toBeLessThan(CAMERA_LIGHT_LEASE_MS)

  jest.advanceTimersByTime(CAMERA_LIGHT_RENEW_MS)
  await flush()
  jest.advanceTimersByTime(CAMERA_LIGHT_RENEW_MS)
  await flush()
  expect(calls).toEqual(Array(3).fill(calls[0]))

  await hold.release()
  await hold.release()
  expect(calls.slice(3)).toEqual([`release ${hold.requestId}`])
  jest.advanceTimersByTime(CAMERA_LIGHT_RENEW_MS * 3)
  await flush()
  expect(calls.length).toBe(4)
})

test("a renewal that isn't delivered is tried again at the next one", async () => {
  const {fake, calls, setAway} = sdk()
  await holdCameraLight(fake)
  setAway(true)
  jest.advanceTimersByTime(CAMERA_LIGHT_RENEW_MS)
  await flush()
  setAway(false)
  jest.advanceTimersByTime(CAMERA_LIGHT_RENEW_MS)
  await flush()
  expect(calls.length).toBe(3)
})

test("a first hold that isn't delivered rejects", async () => {
  const {fake, setAway} = sdk()
  setAway(true)
  await expect(holdCameraLight(fake)).rejects.toThrow("not_delivered")
})
