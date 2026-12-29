package com.mentra.crust

/**
 * Watches the phone's Wi-Fi radio while the Wi-Fi panel is up, because JS timers stop while it covers Mentra: every
 * [INTERVAL_MS] until the radio reads on (then [start]'s `onEnabled`), for at most [LIMIT_MS]. [stop] ends it, as the
 * panel returning does: a radio turned on later, from quick settings, must not pull Mentra to the front.
 *
 * Main thread only: [schedule] and [cancel] are the main looper's handler.
 */
internal class WifiPanelWatch(
    private val schedule: (Runnable, Long) -> Unit,
    private val cancel: (Runnable) -> Unit,
    private val now: () -> Long,
) {
  private var tick: Runnable? = null

  val watching: Boolean
    get() = tick != null

  fun start(isWifiEnabled: () -> Boolean, onEnabled: () -> Unit) {
    stop()
    val deadline = now() + LIMIT_MS
    val next =
        object : Runnable {
          override fun run() {
            if (tick !== this) return
            when {
              isWifiEnabled() -> {
                tick = null
                onEnabled()
              }
              now() < deadline -> schedule(this, INTERVAL_MS)
              else -> tick = null
            }
          }
        }
    tick = next
    schedule(next, INTERVAL_MS)
  }

  fun stop() {
    tick?.let(cancel)
    tick = null
  }

  companion object {
    const val INTERVAL_MS = 500L
    const val LIMIT_MS = 5 * 60_000L
  }
}
