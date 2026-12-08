package com.mentra.bluetoothsdk.sgcs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BleSendQueueTest {
    private val pacingMs = 160L
    private val replyTimeoutMs = 2_000L

    /** Right after connect a command waits behind ~15 paced writes; its reply must still count. */
    @Test
    fun `a reply within the timeout after a long queue wait succeeds`() {
        val queue = BleSendQueue<String>()
        var nowMs = 0L
        var replyDeadlineMs: Long? = null
        repeat(15) { queue.add(BleSendQueue.Entry("setup-$it", sessionGeneration = 1)) }
        queue.add(
                BleSendQueue.Entry("cs_vol", sessionGeneration = 1) {
                    replyDeadlineMs = nowMs + replyTimeoutMs
                }
        )

        var sentAtMs = -1L
        while (true) {
            val write = queue.poll(currentGeneration = 1) ?: break
            if (write.payload == "cs_vol") sentAtMs = nowMs
            write.leftQueue()
            nowMs += pacingMs
        }
        assertEquals(15 * pacingMs, sentAtMs)

        // The glasses answer 1 s after the command went out: 3.4 s after it was queued.
        val replyAtMs = sentAtMs + 1_000L
        assertTrue(replyAtMs > replyTimeoutMs)
        assertTrue(replyAtMs < replyDeadlineMs!!)
    }

    @Test
    fun `dropped writes still start their reply timers`() {
        val queue = BleSendQueue<String>()
        val dequeued = mutableListOf<String>()
        queue.add(BleSendQueue.Entry("stale", sessionGeneration = 1) { dequeued += "stale" })
        queue.add(BleSendQueue.Entry("current", sessionGeneration = 2) { dequeued += "current" })
        queue.add(BleSendQueue.Entry("cleared", sessionGeneration = 2) { dequeued += "cleared" })

        val next = queue.poll(currentGeneration = 2)
        assertEquals("current", next?.payload)
        assertEquals(listOf("stale"), dequeued)

        queue.clear()
        assertEquals(listOf("stale", "cleared"), dequeued)
        assertNull(queue.poll(currentGeneration = 2))

        next!!.leftQueue()
        next.leftQueue()
        assertEquals(listOf("stale", "cleared", "current"), dequeued)
    }

    /** A request's timer starts once every write queued before it has left, not at enqueue. */
    @Test
    fun `a request waits for the writes queued ahead of it to leave`() {
        val queue = BleSendQueue<String>()
        var started = 0
        queue.afterQueuedWritesLeave { started++ }
        assertEquals(1, started) // nothing queued: at once

        queue.add(BleSendQueue.Entry("setup", sessionGeneration = 1))
        queue.add(BleSendQueue.Entry("request", sessionGeneration = 1))
        queue.afterQueuedWritesLeave { started++ }
        queue.poll(currentGeneration = 1)!!.leftQueue()
        assertEquals(1, started)
        queue.poll(currentGeneration = 1)!!.leftQueue()
        assertEquals(2, started)
    }
}
