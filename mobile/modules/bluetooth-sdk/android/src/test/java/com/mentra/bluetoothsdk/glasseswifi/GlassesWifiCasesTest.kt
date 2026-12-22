package com.mentra.bluetoothsdk.glasseswifi

import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Runs test-cases/glasses-wifi.json, the cases the Swift port runs too. */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class GlassesWifiCasesTest {
    private class FakePlatform : GlassesWifiPlatform {
        var permission = true
        var phoneWifi = true
        var wifiDirect = false
        var updateOnly = false
        var internetBefore = true
        var failInternetCheck = false
        var internetAfter = true
        var waitForInternet = false
        val pendingInternet = ArrayDeque<CompletableDeferred<Boolean>>()
        var hotspotCutsInternet = false
        var link = GlassesWifiPlatform.GlassesLink(connected = true, ready = true)
        val calls = mutableListOf<String>()
        val hotspotScript = ArrayDeque<Any>()
        val joinScript = ArrayDeque<Any>()
        val lanScript = ArrayDeque<Any>()
        val directScript = ArrayDeque<Any>()
        val pendingHotspots = ArrayDeque<CompletableDeferred<GlassesWifiPlatform.Hotspot>>()
        val pendingJoins = ArrayDeque<CompletableDeferred<String?>>()
        private var joins = 0

        override suspend fun wifiPermissionGranted() = permission

        override suspend fun phoneWifiEnabled() = phoneWifi

        override suspend fun chooseLink() =
            GlassesWifiPlatform.LinkChoice(if (wifiDirect) GlassesWifiKind.WIFI_DIRECT else GlassesWifiKind.HOTSPOT, "test", updateOnly)

        fun resetInternet(online: Boolean) {
            joins = 0
            internetBefore = online
        }

        override suspend fun phoneHasInternet(): Boolean {
            if (joins == 0) return internetBefore
            if (failInternetCheck) throw SecurityException("Cannot observe connectivity")
            return false
        }

        override suspend fun hotspotLeavesNoInternet() = hotspotCutsInternet

        override suspend fun awaitPhoneInternet(timeoutMs: Long): Boolean {
            calls += if (timeoutMs == 30000L) "await internet" else "await internet $timeoutMs"
            if (!waitForInternet) return internetAfter
            val pending = CompletableDeferred<Boolean>()
            pendingInternet += pending
            return pending.await()
        }

        override suspend fun setHotspot(enabled: Boolean): GlassesWifiPlatform.Hotspot {
            calls += if (enabled) "hotspot on" else "hotspot off"
            val answer = hotspotScript.removeFirstOrNull() ?: return hotspot(if (enabled) "enabled" else "disabled")
            if (answer == "pending") {
                val pending = CompletableDeferred<GlassesWifiPlatform.Hotspot>()
                pendingHotspots += pending
                return pending.await()
            }
            failure(answer)?.let { throw it }
            return hotspot(answer)
        }

        override suspend fun joinHotspot(
            ssid: String,
            password: String,
            gateway: String?,
            frequency: Int?,
            purpose: GlassesWifiPurpose,
            onPermissionRequired: (String) -> Unit,
        ): String? {
            joins++
            calls += "join $ssid" + if (purpose == GlassesWifiPurpose.INCOMING_SERVER) " incoming" else ""
            val answer = joinScript.removeFirstOrNull() ?: return "192.168.43.20"
            if (answer == "pending") {
                val pending = CompletableDeferred<String?>()
                pendingJoins += pending
                return pending.await()
            }
            failure(answer)?.let { throw it }
            return answer as String
        }

        override suspend fun tryLan(purpose: GlassesWifiPurpose): GlassesWifiBinding? {
            val answer = lanScript.removeFirstOrNull() ?: return null
            calls += "probe lan"
            failure(answer)?.let { throw it }
            val result = if (answer == "pending") {
                val pending = CompletableDeferred<String?>()
                pendingJoins += pending
                pending.await()
            } else answer
            if (result == "unavailable") return null
            check(result == "ready" && purpose == GlassesWifiPurpose.OUTGOING_CLIENT)
            return GlassesWifiBinding("LAN", "", "session.invalid", "10.0.0.20", kind = GlassesWifiKind.LAN)
        }

        override suspend fun joinWifiDirect(purpose: GlassesWifiPurpose): GlassesWifiPlatform.DirectJoin {
            joins++
            calls += "join direct"
            directScript.removeFirstOrNull()?.let { answer -> failure(answer)?.let { throw it } }
            return GlassesWifiPlatform.DirectJoin("DIRECT-ML-abcd", "192.168.43.50", "192.168.43.1")
        }

        override suspend fun leave() {
            calls += "leave"
            while (pendingJoins.isNotEmpty()) pendingJoins.removeFirst().completeExceptionally(Exception("join stopped"))
        }

        override fun glassesLink() = link

        fun hotspot(answer: Any): GlassesWifiPlatform.Hotspot =
            when (answer) {
                "enabled" -> GlassesWifiPlatform.Hotspot("enabled", "MentraLive_abc123", "pw", "192.168.43.1")
                "disabled" -> GlassesWifiPlatform.Hotspot("disabled")
                is JSONObject ->
                    GlassesWifiPlatform.Hotspot(
                        answer.getString("state"),
                        answer.optString("ssid").ifEmpty { null },
                        answer.optString("password").ifEmpty { null },
                        answer.optString("localIp").ifEmpty { "192.168.43.1" },
                    )
                else -> error("Unknown hotspot answer $answer")
            }

        private fun failure(answer: Any): Exception? {
            val obj = answer as? JSONObject ?: return null
            if (!obj.has("error")) return null
            val message = obj.getString("error")
            return if (obj.has("code")) CodedError(obj.getString("code"), message) else Exception(message)
        }
    }

    @Test fun internetObserverAndNarrationFailuresNeverStrandTheCall() = runTest {
        for (failCheck in listOf(true, false)) {
            val fake = FakePlatform().apply { failInternetCheck = failCheck }
            val service = GlassesWifiService(fake, StandardTestDispatcher(testScheduler)) { testScheduler.currentTime }
            try {
                val gallery = service.hold(GlassesWifiHoldOptions("gallery"))
                val call = service.hold(GlassesWifiHoldOptions("call", needsPhoneInternet = true, report = { error("Unavailable UI") }))
                assertEquals(gallery.binding, call.ready())
                assertEquals(!failCheck, "await internet" in fake.calls)
                call.release()
                gallery.release()
            } finally {
                service.close()
            }
        }
    }

    @Test fun preUpdateRadioOnlyServesOta() = runTest {
        val fake = FakePlatform().apply { wifiDirect = true; updateOnly = true }
        val service = GlassesWifiService(fake, StandardTestDispatcher(testScheduler)) { testScheduler.currentTime }
        try {
            suspend fun denied() {
                val error = runCatching { service.hold(GlassesWifiHoldOptions("gallery-sync")) }.exceptionOrNull()
                assertEquals("UPDATE_REQUIRED", (error as GlassesWifiException).code)
            }
            denied()
            assertEquals(false, "join direct" in fake.calls)
            val hold = service.hold(GlassesWifiHoldOptions("hotspot-ota"))
            assertEquals(GlassesWifiKind.WIFI_DIRECT, hold.binding.kind)
            denied()
            hold.release()
        } finally {
            service.close()
        }
    }

    private class Held {
        var state = "pending"
        var hold: GlassesWifiHold? = null
        var job: Job? = null
        val events = mutableListOf<String>()
        var beforeJoin: CompletableDeferred<Unit>? = null

        fun describe(): String = hold?.binding?.let { "held ${it.ssid} ${it.phoneIpv4 ?: "-"}" } ?: state
    }

    @Test
    fun theSharedCases() {
        val cases = JSONObject(File("../test-cases/glasses-wifi.json").readText()).getJSONArray("cases")
        for (i in 0 until cases.length()) run(cases.getJSONObject(i))
    }

    private fun describe(event: GlassesWifiEvent): String =
        when (event) {
            is GlassesWifiEvent.Lost -> "lost ${event.reason}"
            is GlassesWifiEvent.Restored -> "restored ${event.binding.ssid} ${event.binding.phoneIpv4 ?: "-"}"
        }

    private fun run(case: JSONObject) =
        runTest {
            val name = case.getString("name")
            val dispatcher = StandardTestDispatcher(testScheduler)
            val fake = FakePlatform()
            val service = GlassesWifiService(fake, dispatcher) { testScheduler.currentTime }
            val edges = mutableListOf<String>()
            val failures = mutableListOf<String>()
            val holds = mutableMapOf<String, Held>()
            val readies = mutableMapOf<String, String>()
            service.addLinkListener { link -> edges += if (link == null) "down" else "up ${link.ssid}" }
            service.addWifiDirectJoinFailureListener { failure ->
                failures += "${failure.error.code ?: "-"} for ${failure.consumers.joinToString(",")}"
            }

            fun held(consumer: String, record: Held, hold: GlassesWifiHold?) {
                if (hold == null) {
                    record.state = "none"
                    return
                }
                record.hold = hold
                hold.addListener { record.events += describe(it) }
            }

            val steps = case.getJSONArray("steps")
            for (s in 0 until steps.length()) {
                val step = steps.getJSONObject(s)
                val where = "$name, step ${s + 1}"
                when {
                    step.has("set") -> {
                        val set = step.getJSONObject("set")
                        for (key in set.keys()) {
                            val value = set.getBoolean(key)
                            when (key) {
                                "wifiDirect" -> fake.wifiDirect = value
                                "permission" -> fake.permission = value
                                "phoneWifi" -> fake.phoneWifi = value
                                "internetBefore" -> fake.internetBefore = value
                                "internetPending" -> fake.waitForInternet = value
                                "resetInternet" -> fake.resetInternet(value)
                                "internetAfter" -> fake.internetAfter = value
                                "hotspotCutsInternet" -> fake.hotspotCutsInternet = value
                                else -> error("$where: unknown setting $key")
                            }
                        }
                    }
                    step.has("hotspotAnswers") -> fake.hotspotScript.addAll(list(step.getJSONArray("hotspotAnswers")))
                    step.has("joinAnswers") -> fake.joinScript.addAll(list(step.getJSONArray("joinAnswers")))
                    step.has("lanAnswers") -> fake.lanScript.addAll(list(step.getJSONArray("lanAnswers")))
                    step.has("directJoinAnswers") -> fake.directScript.addAll(list(step.getJSONArray("directJoinAnswers")))
                    step.has("answer") ->
                        when (step.getString("answer")) {
                            "internet" -> fake.pendingInternet.removeFirst().complete(step.getBoolean("value"))
                            "hotspot" -> fake.pendingHotspots.removeFirst().complete(fake.hotspot(step.get("value")))
                            "join" -> fake.pendingJoins.removeFirst().complete(step.getString("value"))
                            else -> error("$where: unknown answer")
                        }
                    step.has("hold") -> {
                        val consumer = step.getString("hold")
                        val record = Held()
                        holds[consumer] = record
                        val beforeJoin: (suspend (String) -> Unit)? =
                            if (step.optString("beforeJoin") == "pending") {
                                { ssid ->
                                    fake.calls += "beforeJoin $consumer $ssid"
                                    val finish = CompletableDeferred<Unit>()
                                    record.beforeJoin = finish
                                    finish.await()
                                }
                            } else {
                                null
                            }
                        val options =
                            GlassesWifiHoldOptions(
                                consumer,
                                GlassesWifiPurpose.fromWire(step.optString("purpose").ifEmpty { null }),
                                beforeJoin,
                                needsPhoneInternet = step.optBoolean("needsPhoneInternet"),
                            )
                        record.job =
                            backgroundScope.launch(dispatcher) {
                                try {
                                    held(consumer, record, service.hold(options))
                                } catch (error: CancellationException) {
                                    record.state = "cancelled"
                                    throw error
                                } catch (error: GlassesWifiException) {
                                    record.state = "failed ${error.stage.wire} ${error.code ?: "-"}: ${error.message}"
                                } catch (error: Exception) {
                                    record.state = "failed: ${error.message}"
                                }
                            }
                    }
                    step.has("holdIfUp") -> {
                        val consumer = step.getString("holdIfUp")
                        val record = Held()
                        holds[consumer] = record
                        backgroundScope.launch(dispatcher) { held(consumer, record, service.holdIfUp(consumer)) }
                    }
                    step.has("finish") -> {
                        val consumer = step.getString("finish").removePrefix("beforeJoin ")
                        val finish = holds.getValue(consumer).beforeJoin!!
                        if (step.has("error")) finish.completeExceptionally(Exception(step.getString("error"))) else finish.complete(Unit)
                    }
                    step.has("close") -> service.close()
                    step.has("cancel") -> holds.getValue(step.getString("cancel")).job!!.cancel()
                    step.has("release") -> {
                        val hold = holds.getValue(step.getString("release")).hold!!
                        backgroundScope.launch(dispatcher) { hold.release() }
                    }
                    step.has("ready") -> {
                        val consumer = step.getString("ready")
                        val hold = holds.getValue(consumer).hold!!
                        readies[consumer] = "waiting"
                        backgroundScope.launch(dispatcher) {
                            readies[consumer] =
                                try {
                                    hold.ready().let { "ready ${it.ssid} ${it.phoneIpv4 ?: "-"}" }
                                } catch (error: CancellationException) {
                                    throw error
                                } catch (error: Exception) {
                                    "failed: ${error.message}"
                                }
                        }
                    }
                    step.has("glasses") -> {
                        fake.link =
                            when (val state = step.getString("glasses")) {
                                "ready" -> GlassesWifiPlatform.GlassesLink(connected = true, ready = true)
                                "connected" -> GlassesWifiPlatform.GlassesLink(connected = true, ready = false)
                                "disconnected" -> GlassesWifiPlatform.GlassesLink(connected = false, ready = false)
                                else -> error("$where: unknown glasses state $state")
                            }
                        service.onGlassesLink(fake.link)
                    }
                    step.has("networkLost") ->
                        service.onNetworkLost(if (step.isNull("networkLost")) null else step.getString("networkLost"))
                    step.has("phoneWifi") -> {
                        check(step.getString("phoneWifi") == "on") { "$where: unknown phoneWifi report" }
                        fake.phoneWifi = true
                        service.onPhoneWifiEnabled()
                    }
                    step.has("hotspotReport") -> service.onHotspotReport(step.getString("hotspotReport"))
                    step.has("advance") -> testScheduler.advanceTimeBy(step.getLong("advance"))
                    step.has("expect") -> {
                        val expect = step.getJSONObject("expect")
                        expect.optJSONArray("calls")?.let { assertEquals("$where: calls", strings(it), fake.calls.toList()) }
                        expect.optJSONArray("edges")?.let { assertEquals("$where: edges", strings(it), edges.toList()) }
                        expect.optJSONArray("failures")?.let { assertEquals("$where: failures", strings(it), failures.toList()) }
                        expect.optJSONObject("events")?.let { events ->
                            for (holder in events.keys()) {
                                assertEquals("$where: $holder events", strings(events.getJSONArray(holder)), holds.getValue(holder).events.toList())
                            }
                        }
                        expect.optJSONObject("holds")?.let { expected ->
                            for (holder in expected.keys()) {
                                assertEquals("$where: $holder", expected.getString(holder), holds.getValue(holder).describe())
                            }
                        }
                        expect.optJSONObject("readies")?.let { expected ->
                            for (holder in expected.keys()) {
                                assertEquals("$where: $holder ready", expected.getString(holder), readies[holder])
                            }
                        }
                        if (expect.has("kind")) assertEquals("$where: kind", expect.getString("kind"), service.link?.kind?.wire)
                        if (expect.has("link")) {
                            assertEquals("$where: link", expect.getString("link"), service.link?.let { "up ${it.ssid}" } ?: "down")
                        }
                        fake.calls.clear()
                        edges.clear()
                        failures.clear()
                        holds.values.forEach { it.events.clear() }
                    }
                    else -> error("$where: unknown step $step")
                }
                // Everything due by now runs: an advance runs what falls due at its end too.
                testScheduler.runCurrent()
            }
            service.close()
        }

    private fun list(array: JSONArray): List<Any> = (0 until array.length()).map { array.get(it) }

    private fun strings(array: JSONArray): List<String> = (0 until array.length()).map { array.getString(it) }
}
