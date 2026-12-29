const os = require("os")
const path = require("path")

/**
 * Where a computer keeps the Intune SDKs it has downloaded, for every checkout of the app on it: a fresh checkout, or a
 * CI Mac's next build, needs no download. What comes out of it is checked against the pins in intune-sdk.json.
 */
function sharedCache() {
  return path.join(os.homedir(), ".cache", "mentra", "intune-sdk")
}

/** Runs a download again when it fails, after 2, 5 and 15 seconds. */
function withRetries(run, delays = [2, 5, 15]) {
  for (const seconds of delays) {
    try {
      return run()
    } catch (error) {
      console.warn(`Intune App SDK: ${error.message.split("\n")[0]}; trying again in ${seconds} s`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000)
    }
  }
  return run()
}

module.exports = {sharedCache, withRetries}
