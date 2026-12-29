package com.mentra.glassesmedia.source

import android.content.Context
import org.assertj.core.api.Assertions.assertThat
import org.junit.Test
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.mock
import org.mockito.Mockito.verify
import org.webrtc.MediaConstraints
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

/**
 * An answer with no candidates at all is gathered again on a new peer, a bounded number of times,
 * inside one transport offer. Each pass is a real [LocalWhipIngestSource.negotiate] on
 * mocked libwebrtc peers that complete their gathering with the given local description.
 */
class LocalWhipGatherRetryTest {

  private val offer = sdp("a=candidate:1 1 udp 2122260223 192.168.43.20 51234 typ host generation 0")
  private val emptyAnswer = sdp()
  private val answer = sdp("a=candidate:1 1 udp 2122260223 192.168.43.1 40000 typ host generation 0")

  @Test
  fun `an empty gather is gathered again on a new peer, which answers`() {
    val (source, peers) = sourceAnswering(emptyAnswer, answer)

    val result = source.negotiate("session", offer)

    assertThat(result.getOrNull()).isEqualTo(answer + "\r\n")
    assertThat(peers).hasSize(2)
    verify(peers[0]).close()
    verify(peers[0]).dispose()
    assertThat(currentPeer(source)).isSameAs(peers[1])
  }

  @Test
  fun `the start fails once every pass gathered nothing`() {
    val (source, peers) = sourceAnswering(*Array(LocalWhipIngestSource.MAX_GATHER_ATTEMPTS) { emptyAnswer })

    val result = source.negotiate("session", offer)

    assertThat(result.exceptionOrNull()).hasMessage(SoftApSdpGuard.REASON_NO_CANDIDATES)
    assertThat(peers).hasSize(LocalWhipIngestSource.MAX_GATHER_ATTEMPTS)
    peers.forEach { verify(it).dispose() }
    assertThat(currentPeer(source)).isNull()
    assertThat(source.state).isEqualTo(SourceState.FAILED)
  }

  private fun sdp(vararg lines: String) =
    (listOf("v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96") + lines).joinToString("\r\n")

  /** A source whose factory hands out one peer per pass, each gathering the next of [answers]. */
  private fun sourceAnswering(vararg answers: String): Pair<LocalWhipIngestSource, List<PeerConnection>> {
    val source = LocalWhipIngestSource(mock(Context::class.java), {}, { _, _, _ -> })
    for ((field, address) in mapOf("localAddress" to "192.168.43.1", "peerAddress" to "192.168.43.20")) {
      LocalWhipIngestSource::class.java.getDeclaredField(field).apply { isAccessible = true }.set(source, address)
    }
    val peers = mutableListOf<PeerConnection>()
    val factory = mock(PeerConnectionFactory::class.java)
    doAnswer { call ->
      val observer = call.getArgument<PeerConnection.Observer>(1)
      peerGathering(answers[peers.size], observer).also { peers += it }
    }.`when`(factory).createPeerConnection(any(PeerConnection.RTCConfiguration::class.java), any(PeerConnection.Observer::class.java))
    LocalWhipIngestSource::class.java.getDeclaredField("factory").apply { isAccessible = true }.set(source, factory)
    return source to peers
  }

  private fun peerGathering(local: String, observer: PeerConnection.Observer): PeerConnection {
    val peer = mock(PeerConnection::class.java)
    val description = SessionDescription(SessionDescription.Type.ANSWER, local)
    doAnswer { it.getArgument<SdpObserver>(0).onSetSuccess() }
      .`when`(peer).setRemoteDescription(any(SdpObserver::class.java), any(SessionDescription::class.java))
    doAnswer { it.getArgument<SdpObserver>(0).onCreateSuccess(description) }
      .`when`(peer).createAnswer(any(SdpObserver::class.java), any(MediaConstraints::class.java))
    doAnswer {
      it.getArgument<SdpObserver>(0).onSetSuccess()
      observer.onIceGatheringChange(PeerConnection.IceGatheringState.COMPLETE)
    }.`when`(peer).setLocalDescription(any(SdpObserver::class.java), any(SessionDescription::class.java))
    doAnswer { description }.`when`(peer).localDescription
    return peer
  }

  private fun currentPeer(source: LocalWhipIngestSource) =
    LocalWhipIngestSource::class.java.getDeclaredField("pc").apply { isAccessible = true }.get(source)
}
