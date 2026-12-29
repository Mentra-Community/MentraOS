import {describe, expect, jest, test} from "@jest/globals"

type Listener = (event: {from: string; type: string; body: string; progressOf?: string}) => void
const mockListeners = new Set<Listener>()
const mockTransportRequest = jest.fn<(...args: unknown[]) => Promise<string>>()

jest.mock("../_private/BluetoothSdkModule", () => ({
  __esModule: true,
  default: {
    addListener: (_name: string, listener: Listener) => {
      mockListeners.add(listener)
      return {remove: () => mockListeners.delete(listener)}
    },
    transportRequest: (...args: unknown[]) => mockTransportRequest(...args),
  },
}))

// The app's jest.setup.js mocks the transport for the app's own tests; this one tests it.
jest.unmock("@mentra/bluetooth-sdk/transport")

// eslint-disable-next-line import/first, no-restricted-imports
import {GlassesError, glassesTransport} from "../transport"

const emit = (event: Parameters<Listener>[0]) => mockListeners.forEach((listener) => listener(event))

describe("the native bridge of glassesTransport()", () => {
  test("hands a request its own progress events, and none of another request's", async () => {
    const progress: unknown[] = []
    mockTransportRequest.mockImplementationOnce(async (...args) => {
      const tag = args[5] as string
      emit({from: "asg", type: "download", body: '{"percent":40}', progressOf: tag})
      emit({from: "asg", type: "download", body: '{"percent":99}', progressOf: `${tag}-other`})
      return '{"installed":true}'
    })
    const body = await glassesTransport().request("asg", "download", {}, {onProgress: (p) => progress.push(p)})
    expect(body).toEqual({installed: true})
    expect(progress).toEqual([{percent: 40}])
    expect(mockListeners.size).toBe(0)
  })

  test("rejects with the native error's code and message", async () => {
    mockTransportRequest.mockRejectedValueOnce(Object.assign(new Error("asg restarted"), {code: "peer_restarted"}))
    const error = await glassesTransport()
      .request("asg", "version")
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GlassesError)
    expect((error as GlassesError).code).toBe("peer_restarted")
    expect((error as GlassesError).message).toContain("asg restarted")
  })
})
