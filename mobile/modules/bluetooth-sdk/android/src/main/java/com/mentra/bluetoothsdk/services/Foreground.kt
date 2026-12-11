package com.mentra.bluetoothsdk.services

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.LocationManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceManager
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.debug.BleTraceLogger

class ForegroundService : Service() {
    companion object {
        const val CHANNEL_ID = "MentraServiceChannel"
        const val NOTIFICATION_ID = 1001
        // Android drops notification updates that arrive too quickly, so wait for the state to settle.
        private const val NOTIFICATION_REFRESH_DELAY_MS = 500L
        const val ACTION_REFRESH_TYPES =
                "com.mentra.bluetoothsdk.services.action.REFRESH_FOREGROUND_SERVICE_TYPES"

        internal const val DEFAULT_SERVICE_TYPES =
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE

        internal fun bootstrapServiceType(declaredTypes: Int = DEFAULT_SERVICE_TYPES): Int {
            // Both types can start without a while-in-use permission. The SDK declares
            // CHANGE_WIFI_STATE, which satisfies connectedDevice's prerequisite.
            if (declaredTypes and ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC != 0) {
                return ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            }
            require(declaredTypes and ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE != 0) {
                "The SDK foreground service must declare connectedDevice or dataSync"
            }
            return ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
        }

        internal fun preferredServiceType(
                hasConnectedDeviceAccess: Boolean,
                hasMicrophoneAccess: Boolean,
                hasLocationAccess: Boolean,
                includeMediaPlayback: Boolean = true,
                declaredTypes: Int = DEFAULT_SERVICE_TYPES,
        ): Int {
            var serviceType = 0

            if (includeMediaPlayback) {
                serviceType =
                        serviceType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            }
            if (hasConnectedDeviceAccess) {
                serviceType =
                        serviceType or ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            }
            if (hasMicrophoneAccess) {
                serviceType = serviceType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
            if (hasLocationAccess) {
                serviceType = serviceType or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            }

            serviceType = serviceType and declaredTypes
            return if (serviceType == 0) bootstrapServiceType(declaredTypes) else serviceType
        }
    }

    private var locationTypeRequested = false
    private var currentServiceType = 0
    private var storeListenerId: String? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    // notify() replaces the text without re-running Android's foreground-service type checks,
    // which can reject startForeground() while the app is in the background.
    private val refreshNotification = Runnable {
        if (storeListenerId != null) {
            getSystemService(NotificationManager::class.java)
                    .notify(NOTIFICATION_ID, buildNotification())
        }
    }

    private val declaredServiceTypes: Int by lazy {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            packageManager.getServiceInfo(ComponentName(this, ForegroundService::class.java), 0)
                    .foregroundServiceType
        } else {
            DEFAULT_SERVICE_TYPES
        }
    }

    override fun onCreate() {
        super.onCreate()
        Bridge.log("ForegroundService: onCreate() called")
        BleTraceLogger.logLifecycle(this, "ForegroundService", "service_create")
        storeListenerId = DeviceStore.store.addListener { category, changes ->
            if (category == "glasses" && "connected" in changes) {
                mainHandler.removeCallbacks(refreshNotification)
                mainHandler.postDelayed(refreshNotification, NOTIFICATION_REFRESH_DELAY_MS)
            }
        }
        // Enter the foreground immediately using a type allowed by the host manifest.
        // onStartCommand() replaces this bootstrap type with the
        // eligible long-running types, deliberately omitting dataSync so Android 15's
        // six-hour dataSync timer no longer applies.
        startForegroundWithType(bootstrapServiceType(declaredServiceTypes))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Bridge.log("ForegroundService: onStartCommand() called")
        BleTraceLogger.logLifecycle(
                this,
                "ForegroundService",
                "service_start_command",
                mapOf("action" to intent?.action, "flags" to flags, "startId" to startId)
        )
        if (intent?.action == ACTION_REFRESH_TYPES) {
            // This action is only sent while the host Activity is foregrounded. Android 14+
            // rejects adding a while-in-use location type from the background.
            locationTypeRequested = true
        }
        // Re-check permissions in case they changed
        startForegroundWithAutoDetectedType()
        // A null intent is Android restarting START_STICKY after process death.
        // Do not wait for an Activity/Expo module to restore the native BLE owner.
        if (intent == null && !DeviceManager.isInitialized()) {
            val settings = G2ConnectionRecovery(this).read()
            if (settings != null && !startHostRuntimeRecovery()) {
                Bridge.initialize(applicationContext)
                settings.forEach { (key, value) -> DeviceStore.set("bluetooth", key, value) }
                Bridge.log("ForegroundService: restoring G2 connection after process restart")
                try {
                    DeviceManager.getInstance().connectDefault()
                } catch (error: Exception) {
                    Bridge.log("ForegroundService: G2 recovery failed: ${error.message}")
                }
            }
        }
        return START_STICKY
    }

    private fun startHostRuntimeRecovery(): Boolean {
        // Keep the standalone SDK free of React dependencies. The Mentra App
        // opts in with a private headless service declared by its host module.
        val serviceName = packageManager.getApplicationInfo(packageName, PackageManager.GET_META_DATA)
                .metaData?.getString("com.mentra.bluetoothsdk.RUNTIME_RECOVERY_SERVICE")
                ?: return false
        return try {
            if (startService(Intent().setClassName(packageName, serviceName)) == null) return false
            Bridge.log("ForegroundService: requested host JavaScript runtime recovery")
            true
        } catch (error: Exception) {
            Bridge.log("ForegroundService: host runtime recovery could not start: ${error.message}")
            false
        }
    }

    private fun startForegroundWithAutoDetectedType() {
        startForegroundWithType(detectServiceType())
    }

    private fun startForegroundWithType(serviceType: Int) {
        createNotificationChannel()
        currentServiceType = serviceType
        val notification = buildNotification()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            Bridge.log(
                    "ForegroundService: Starting with type: ${getServiceTypeName(serviceType)}"
            )
            startForeground(NOTIFICATION_ID, notification, serviceType)
        } else {
            Bridge.log("ForegroundService: Starting foreground (pre-Q, no service types)")
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun buildNotification(): Notification {
        val connected = DeviceStore.get("glasses", "connected") == true
        return NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle(if (connected) "Mentra Connected" else "Mentra")
                .setContentText(
                        if (connected) getNotificationText(currentServiceType)
                        else "Glasses not connected"
                )
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setOngoing(true)
                .build()
    }

    private fun detectServiceType(): Int {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return 0 // No service types before Android Q
        }

        // MentraOS uses background audio prompts; Bluetooth-only hosts can omit
        // this type from their merged manifest.
        val includeMediaPlayback =
                declaredServiceTypes and ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK != 0
        if (includeMediaPlayback) {
            Bridge.log("ForegroundService: Added mediaPlayback (supports background audio)")
        }

        // Check Bluetooth permissions
        val hasBluetoothPermission =
                when {
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> {
                        ContextCompat.checkSelfPermission(
                                this,
                                android.Manifest.permission.BLUETOOTH_CONNECT
                        ) == PackageManager.PERMISSION_GRANTED
                    }
                    else -> {
                        ContextCompat.checkSelfPermission(
                                this,
                                android.Manifest.permission.BLUETOOTH
                        ) == PackageManager.PERMISSION_GRANTED
                    }
                }

        // These normal permissions satisfy the connectedDevice FGS prerequisite without
        // waiting for a runtime Bluetooth grant. CHANGE_WIFI_STATE is declared by the SDK;
        // CHANGE_NETWORK_STATE is also accepted when a host app already declares it.
        val hasConnectedDeviceManifestPermission =
                ContextCompat.checkSelfPermission(
                        this,
                        android.Manifest.permission.CHANGE_NETWORK_STATE
                ) == PackageManager.PERMISSION_GRANTED ||
                        ContextCompat.checkSelfPermission(
                                this,
                                android.Manifest.permission.CHANGE_WIFI_STATE
                        ) == PackageManager.PERMISSION_GRANTED

        // Use connectedDevice if we have either Bluetooth or a qualifying normal permission.
        // This avoids falling back to dataSync (which has a six-hour timeout on Android 15+)
        // when users deny Bluetooth permissions.
        val hasConnectedDeviceAccess =
                hasBluetoothPermission || hasConnectedDeviceManifestPermission
        if (hasConnectedDeviceAccess) {
            if (hasBluetoothPermission) {
                Bridge.log("ForegroundService: Added connectedDevice (has Bluetooth permission)")
            } else {
                Bridge.log("ForegroundService: Added connectedDevice (has network control permission)")
            }
        } else {
            Bridge.log("ForegroundService: No qualifying permission for connectedDevice")
        }

        // Check microphone permission
        val hasMicPermission =
                declaredServiceTypes and ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE != 0 &&
                        ContextCompat.checkSelfPermission(this, android.Manifest.permission.RECORD_AUDIO) ==
                                PackageManager.PERMISSION_GRANTED

        if (hasMicPermission) {
            Bridge.log("ForegroundService: Added microphone (has RECORD_AUDIO permission)")
        } else {
            Bridge.log("ForegroundService: Microphone type disabled or permission not granted")
        }

        val hasLocationPermission =
                ContextCompat.checkSelfPermission(
                        this,
                        android.Manifest.permission.ACCESS_FINE_LOCATION
                ) == PackageManager.PERMISSION_GRANTED ||
                        ContextCompat.checkSelfPermission(
                                this,
                                android.Manifest.permission.ACCESS_COARSE_LOCATION
                        ) == PackageManager.PERMISSION_GRANTED
        val locationManager = getSystemService(LocationManager::class.java)
        val isLocationEnabled = locationManager?.isLocationEnabled == true

        val hasLocationAccess =
                declaredServiceTypes and ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION != 0 &&
                        locationTypeRequested && hasLocationPermission && isLocationEnabled
        if (hasLocationAccess) {
            Bridge.log("ForegroundService: Added location (has foreground location permission)")
        } else {
            Bridge.log(
                    "ForegroundService: No location type " +
                            "(requested=$locationTypeRequested, permission=$hasLocationPermission, enabled=$isLocationEnabled)"
            )
        }

        return preferredServiceType(
                hasConnectedDeviceAccess = hasConnectedDeviceAccess,
                hasMicrophoneAccess = hasMicPermission,
                hasLocationAccess = hasLocationAccess,
                includeMediaPlayback = includeMediaPlayback,
                declaredTypes = declaredServiceTypes,
        )
    }

    private fun getNotificationText(serviceType: Int): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return "Service active"

        val hasConnectedDevice =
                (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE) != 0
        val hasMicrophone = (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE) != 0
        val hasLocation = (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION) != 0
        val hasMediaPlayback =
                (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK) != 0

        return when {
            hasConnectedDevice && hasMicrophone && hasLocation ->
                    "Glasses, microphone & location active"
            hasConnectedDevice && hasLocation -> "Smart glasses & location active"
            hasMicrophone && hasLocation -> "Microphone & location active"
            hasLocation -> "Location active"
            hasConnectedDevice && hasMicrophone -> "Glasses & microphone active"
            hasConnectedDevice -> "Smart glasses connected"
            hasMicrophone -> "Microphone active"
            hasMediaPlayback -> "Audio playback active"
            else -> "Syncing data"
        }
    }

    private fun getServiceTypeName(serviceType: Int): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return "legacy"

        val types = mutableListOf<String>()
        if (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC != 0)
                types.add("dataSync")
        if (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE != 0)
                types.add("connectedDevice")
        if (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE != 0)
                types.add("microphone")
        if (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION != 0)
                types.add("location")
        if (serviceType and ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK != 0)
                types.add("mediaPlayback")

        return types.joinToString("|")
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel =
                    NotificationChannel(
                                    CHANNEL_ID,
                                    "Mentra Service",
                                    NotificationManager.IMPORTANCE_LOW
                            )
                            .apply { description = "Maintains connection to smart glasses" }

            val notificationManager = getSystemService(NotificationManager::class.java)
            notificationManager.createNotificationChannel(channel)
        }
    }

    override fun onDestroy() {
        storeListenerId?.let { DeviceStore.store.removeListener(it) }
        storeListenerId = null
        mainHandler.removeCallbacks(refreshNotification)
        // A refresh between stopService() and onDestroy() outlives the service's own notification.
        getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
        BleTraceLogger.logLifecycle(this, "ForegroundService", "service_destroy")
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
