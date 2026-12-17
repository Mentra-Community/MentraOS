package com.mentra.crust

import android.content.BroadcastReceiver
import android.util.Log
import com.mentra.crust.services.DebugSettingsReceiver
import com.mentra.crust.services.NotificationListener
import com.mentra.crust.services.NotificationProcessBridge
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.functions.Coroutine
import java.net.URL
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineName
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel

import com.mentra.crust.navigation.NavigationManager
import com.mentra.crust.heading.HeadingManager
import com.mentra.crust.preview.PixelCopyPreview
import com.mentra.crust.jsc.JSCRuntime
import com.mentra.crust.jsc.InstalledMiniappManifest
import com.mentra.crust.jsc.JSCPolyfillBridge
import com.mentra.crust.http.NativeHttpRequests
import com.mentra.crust.http.nativeHttpFailureCode
import com.mentra.crust.utils.CanonicalFilePath

class CrustModule : Module() {
  companion object {
    private const val TAG = "CrustModule"
    private const val WIFI_PANEL_REQUEST_CODE = 0x57F1

    @Volatile private var eventEmitter: ((String, Map<String, Any>) -> Unit)? = null

    fun emitPhoneNotification(
            context: android.content.Context,
            notificationKey: String,
            packageName: String,
            appName: String,
            title: String,
            text: String,
            timestamp: Long,
            priority: Int,
    ) {
      NotificationProcessBridge.emitPosted(
        context,
        notificationKey,
        packageName,
        appName,
        title,
        text,
        timestamp,
        priority,
      )
    }

    fun emitPhoneNotificationDismissed(
      context: android.content.Context,
      notificationKey: String,
      packageName: String,
    ) {
      NotificationProcessBridge.emitDismissed(context, notificationKey, packageName)
    }

    private fun emitEvent(eventName: String, data: Map<String, Any>) {
      val emitter = eventEmitter
      if (emitter == null) {
        Log.w(TAG, "Cannot emit $eventName: event emitter is not available")
        return
      }

      try {
        emitter.invoke(eventName, data)
      } catch (e: Exception) {
        Log.e(TAG, "Error emitting $eventName event", e)
      }
    }
  }

  private val wifiPanelHandler = android.os.Handler(android.os.Looper.getMainLooper())
  private val wifiPanelWatch =
          WifiPanelWatch(
                  schedule = { r, ms -> wifiPanelHandler.postDelayed(r, ms) },
                  cancel = { r -> wifiPanelHandler.removeCallbacks(r) },
                  now = { android.os.SystemClock.uptimeMillis() },
          )

  private fun watchWifiPanel(activity: android.app.Activity) {
    val wifi =
            activity.applicationContext.getSystemService(android.content.Context.WIFI_SERVICE) as
                    android.net.wifi.WifiManager
    wifiPanelHandler.post {
      wifiPanelWatch.start({ wifi.isWifiEnabled }) {
        Log.i(TAG, "Wi-Fi is on; closing the Wi-Fi panel")
        closeWifiPanel(activity)
      }
    }
  }

  private fun closeWifiPanel(activity: android.app.Activity) {
    wifiPanelWatch.stop()
    try {
      activity.finishActivity(WIFI_PANEL_REQUEST_CODE)
    } catch (e: Exception) {
      Log.w(TAG, "finishActivity for the Wi-Fi panel failed", e)
    }
    try {
      val am =
              activity.getSystemService(android.content.Context.ACTIVITY_SERVICE) as
                      android.app.ActivityManager
      am.moveTaskToFront(activity.taskId, 0)
    } catch (e: Exception) {
      Log.w(TAG, "moveTaskToFront failed; relaunching the task", e)
      activity.packageManager.getLaunchIntentForPackage(activity.packageName)?.let { intent ->
        intent.addFlags(
                android.content.Intent.FLAG_ACTIVITY_NEW_TASK or
                        android.content.Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED
        )
        activity.startActivity(intent)
      }
    }
  }

  // Whether the JSCRuntime's onOutbound sink + polyfill bridge have been wired
  // up. We try in OnCreate, but `appContext.reactContext` is often null that
  // early — in that case we re-attempt the install on the first AsyncFunction
  // call that can hand us a real context. Without this every host-bound
  // __dispatch from a per-miniapp QuickJS context (SUBSCRIBE, mic, location,
  // display, send, etc.) would be silently dropped on Android.
  @Volatile private var runtimeInstalled: Boolean = false

  // MentraJS calls get their own serial queue. Expo runs every module's default-queue
  // AsyncFunction on one shared thread, so a blocking call in another module held every
  // host→miniapp message behind it: the ACS scoped Wi-Fi join waits on the glasses hotspot for
  // tens of seconds, the miniapp never saw the host's PING, and the host respawned Mentra Call
  // mid-join. Serial, so spawn, dispatch and kill still run in the order JS issued them.
  private val mentraJsExecutor =
          Executors.newSingleThreadExecutor { r ->
            Thread(r, "MentraJS-bridge").apply { isDaemon = true }
          }
  private val mentraJsQueue =
          CoroutineScope(
                  mentraJsExecutor.asCoroutineDispatcher() +
                          SupervisorJob() +
                          CoroutineName("MentraJS-bridge"),
          )
  private var notificationEventReceiver: BroadcastReceiver? = null
  private var notificationBridgeContext: android.content.Context? = null
  private val nativeHttpRequests = NativeHttpRequests(JSCPolyfillBridge.httpClient)

  private fun registerNotificationBridgeIfPossible(): Boolean {
    if (notificationEventReceiver != null) return true
    val context = appContext.reactContext ?: appContext.currentActivity ?: return false
    val applicationContext = context.applicationContext
    notificationEventReceiver =
      NotificationProcessBridge.register(applicationContext) { eventName, data ->
        emitEvent(eventName, data)
      }
    // Keep the exact long-lived context used to register the receiver. Expo may
    // clear reactContext/currentActivity before OnDestroy, but Android still
    // requires this receiver to be unregistered when the module is recreated.
    notificationBridgeContext = applicationContext
    return true
  }

  private fun installRuntimeIfPossible(reason: String): Boolean {
    if (runtimeInstalled) return true
    val ctx = appContext.reactContext ?: appContext.currentActivity
    if (ctx == null) {
      Log.w(TAG, "MentraJS: install deferred ($reason) — no context yet")
      return false
    }
    val runtime = JSCRuntime.shared(ctx)
    runtime.onOutbound = { msg ->
      sendEvent("mentrajs_message", msg.payload)
    }
    JSCPolyfillBridge.install(runtime)
    runtimeInstalled = true
    Log.i(TAG, "MentraJS: runtime installed ($reason)")
    return true
  }

  override fun definition() = ModuleDefinition {
    Name("Crust")

    Constant("PI") { Math.PI }

    Events(
      "onChange",
      "phone_notification",
      "phone_notification_dismissed",
      "onNavManeuver",
      "onNavRerouting",
      "onNavArrived",
      "onNavError",
      "onNavLocation",
      "onNavRoute",
      "onNavOffRoute",
      "onHeading",
      // MentraJS — per-miniapp JSContext outbound message bus.
      // MentraJSRouter subscribes via Crust.addListener.
      "mentrajs_message",
      // Debug settings provided over adb (DebugSettingsReceiver), for the app's JS to hold.
      DebugSettingsReceiver.EVENT,
    )

    OnCreate {
      eventEmitter = { eventName, data -> sendEvent(eventName, data) }
      DebugSettingsReceiver.emitter = { data -> sendEvent(DebugSettingsReceiver.EVENT, data) }
      registerNotificationBridgeIfPossible()
      installRuntimeIfPossible("OnCreate")
    }

    // The Wi-Fi panel returned, however it was closed: stop watching the radio, so Wi-Fi turned on later (from quick
    // settings) doesn't pull Mentra to the front.
    OnActivityResult { _, payload ->
      if (payload.requestCode == WIFI_PANEL_REQUEST_CODE) wifiPanelHandler.post { wifiPanelWatch.stop() }
    }

    OnDestroy {
      wifiPanelHandler.post { wifiPanelWatch.stop() }
      val context = notificationBridgeContext
      val receiver = notificationEventReceiver
      if (context != null && receiver != null) {
        NotificationProcessBridge.unregister(context, receiver)
      }
      notificationEventReceiver = null
      notificationBridgeContext = null
      eventEmitter = null
      DebugSettingsReceiver.emitter = null
      nativeHttpRequests.cancelAll()
      mentraJsQueue.cancel()
      mentraJsExecutor.shutdown()
    }

    /** The JS's answer to a DebugSettingsReceiver request: the debug settings it holds as JSON, or why not. */
    Function("answerDebugSettings") { id: String, held: String?, error: String? -> DebugSettingsReceiver.answer(id, held, error) }

    Function("hello") {
      "Hello world! 👋"
    }

    AsyncFunction("setValueAsync") { value: String ->
      sendEvent("onChange", mapOf("value" to value))
    }

    // Where a path really is, symlinks resolved; the engine checks miniapp-named paths with it.
    Function("canonicalFilePath") { path: String ->
      CanonicalFilePath.of(path)
    }

    AsyncFunction("captureMiniappPreview") Coroutine { viewTag: Int ->
      val activity = appContext.currentActivity ?: error("No activity available for screenshot")
      PixelCopyPreview.capture(activity, viewTag)
    }

    AsyncFunction("nativeHttpRequest") {
      requestId: String, method: String, url: String, headers: Map<String, String>, body: String?, promise: expo.modules.kotlin.Promise ->
      val request = try {
        JSCPolyfillBridge.buildHttpRequest(method, url, headers, body)
      } catch (error: Throwable) {
        promise.reject("E_NATIVE_HTTP", error.message ?: "Native HTTP request failed", error)
        return@AsyncFunction
      }
      nativeHttpRequests.enqueue(
        requestId,
        request,
        onResult = { result ->
          promise.resolve(
            mapOf(
              "status" to result.status,
              "statusText" to result.statusText,
              "headers" to result.headers,
              "body" to result.body,
            )
          )
        },
        onError = { error -> promise.reject(nativeHttpFailureCode(error), error.message ?: "Native HTTP request failed", error) },
      )
    }

    // Same serial Expo queue as nativeHttpRequest: cancellation cannot precede registration.
    AsyncFunction("cancelNativeHttpRequest") { requestId: String ->
      nativeHttpRequests.cancel(requestId)
    }

    Function("showAVRoutePicker") { _: String? ->
      // iOS-only; Android uses system Bluetooth settings / Crust where appropriate.
    }

    AsyncFunction("setDeferredSystemGestures") { _: List<String> ->
      // iOS-only: maps to preferredScreenEdgesDeferringSystemGestures.
      // Android has no equivalent — system gestures are user-configurable
      // at the OS level, not per-app.
    }

    // MARK: - MentraOS Notification Commands

    AsyncFunction("setNotificationConfig") {
      listenerEnabled: Boolean, blocklist: List<String> ->
      registerNotificationBridgeIfPossible()
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      NotificationListener.setNotificationConfig(
        context,
        listenerEnabled,
        blocklist,
      )
    }

    AsyncFunction("getInstalledApps") {
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      NotificationListener.getInstalledApps(context)
    }

    AsyncFunction("getInstalledAppsForNotifications") {
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      NotificationListener.getInstalledApps(context)
    }

    AsyncFunction("hasNotificationListenerPermission") {
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      NotificationListener.hasNotificationListenerPermission(context)
    }

    AsyncFunction("refreshNotificationListener") {
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      NotificationListener.refreshComponentForPermission(context)
    }

    AsyncFunction("openNotificationListenerSettings") {
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      NotificationListener.openNotificationListenerSettings(context)
      true
    }

    // MARK: - MentraJS Runtime

    AsyncFunction("mentraJsSpawn") { packageName: String, polyfillBundle: String, miniappJs: String ->
      val ctx =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("MentraJS: no context")
      // Safety net for the OnCreate-too-early race: if the runtime wasn't
      // wired during module creation (no reactContext yet), do it now —
      // otherwise every host-bound __dispatch from this miniapp's JSContext
      // would have a null onOutbound sink and silently drop frames.
      installRuntimeIfPossible("mentraJsSpawn")
      JSCRuntime.shared(ctx).spawn(
          packageName = packageName,
          polyfillBundleOverride = polyfillBundle.takeIf { it.isNotEmpty() },
          miniappJs = miniappJs,
      )
    }.runOnQueue(mentraJsQueue)

    AsyncFunction("mentraJsEvaluate") { packageName: String, source: String ->
      val ctx =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("MentraJS: no context")
      JSCRuntime.shared(ctx).evaluate(packageName, source)
    }.runOnQueue(mentraJsQueue)

    AsyncFunction("mentraJsKill") { packageName: String ->
      val ctx =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("MentraJS: no context")
      JSCRuntime.shared(ctx).kill(packageName)
    }.runOnQueue(mentraJsQueue)

    AsyncFunction("mentraJsDispatchToJs") { packageName: String, envelope: Map<String, Any?> ->
      val ctx =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("MentraJS: no context")
      val json = org.json.JSONObject(envelope as Map<*, *>).toString()
      val deliveryId = (envelope["deliveryId"] as? Number)?.toLong()?.takeIf { it > 0 }
      JSCRuntime.shared(ctx).dispatchToJs(packageName, json, deliveryId)
    }.runOnQueue(mentraJsQueue)

    AsyncFunction("mentraJsSetManifest") { packageName: String, permissions: List<String> ->
      val ctx =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("MentraJS: no context")
      JSCRuntime.shared(ctx).dispatcher.setManifest(
          packageName,
          InstalledMiniappManifest(permissions.toSet()),
      )
    }.runOnQueue(mentraJsQueue)

    Function("mentraJsAlivePackages") {
      val ctx =
              appContext.reactContext
                      ?: appContext.currentActivity
      if (ctx == null) {
        return@Function emptyList<String>()
      }
      JSCRuntime.shared(ctx).alivePackages()
    }

    AsyncFunction("mentraJsDebugForceGC") { packageName: String ->
      val ctx =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: return@AsyncFunction false
      JSCRuntime.shared(ctx).debugForceGC(packageName)
    }.runOnQueue(mentraJsQueue)

    Function("mentraJsLoadPolyfillBundle") {
      val ctx =
              appContext.reactContext
                      ?: appContext.currentActivity
      if (ctx == null) {
        return@Function ""
      }
      JSCRuntime.shared(ctx).loadPolyfillBundle()
    }

    // MARK: - Build Environment

    AsyncFunction("isBetaBuild") { false }

    AsyncFunction("isScreenCaptured") { false }

    View(CrustView::class) {
      Prop("url") { view: CrustView, url: URL -> view.webView.loadUrl(url.toString()) }
      Events("onLoad")
    }

    // MARK: - Settings Navigation

    AsyncFunction("openBluetoothSettings") {
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      val intent = android.content.Intent(android.provider.Settings.ACTION_BLUETOOTH_SETTINGS)
      intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
      true
    }

    // MARK: - Phone Wi-Fi

    // Below Android 10 an app may switch Wi-Fi on with no UI. From Android 10 on this is refused,
    // and false tells JS to open the Wi-Fi panel instead.
    AsyncFunction("enablePhoneWifi") {
      if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
        return@AsyncFunction false
      }
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      val wifi =
              context.applicationContext.getSystemService(android.content.Context.WIFI_SERVICE) as
                      android.net.wifi.WifiManager
      @Suppress("DEPRECATION")
      wifi.isWifiEnabled || wifi.setWifiEnabled(true)
    }

    // Android 10+: the Wi-Fi panel, started for a result so it can be finished. JS timers stop while
    // the panel is up, so the radio is watched here: every 500 ms, and the moment it reads on the
    // panel is finished and Mentra's task is brought back to the front.
    AsyncFunction("openWifiPanel") {
      val activity = appContext.currentActivity ?: throw IllegalStateException("No activity available")
      activity.startActivityForResult(
              android.content.Intent(android.provider.Settings.Panel.ACTION_WIFI),
              WIFI_PANEL_REQUEST_CODE,
      )
      watchWifiPanel(activity)
      true
    }

    // Wi-Fi reads on: finish the panel and bring Mentra's task back in front of it.
    AsyncFunction("closeWifiPanel") {
      val activity = appContext.currentActivity ?: return@AsyncFunction false
      activity.runOnUiThread { closeWifiPanel(activity) }
      true
    }

    // MARK: - Location Services Commands

    // Check if location services are enabled (required for WiFi operations on Android)
    AsyncFunction("isLocationServicesEnabled") {
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      val locationManager =
              context.getSystemService(android.content.Context.LOCATION_SERVICE) as
                      android.location.LocationManager
      // Check if either GPS or Network location provider is enabled
      val providerEnabled =
              locationManager.isProviderEnabled(android.location.LocationManager.GPS_PROVIDER) ||
                      locationManager.isProviderEnabled(
                              android.location.LocationManager.NETWORK_PROVIDER
                      )
      if (!providerEnabled) {
        // Fallback: check the system-level location toggle directly.
        // GPS_PROVIDER/NETWORK_PROVIDER can report disabled on devices without
        // Google Play Services or without a GPS chip, even when location is toggled on.
        // isLocationEnabled requires API 28+; on older devices just trust the provider check.
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
          val systemEnabled = locationManager.isLocationEnabled
          if (systemEnabled) {
            android.util.Log.w(
                    "CoreModule",
                    "Location providers (GPS/Network) report disabled but system location toggle is ON. Device may lack GMS or GPS hardware."
            )
          }
          systemEnabled
        } else {
          false
        }
      } else {
        true
      }
    }

    AsyncFunction("openLocationSettings") {
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      val intent = android.content.Intent(android.provider.Settings.ACTION_LOCATION_SOURCE_SETTINGS)
      intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
      true
    }

    AsyncFunction("bringAppToFront") { message: String? ->
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      HostForeground.bring(context, message)
    }

    AsyncFunction("openAppSettings") {
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      val intent =
              android.content.Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
      intent.data = android.net.Uri.parse("package:${context.packageName}")
      intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
      true
    }

    AsyncFunction("openBluetoothSettings") {
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")
      val intent = android.content.Intent(android.provider.Settings.ACTION_BLUETOOTH_SETTINGS)
      intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
      true
    }

    AsyncFunction("showLocationServicesDialog") {
      val activity = appContext.currentActivity
      if (activity == null) {
        val context = appContext.reactContext ?: throw IllegalStateException("No context available")
        val intent =
                android.content.Intent(android.provider.Settings.ACTION_LOCATION_SOURCE_SETTINGS)
        intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
        return@AsyncFunction true
      }

      val locationRequest =
              com.google.android.gms.location.LocationRequest.Builder(
                              com.google.android.gms.location.Priority.PRIORITY_HIGH_ACCURACY,
                              10000
                      )
                      .build()

      val builder =
              com.google.android.gms.location.LocationSettingsRequest.Builder()
                      .addLocationRequest(locationRequest)
                      .setAlwaysShow(true)

      val client = com.google.android.gms.location.LocationServices.getSettingsClient(activity)
      val task = client.checkLocationSettings(builder.build())

      task.addOnSuccessListener { true }
      task.addOnFailureListener { exception ->
        if (exception is com.google.android.gms.common.api.ResolvableApiException) {
          try {
            exception.startResolutionForResult(activity, 1001)
          } catch (sendEx: android.content.IntentSender.SendIntentException) {
            // Fallback
            val intent =
                    android.content.Intent(
                            android.provider.Settings.ACTION_LOCATION_SOURCE_SETTINGS
                    )
            intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            activity.startActivity(intent)
          }
        } else {
          val intent =
                  android.content.Intent(android.provider.Settings.ACTION_LOCATION_SOURCE_SETTINGS)
          intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
          activity.startActivity(intent)
        }
      }
      true
    }

    // MARK: - Image Processing Commands

    AsyncFunction("processGalleryImage") {
            inputPath: String,
            outputPath: String,
            options: Map<String, Any?> ->
      try {
        val inputFile = java.io.File(inputPath)
        if (!inputFile.exists()) {
          throw IllegalArgumentException("Input file does not exist: $inputPath")
        }

        val lensCorrection = options["lensCorrection"] as? Boolean ?: true
        val colorCorrection = options["colorCorrection"] as? Boolean ?: true

        val processingTimeMs =
                com.mentra.crust.utils.ImageProcessor.process(
                        inputPath,
                        outputPath,
                        lensCorrection,
                        colorCorrection,
                        95
                )

        if (processingTimeMs >= 0) {
          mapOf(
                  "success" to true,
                  "outputPath" to outputPath,
                  "processingTimeMs" to processingTimeMs
          )
        } else {
          mapOf("success" to false, "error" to "Processing failed")
        }
      } catch (e: Exception) {
        android.util.Log.e("CrustModule", "processGalleryImage error: ${e.message}", e)
        mapOf("success" to false, "error" to (e.message ?: "Unknown error"))
      }
    }

    // MARK: - HDR Merge Commands

    AsyncFunction("mergeHdrBrackets") {
            underPath: String,
            normalPath: String,
            overPath: String,
            outputPath: String ->
      try {
        val processingTimeMs =
                com.mentra.crust.utils.ImageProcessor.mergeHdr(
                        underPath,
                        normalPath,
                        overPath,
                        outputPath,
                        95
                )
        if (processingTimeMs >= 0) {
          mapOf(
                  "success" to true,
                  "outputPath" to outputPath,
                  "processingTimeMs" to processingTimeMs
          )
        } else {
          mapOf("success" to false, "error" to "HDR merge failed")
        }
      } catch (e: Exception) {
        android.util.Log.e("CrustModule", "mergeHdrBrackets error: ${e.message}", e)
        mapOf("success" to false, "error" to (e.message ?: "Unknown error"))
      }
    }

    // MARK: - Video Stabilization Commands

    AsyncFunction("stabilizeVideo") { inputPath: String, imuPath: String, outputPath: String ->
      try {
        val inputFile = java.io.File(inputPath)
        val imuFile = java.io.File(imuPath)
        if (!inputFile.exists()) {
          throw IllegalArgumentException("Input video does not exist: $inputPath")
        }
        if (!imuFile.exists()) {
          throw IllegalArgumentException("IMU sidecar does not exist: $imuPath")
        }

        val processingTimeMs =
                com.mentra.crust.utils.VideoStabilizer.stabilize(inputPath, imuPath, outputPath)

        if (processingTimeMs >= 0) {
          mapOf(
                  "success" to true,
                  "outputPath" to outputPath,
                  "processingTimeMs" to processingTimeMs
          )
        } else {
          mapOf("success" to false, "error" to "Stabilization failed")
        }
      } catch (e: Exception) {
        android.util.Log.e("CrustModule", "stabilizeVideo error: ${e.message}", e)
        mapOf("success" to false, "error" to (e.message ?: "Unknown error"))
      }
    }

    // MARK: - Media Library Commands

    AsyncFunction("saveToGalleryWithDate") {
            filePath: String,
            captureTimeMillis: Long?,
            displayName: String?
      ->
      val context =
              appContext.reactContext
                      ?: appContext.currentActivity
                              ?: throw IllegalStateException("No context available")

      try {
        val file = java.io.File(filePath)
        if (!file.exists()) {
          throw IllegalArgumentException("File does not exist: $filePath")
        }

        val mimeType =
                when (file.extension.lowercase()) {
                  "jpg", "jpeg" -> "image/jpeg"
                  "png" -> "image/png"
                  "mp4" -> "video/mp4"
                  "mov" -> "video/quicktime"
                  else -> "application/octet-stream"
                }

        val isVideo = mimeType.startsWith("video/")
        val collection =
                if (isVideo) {
                  if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                    android.provider.MediaStore.Video.Media.getContentUri(
                            android.provider.MediaStore.VOLUME_EXTERNAL_PRIMARY
                    )
                  } else {
                    android.provider.MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                  }
                } else {
                  if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                    android.provider.MediaStore.Images.Media.getContentUri(
                            android.provider.MediaStore.VOLUME_EXTERNAL_PRIMARY
                    )
                  } else {
                    android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                  }
                }

        val mediaDisplayName =
                displayName?.takeIf { it.isNotBlank() }
                        ?: run {
                          val parentName = file.parentFile?.name
                          if (parentName != null &&
                                          (parentName.startsWith("IMG_") ||
                                                  parentName.startsWith("VID_")) &&
                                          (file.name == "base.jpg" || file.name == "base.mp4")
                          ) {
                            val ext = if (mimeType.startsWith("video/")) "mp4" else "jpg"
                            "$parentName.$ext"
                          } else {
                            file.name
                          }
                        }

        val relativePath =
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                  if (isVideo) "Movies/Mentra" else "Pictures/Mentra"
                } else {
                  null
                }
        val resolver = context.contentResolver
        val stableDisplayName =
                mediaDisplayName.takeIf {
                  it.startsWith("IMG_") || it.startsWith("VID_")
                }
        val existingUri =
                stableDisplayName?.let {
                  findExistingGalleryAsset(
                          resolver,
                          collection,
                          listOf(it),
                          file.length(),
                          captureTimeMillis,
                          relativePath,
                          context.packageName,
                          requireUniqueMatch = false,
                  )
                }
                        ?: findExistingGalleryAsset(
                                resolver,
                                collection,
                                listOfNotNull(
                                                mediaDisplayName.takeIf { stableDisplayName == null },
                                                file.name.takeIf {
                                                  it.isNotBlank() && it != stableDisplayName
                                                },
                                        )
                                        .distinct(),
                                file.length(),
                                captureTimeMillis,
                                relativePath,
                                context.packageName,
                                requireUniqueMatch = true,
                        )
        if (existingUri != null) {
          android.util.Log.d("CrustModule", "Reusing existing gallery asset")
          return@AsyncFunction mapOf(
                  "success" to true,
                  "uri" to existingUri.toString(),
                  "existing" to true,
          )
        }

        val values =
                android.content.ContentValues().apply {
                  put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, mediaDisplayName)
                  put(android.provider.MediaStore.MediaColumns.MIME_TYPE, mimeType)
                  put(android.provider.MediaStore.MediaColumns.SIZE, file.length())

                  if (captureTimeMillis != null) {
                    if (isVideo) {
                      put(android.provider.MediaStore.Video.Media.DATE_TAKEN, captureTimeMillis)
                    } else {
                      put(android.provider.MediaStore.Images.Media.DATE_TAKEN, captureTimeMillis)
                    }
                    android.util.Log.d(
                            "CrustModule",
                            "Setting DATE_TAKEN to: $captureTimeMillis (${java.util.Date(captureTimeMillis)})"
                    )
                  }

                  if (relativePath != null) {
                    put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
                    put(android.provider.MediaStore.MediaColumns.IS_PENDING, 1)
                  }
                }

        val uri =
                resolver.insert(collection, values)
                        ?: throw IllegalStateException("Failed to create MediaStore entry")

        try {
          resolver.openOutputStream(uri)?.use { outputStream ->
            file.inputStream().use { inputStream -> inputStream.copyTo(outputStream) }
          }
                  ?: throw IllegalStateException("Failed to open output stream")

          if (captureTimeMillis != null) {
            // Publishing rescans the file and replaces the DATE_TAKEN set above with the file's
            // own metadata, so the capture time has to be in the file before it is published.
            stampGalleryCaptureTime(resolver, uri, mimeType, captureTimeMillis)
          }

          if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
            values.clear()
            values.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
          }

          android.util.Log.d(
                  "CrustModule",
                  "Successfully saved to gallery with proper DATE_TAKEN: $mediaDisplayName"
          )
          mapOf("success" to true, "uri" to uri.toString())
        } catch (e: Exception) {
          resolver.delete(uri, null, null)
          throw e
        }
      } catch (e: Exception) {
        android.util.Log.e("CrustModule", "Error saving to gallery: ${e.message}", e)
        mapOf("success" to false, "error" to e.message)
      }
    }

    // MARK: - Navigation Commands (Google Navigation SDK)

    AsyncFunction("startNavigation") { lat: Double, lng: Double, options: Map<String, Any?>? ->
      val activity = appContext.currentActivity
        ?: return@AsyncFunction mapOf("ok" to false, "error" to "no current activity (app backgrounded?)")
      val simulate = (options?.get("simulate") as? Boolean) ?: false
      val speed = (options?.get("speedMultiplier") as? Number)?.toFloat() ?: 1f
      val mode = (options?.get("mode") as? String) ?: "driving"

      // Prefer the v2 `stops` array when present. Fall back to lat/lng for
      // older callers that haven't been upgraded yet.
      val rawStops = options?.get("stops") as? List<*>
      val stops: List<Pair<Double, Double>> = if (rawStops != null && rawStops.isNotEmpty()) {
        rawStops.mapNotNull { item ->
          val map = item as? Map<*, *> ?: return@mapNotNull null
          val sLat = (map["lat"] as? Number)?.toDouble() ?: return@mapNotNull null
          val sLng = (map["lng"] as? Number)?.toDouble() ?: return@mapNotNull null
          sLat to sLng
        }
      } else {
        listOf(lat to lng)
      }
      if (stops.isEmpty()) {
        return@AsyncFunction mapOf("ok" to false, "error" to "no valid stops")
      }

      val avoidMap = options?.get("avoid") as? Map<*, *>
      val avoidHighways = (avoidMap?.get("highways") as? Boolean) ?: false
      val avoidTolls = (avoidMap?.get("tolls") as? Boolean) ?: false
      val avoidFerries = (avoidMap?.get("ferries") as? Boolean) ?: false

      val callbacks = object : NavigationManager.Callbacks {
        override fun onManeuver(payload: NavigationManager.ManeuverPayload) {
          sendEvent(
            "onNavManeuver",
            mapOf(
              "maneuverType" to payload.maneuverType,
              "distanceMeters" to payload.distanceMeters,
              "fromRoad" to payload.fromRoad,
              "toRoad" to payload.toRoad,
              "nextStepRoad" to payload.nextStepRoad,
              "distanceToDestinationMeters" to payload.distanceToDestinationMeters,
              "timeToDestinationSeconds" to payload.timeToDestinationSeconds,
              "currentSpeedMps" to payload.currentSpeedMps,
              "speedLimitMps" to payload.speedLimitMps,
              "routeHeadingDeg" to payload.routeHeadingDeg,
              "instruction" to payload.instruction,
            ),
          )
        }
        override fun onRerouting() {
          sendEvent("onNavRerouting", emptyMap<String, Any?>())
        }
        override fun onArrived() {
          sendEvent("onNavArrived", emptyMap<String, Any?>())
        }
        override fun onError(message: String) {
          sendEvent("onNavError", mapOf("message" to message, "terminal" to true))
        }
        override fun onLocation(payload: NavigationManager.LocationPayload) {
          sendEvent(
            "onNavLocation",
            mapOf(
              "lat" to payload.lat,
              "lng" to payload.lng,
              "accuracy" to payload.accuracy,
              "timestamp" to payload.timestamp,
            ),
          )
        }
        override fun onRoute(
          points: List<NavigationManager.RoutePoint>,
          steps: List<NavigationManager.RouteStep>?,
        ) {
          val payload = HashMap<String, Any?>()
          payload["points"] = points.map { mapOf("lat" to it.lat, "lng" to it.lng) }
          if (steps != null) {
            payload["steps"] = steps.map {
              mapOf(
                "lat" to it.lat,
                "lng" to it.lng,
                "routeIndex" to it.routeIndex,
                "road" to it.road,
                "maneuver" to it.maneuver,
                "distanceMeters" to it.distanceMeters,
              )
            }
          }
          sendEvent("onNavRoute", payload)
        }
        override fun onOffRoute(perpendicularDistanceMeters: Double) {
          sendEvent(
            "onNavOffRoute",
            mapOf("offRouteDistanceMeters" to perpendicularDistanceMeters),
          )
        }
      }

      activity.runOnUiThread {
        // 1) Verify ACCESS_FINE_LOCATION is granted to this process. The
        //    Google Nav SDK rejects getNavigator() with LOCATION_PERMISSION_MISSING
        //    even if location was granted in another module's context — it
        //    requires PackageManager.PERMISSION_GRANTED at call-time.
        val granted = androidx.core.content.ContextCompat.checkSelfPermission(
          activity,
          android.Manifest.permission.ACCESS_FINE_LOCATION,
        ) == android.content.pm.PackageManager.PERMISSION_GRANTED

        if (!granted) {
          // Request and abort this attempt. User taps Start again after granting.
          androidx.core.app.ActivityCompat.requestPermissions(
            activity,
            arrayOf(android.Manifest.permission.ACCESS_FINE_LOCATION),
            9001,
          )
          sendEvent(
            "onNavError",
            mapOf(
              "message" to "ACCESS_FINE_LOCATION not granted — accept the prompt and tap Start again",
              "terminal" to true,
            ),
          )
          return@runOnUiThread
        }

        // 2) NavigationManager owns the T&C flow — it shows the dialog
        //    only on the very first run (persisted), and passes
        //    `SKIPPED` to `getNavigator` afterward to suppress the
        //    "Welcome to Google Maps" toast.
        NavigationManager.start(
          activity,
          NavigationManager.StartOptions(
            stops = stops,
            mode = mode,
            avoidHighways = avoidHighways,
            avoidTolls = avoidTolls,
            avoidFerries = avoidFerries,
            simulate = simulate,
            speedMultiplier = speed,
          ),
          callbacks,
        )
      }
      mapOf("ok" to true)
    }

    // Eager T&C dialog. Lets a miniapp surface the Google Nav SDK terms
    // dialog at mount time so the actual startNavigation() call later is
    // friction-free. Idempotent — resolves immediately when the user has
    // already accepted (in-process flag, on-disk pref, or SDK state).
    AsyncFunction("requestNavigationPermission") { promise: expo.modules.kotlin.Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.resolve(mapOf("ok" to false, "accepted" to false, "error" to "no current activity"))
        return@AsyncFunction
      }
      activity.runOnUiThread {
        NavigationManager.ensureTermsAccepted(activity) { accepted ->
          promise.resolve(mapOf("ok" to true, "accepted" to accepted))
        }
      }
    }

    // Dev-only: clear the cached "terms accepted" flags (SDK + on-disk
    // pref + in-process) so the next requestNavigationPermission() call
    // re-shows the dialog. Used by the dev-settings re-trigger button.
    AsyncFunction("resetNavigationPermission") { promise: expo.modules.kotlin.Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.resolve(mapOf("ok" to false, "error" to "no current activity"))
        return@AsyncFunction
      }
      activity.runOnUiThread {
        try {
          NavigationManager.resetTermsAccepted(activity)
          promise.resolve(mapOf("ok" to true))
        } catch (e: Exception) {
          android.util.Log.e("CrustModule", "resetNavigationPermission failed", e)
          promise.resolve(mapOf("ok" to false, "error" to (e.message ?: "reset failed")))
        }
      }
    }

    AsyncFunction("stopNavigation") {
      try {
        NavigationManager.stop()
        mapOf("ok" to true)
      } catch (e: Exception) {
        android.util.Log.e("CrustModule", "stopNavigation failed", e)
        mapOf("ok" to false, "error" to (e.message ?: "stop failed"))
      }
    }.runOnQueue(Queues.MAIN)

    // Dev-only: nudge the simulated position ~offsetMeters off-route to
    // exercise the Nav SDK's onRerouting() pipeline without having to
    // physically walk off the planned path. No-op on real GPS fixes.
    AsyncFunction("simulateDeviation") { offsetMeters: Double? ->
      try {
        NavigationManager.simulateDeviation(offsetMeters ?: 20.0)
        mapOf("ok" to true)
      } catch (e: Exception) {
        android.util.Log.e("CrustModule", "simulateDeviation failed", e)
        mapOf("ok" to false, "error" to (e.message ?: "deviate failed"))
      }
    }

    AsyncFunction("setWrongSidewalkOffset") { enabled: Boolean ->
      try {
        NavigationManager.setWrongSidewalkOffset(enabled)
        mapOf("ok" to true)
      } catch (e: Exception) {
        android.util.Log.e("CrustModule", "setWrongSidewalkOffset failed", e)
        mapOf("ok" to false, "error" to (e.message ?: "setWrongSidewalkOffset failed"))
      }
    }

    AsyncFunction("setSkipCrossings") { enabled: Boolean ->
      try {
        NavigationManager.setSkipCrossings(enabled)
        mapOf("ok" to true)
      } catch (e: Exception) {
        android.util.Log.e("CrustModule", "setSkipCrossings failed", e)
        mapOf("ok" to false, "error" to (e.message ?: "setSkipCrossings failed"))
      }
    }

    // MARK: - Heading (compass) — Android only

    AsyncFunction("startHeading") {
      val ctx = appContext.reactContext
        ?: appContext.currentActivity
        ?: return@AsyncFunction mapOf("ok" to false, "error" to "no context")
      HeadingManager.start(ctx, object : HeadingManager.Callback {
        override fun onHeading(degrees: Float) {
          sendEvent("onHeading", mapOf("degrees" to degrees.toDouble()))
        }
      })
      mapOf("ok" to true)
    }

    AsyncFunction("stopHeading") {
      HeadingManager.stop()
      mapOf("ok" to true)
    }
  }

  /**
   * Put the capture time into a pending gallery file so MediaProvider's publish scan derives the
   * right DATE_TAKEN and DATE_MODIFIED (see [com.mentra.crust.utils.GalleryCaptureTime]).
   *
   * - JPEG: add the UTC offset of DateTimeOriginal (and DateTime, DateTimeDigitized) when the
   *   camera left it out, or write DateTimeOriginal in UTC when there is none.
   * - Every file: set its mtime to the capture time, which becomes DATE_MODIFIED.
   *
   * Android 11+ only. Best effort: a failure leaves the export as it was before and is only logged.
   */
  private fun stampGalleryCaptureTime(
          resolver: android.content.ContentResolver,
          uri: android.net.Uri,
          mimeType: String,
          captureTimeMillis: Long,
  ) {
    // The EXIF offset tags and pending-row queries are Android 11 APIs.
    if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.R) return
    if (mimeType == "image/jpeg") {
      try {
        resolver.openFileDescriptor(uri, "rw")?.use { descriptor ->
          com.mentra.crust.utils.GalleryCaptureExif.addCaptureTimeOffsets(
                  descriptor.fileDescriptor,
                  captureTimeMillis,
          )
        }
      } catch (e: Exception) {
        android.util.Log.w("CrustModule", "Could not write the capture time offset to EXIF", e)
      }
    }

    // DATE_MODIFIED is the file's mtime. Without this it is the time of the copy to the phone.
    // The pending file belongs to this app, so its path is writable through the media FUSE mount.
    // A pending row is only returned when asked for.
    try {
      val pendingIncluded =
              android.os.Bundle().apply {
                putInt(
                        android.provider.MediaStore.QUERY_ARG_MATCH_PENDING,
                        android.provider.MediaStore.MATCH_INCLUDE,
                )
              }
      @Suppress("DEPRECATION")
      val path =
              resolver.query(
                              uri,
                              arrayOf(android.provider.MediaStore.MediaColumns.DATA),
                              pendingIncluded,
                              null,
                      )
                      ?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
      if (path == null || !java.io.File(path).setLastModified(captureTimeMillis)) {
        android.util.Log.w("CrustModule", "Could not set the gallery file's modified time")
      }
    } catch (e: Exception) {
      android.util.Log.w("CrustModule", "Could not set the gallery file's modified time", e)
    }
  }

  /**
   * Find a completed export from a previous attempt. A crash can happen after MediaStore commits
   * but before JavaScript persists the URI receipt; the stable capture display name, size, and
   * capture time, and Mentra album path let the retry return that receipt instead of inserting a
   * duplicate. Scoping by album is also important before deleting interrupted pending rows: a
   * same-named asset owned by another album must never be treated as ours.
   */
  private fun findExistingGalleryAsset(
          resolver: android.content.ContentResolver,
          collection: android.net.Uri,
          displayNames: List<String>,
          size: Long,
          captureTimeMillis: Long?,
          relativePath: String?,
          ownerPackageName: String,
          requireUniqueMatch: Boolean,
  ): android.net.Uri? {
    val dateColumn = android.provider.MediaStore.Images.ImageColumns.DATE_TAKEN
    if (displayNames.isEmpty()) return null
    val namePlaceholders = displayNames.joinToString(",") { "?" }
    val selectionParts =
            mutableListOf(
                    "${android.provider.MediaStore.MediaColumns.DISPLAY_NAME} IN ($namePlaceholders)",
            )
    val selectionArgs = displayNames.toMutableList()
    if (captureTimeMillis != null) {
      selectionParts.add("$dateColumn = ?")
      selectionArgs.add(captureTimeMillis.toString())
    }
    if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q &&
                    relativePath != null
    ) {
      val pathWithoutTrailingSlash = relativePath.trimEnd('/')
      selectionParts.add(
              "(${android.provider.MediaStore.MediaColumns.RELATIVE_PATH} = ? OR " +
                      "${android.provider.MediaStore.MediaColumns.RELATIVE_PATH} = ?)"
      )
      // MediaProvider normally canonicalizes RELATIVE_PATH with a trailing slash. Accept the
      // caller's original representation too so exports created by older Android builds remain
      // reconcilable, while still requiring an exact Mentra album match.
      selectionArgs.add(pathWithoutTrailingSlash)
      selectionArgs.add("$pathWithoutTrailingSlash/")
      // Never reconcile or delete another application's pending MediaStore row.
      selectionParts.add("${android.provider.MediaStore.MediaColumns.OWNER_PACKAGE_NAME} = ?")
      selectionArgs.add(ownerPackageName)
    }
    val projection =
            mutableListOf(
                            android.provider.BaseColumns._ID,
                            android.provider.MediaStore.MediaColumns.SIZE,
                    )
                    .apply {
              if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                add(android.provider.MediaStore.MediaColumns.IS_PENDING)
              }
            }

    return try {
      resolver
              .query(
                      collection,
                      projection.toTypedArray(),
                      selectionParts.joinToString(" AND "),
                      selectionArgs.toTypedArray(),
                      "${android.provider.BaseColumns._ID} DESC",
              )
              ?.use { cursor ->
                val candidates = mutableListOf<android.net.Uri>()
                val idColumn = cursor.getColumnIndexOrThrow(android.provider.BaseColumns._ID)
                val sizeColumn =
                        cursor.getColumnIndexOrThrow(android.provider.MediaStore.MediaColumns.SIZE)
                val pendingColumn =
                        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                          cursor.getColumnIndex(android.provider.MediaStore.MediaColumns.IS_PENDING)
                        } else {
                          -1
                        }
                while (cursor.moveToNext()) {
                  val uri =
                          android.content.ContentUris.withAppendedId(
                                  collection,
                                  cursor.getLong(idColumn),
                          )
                  if (pendingColumn >= 0 && cursor.getInt(pendingColumn) != 0) {
                    // This app owns the row and it was never published. Remove the interrupted
                    // placeholder before retrying the copy, even if it contains only a prefix.
                    resolver.delete(uri, null, null)
                    continue
                  }
                  if (cursor.getLong(sizeColumn) == size) candidates.add(uri)
                }
                if (requireUniqueMatch) {
                  // A legacy `base.jpg`/`base.mp4` match is safe only when the complete
                  // name/date/size/path/owner fingerprint identifies exactly one asset.
                  candidates.singleOrNull()
                } else {
                  // Capture-derived display names are stable. If an older retry already made
                  // duplicates, reuse the newest completed row instead of creating another.
                  candidates.firstOrNull()
                }
              }
    } catch (error: Exception) {
      android.util.Log.w("CrustModule", "Unable to reconcile existing gallery asset", error)
      null
    }
  }
}
