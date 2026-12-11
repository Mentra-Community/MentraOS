import {logBuffer} from "../../../modules/engine/src/utils/devLogging"

describe("logBuffer", () => {
  afterEach(() => {
    jest.useRealTimers()
    logBuffer.clear()
  })

  it("keeps the last 30 minutes for a report's phone log", () => {
    jest.useFakeTimers({now: 0})
    logBuffer.append({level: "info", message: "too old"})
    jest.setSystemTime(5 * 60 * 1000)
    logBuffer.append({level: "info", message: "before the problem"})
    jest.setSystemTime(30 * 60 * 1000 + 1)
    logBuffer.append({level: "info", message: "report"})

    expect(logBuffer.getRecentLogs().map((entry) => entry.message)).toEqual(["before the problem", "report"])
  })
})
