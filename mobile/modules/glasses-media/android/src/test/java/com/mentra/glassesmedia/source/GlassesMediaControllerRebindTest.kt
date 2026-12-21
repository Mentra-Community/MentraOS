package com.mentra.glassesmedia.source

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.After
import org.junit.Test

class GlassesMediaControllerRebindTest {

  @After
  fun restoreKillSwitch() {
    MediaDiagnostics.SOFTAP_RECOVERY_ENABLED = true
  }

  private class RebindFakeSource : GlassesMediaSource {
    var nextUrl: String? = "http://127.0.0.1:2/whip"
    var restarted = 0
    override var state: SourceState = SourceState.IDLE
    override var ingestUrl: String? = "http://127.0.0.1:1/whip"

    override fun start(config: SourceConfig) {
      ingestUrl = nextUrl
      state = SourceState.CONNECTING
    }

    override fun restart(config: SourceConfig) {
      restarted += 1
      start(config)
    }

    override fun stop() {
      state = SourceState.IDLE
    }

    override fun setPcmDeliveryEnabled(enabled: Boolean) = Unit

  }

  private fun controller(source: RebindFakeSource): GlassesMediaController {
    val controller = GlassesMediaController { _, _, _ -> source }
    controller.attach(
      video = { _ -> },
      pcm = { _, _, _ -> },
      config = SourceConfig("", SourceKind.SOFTAP, bindAddress = "127.0.0.1"),
    )
    // attach() starts the source and would consume nextUrl. Restore the "old" URL the
    // rebind check compares against, then set the URL restart should mint.
    source.ingestUrl = "http://127.0.0.1:1/whip"
    source.nextUrl = "http://127.0.0.1:2/whip"
    source.restarted = 0
    return controller
  }

  @Test
  fun rebindReturnsAFreshTarget() {
    val source = RebindFakeSource()
    val controller = controller(source)

    val url = controller.rebindIngest(
      SourceConfig("", SourceKind.SOFTAP, bindAddress = "127.0.0.1"),
    )

    assertThat(url).isEqualTo("http://127.0.0.1:2/whip")
    assertThat(source.restarted).isEqualTo(1)
  }

  @Test
  fun rebindThrowsWhenTheNewUrlIsUnchanged() {
    val source = RebindFakeSource()
    val controller = controller(source)
    source.nextUrl = source.ingestUrl

    assertThatThrownBy {
      controller.rebindIngest(
        SourceConfig("", SourceKind.SOFTAP, bindAddress = "127.0.0.1"),
      )
    }.isInstanceOf(IllegalStateException::class.java)
      .hasMessageContaining("did not mint a new listener")
  }

  @Test
  fun rebindThrowsWhenTheNewUrlIsNull() {
    val source = RebindFakeSource()
    val controller = controller(source)
    source.nextUrl = null

    assertThatThrownBy {
      controller.rebindIngest(
        SourceConfig("", SourceKind.SOFTAP, bindAddress = "127.0.0.1"),
      )
    }.isInstanceOf(IllegalStateException::class.java)
      .hasMessageContaining("did not mint a new listener")
  }

  @Test
  fun rebindThrowsWhenRecoveryIsDisabled() {
    val source = RebindFakeSource()
    val controller = controller(source)
    MediaDiagnostics.SOFTAP_RECOVERY_ENABLED = false

    assertThatThrownBy {
      controller.rebindIngest(
        SourceConfig("", SourceKind.SOFTAP, bindAddress = "127.0.0.1"),
      )
    }.isInstanceOf(IllegalStateException::class.java)
      .hasMessageContaining("disabled")
    assertThat(source.restarted).isEqualTo(0)
  }
}
