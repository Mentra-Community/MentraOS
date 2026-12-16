package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.sgcs.MentraLiveHeartbeat.Beat
import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLiveHeartbeatTest {
    private val scheduler = FakeMentraLiveScheduler()
    private val guard = BesOtaHeartbeatGuard(leaseDurationMs = 120_000)
    private var ready = true
    private val beats = mutableListOf<Beat>()
    private val heartbeat =
            MentraLiveHeartbeat(
                    scheduler,
                    scheduler.clock,
                    guard::shouldSuppress,
                    linkReady = { ready },
                    onBeat = { beats += it },
                    intervalMs = 30_000,
                    batteryEvery = 3,
            )

    @Test fun `beats every interval after start and asks for the battery every N pings`() {
        heartbeat.start()
        scheduler.advanceBy(29_999)
        assertEquals(emptyList<Beat>(), beats)
        scheduler.advanceBy(60_001)
        assertEquals(listOf(Beat.Ping(1, false), Beat.Ping(2, false), Beat.Ping(3, true)), beats)
        assertEquals(3, heartbeat.pings)
    }

    @Test fun `a beat while not ready or during a BES OTA sends nothing and keeps the count`() {
        heartbeat.start()
        ready = false
        scheduler.advanceBy(30_000)
        ready = true
        guard.refresh(scheduler.now)
        scheduler.advanceBy(30_000)
        guard.clear()
        scheduler.advanceBy(30_000)
        assertEquals(listOf(Beat.NotReady, Beat.BesOtaOwnsUart, Beat.Ping(1, false)), beats)
    }

    @Test fun `stop ends the beats and a restart counts from zero`() {
        heartbeat.start()
        scheduler.advanceBy(60_000)
        heartbeat.stop()
        assertEquals(0, heartbeat.pings)
        scheduler.advanceBy(120_000)
        assertEquals(2, beats.size)
        heartbeat.start()
        heartbeat.start()
        scheduler.advanceBy(30_000)
        assertEquals(Beat.Ping(1, false), beats.last())
        assertEquals(3, beats.size)
    }
}
