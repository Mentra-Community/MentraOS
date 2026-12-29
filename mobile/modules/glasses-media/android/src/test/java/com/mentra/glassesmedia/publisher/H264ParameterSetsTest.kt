package com.mentra.glassesmedia.publisher

import java.nio.ByteBuffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertNull
import org.junit.Test

class H264ParameterSetsTest {
  private fun bytes(buffer: ByteBuffer) = ByteArray(buffer.remaining()).also { buffer.duplicate().get(it) }

  @Test
  fun aKeyFrameGivesItsSpsAndPpsWithStartCodes() {
    // SPS (3-byte start code), PPS (4-byte), then an IDR slice.
    val frame = ByteBuffer.wrap(byteArrayOf(0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x68, 0x01, 0, 0, 0, 1, 0x65, 0x11))
    val config = H264ParameterSets.find(frame)!!
    assertArrayEquals(byteArrayOf(0, 0, 0, 1, 0x67, 0x42), bytes(config.sps))
    assertArrayEquals(byteArrayOf(0, 0, 0, 1, 0x68, 0x01), bytes(config.pps))
    assertNull(H264ParameterSets.find(ByteBuffer.wrap(byteArrayOf(0, 0, 0, 1, 0x41, 0x22))))
  }
}
