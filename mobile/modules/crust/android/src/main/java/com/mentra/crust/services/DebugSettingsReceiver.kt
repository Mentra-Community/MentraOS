package com.mentra.crust.services

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * A test run provides the app's debug settings whole, with Gallery's Save to Camera Roll (auto_save_to_camera_roll),
 * over adb, without the screens:
 *
 *   adb shell am broadcast -n <package>/com.mentra.crust.services.DebugSettingsReceiver \
 *     -a com.mentra.DEBUG_SETTINGS --es json '{"debug_mode":true}'
 *
 * The app's JS (DebugSettings effect) makes those settings exactly that document, defaults for what it leaves out,
 * and the broadcast's result is 1 with the settings it now holds as JSON, or 2 with why it did not. The manifest
 * guards it with android.permission.DUMP, which only the shell and the system hold: an adb host the phone trusts, which
 * can already set the same values by tapping through the app's screens, in any build.
 */
class DebugSettingsReceiver : BroadcastReceiver() {
  companion object {
    const val EVENT = "debug_settings"
    private const val ACTION = "com.mentra.DEBUG_SETTINGS"
    private const val TAG = "DebugSettings"
    private const val TIMEOUT_MS = 8000L
    private const val HELD = 1
    private const val REFUSED = 2

    @Volatile var emitter: ((Map<String, Any>) -> Unit)? = null
    private val waiting = ConcurrentHashMap<String, (Int, String) -> Unit>()

    /** The JS's answer to request `id`: the settings it holds, or why it did not take the document. */
    fun answer(id: String, held: String?, error: String?) {
      waiting.remove(id)?.invoke(if (held != null) HELD else REFUSED, held ?: error ?: "no answer")
    }
  }

  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != ACTION) return
    val json = intent.getStringExtra("json")
    val emit = emitter
    val refusal = when {
      json == null -> "no json extra"
      emit == null -> "the app's JS is not running: open the app first"
      else -> null
    }
    if (refusal != null) {
      setResult(REFUSED, refusal, null)
      return
    }
    val pending = goAsync()
    val id = UUID.randomUUID().toString()
    waiting[id] = { code, data ->
      Log.i(TAG, if (code == HELD) "holds $data" else "refused: $data")
      pending.setResult(code, data, null)
      pending.finish()
    }
    Handler(Looper.getMainLooper()).postDelayed({ answer(id, null, "the app's JS did not answer within ${TIMEOUT_MS / 1000} s") }, TIMEOUT_MS)
    try {
      emit!!(mapOf("id" to id, "json" to json!!))
    } catch (e: Exception) {
      answer(id, null, "could not reach the app's JS: ${e.message}")
    }
  }
}
