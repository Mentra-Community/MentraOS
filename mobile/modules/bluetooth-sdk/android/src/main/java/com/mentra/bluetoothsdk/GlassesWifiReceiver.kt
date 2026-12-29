package com.mentra.bluetoothsdk

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import org.json.JSONObject

/**
 * Gives the connected glasses a Wi-Fi network over adb, through the app's own Bluetooth link, without the screens.
 * The lab uses it for glasses whose only adb is Wi-Fi (mentra_live_2/scripts/give-glasses-wifi.sh):
 *
 *   adb shell am broadcast -a com.mentra.GLASSES_WIFI -p <package> --es ssid <ssid> --es password <password>
 *
 * The result is 1 with the glasses' answer (the SDK's WifiStatusEvent) as JSON, or 2 with why not. Only a sender
 * holding android.permission.DUMP reaches it: the shell and the system, an adb host the phone trusts, which can already
 * type the same network into the app's Wi-Fi screen. It exists while the app's Bluetooth SDK module does, in the Mentra
 * App only: the published SDK leaves it out (build.gradle).
 */
internal class GlassesWifiReceiver(private val sdk: () -> MentraBluetoothSdk?) : BroadcastReceiver() {
  companion object {
    const val ACTION = "com.mentra.GLASSES_WIFI"
    private const val TAG = "GlassesWifi"
    private const val ANSWERED = 1
    private const val REFUSED = 2
    // Under the 60 s Android gives a background broadcast's receiver.
    private const val TIMEOUT_MS = 50_000L
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

  fun register(context: Context) {
    val filter = IntentFilter(ACTION)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.registerReceiver(this, filter, Manifest.permission.DUMP, null, Context.RECEIVER_EXPORTED)
    } else {
      context.registerReceiver(this, filter, Manifest.permission.DUMP, null)
    }
  }

  fun unregister(context: Context) {
    runCatching { context.unregisterReceiver(this) }
    scope.cancel()
  }

  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != ACTION) return
    val ssid = intent.getStringExtra("ssid")
    val password = intent.getStringExtra("password") ?: ""
    val glasses = sdk()
    if (ssid.isNullOrEmpty() || glasses == null) {
      setResult(REFUSED, if (glasses == null) "the app's Bluetooth SDK is not running: open the app first" else "no ssid extra", null)
      return
    }
    val pending = goAsync()
    scope.launch {
      val (code, data) =
          try {
            val event = withTimeout(TIMEOUT_MS) { glasses.sendWifiCredentials(ssid, password) }
            ANSWERED to JSONObject(event.values).toString()
          } catch (e: Exception) {
            REFUSED to (e.message ?: e.javaClass.simpleName)
          }
      Log.i(TAG, "$ssid: $data")
      pending.setResult(code, data, null)
      pending.finish()
    }
  }
}
