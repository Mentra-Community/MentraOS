package com.mentra.acsmeeting

import com.azure.android.communication.calling.CallEndReason
import com.azure.android.communication.calling.CallState
import com.azure.android.communication.calling.ParticipantState
import com.azure.android.communication.calling.PropertyChangedListener
import com.azure.android.communication.calling.RemoteParticipant
import com.azure.android.communication.calling.TeamsCall
import com.azure.android.communication.common.MicrosoftTeamsUserIdentifier
import org.assertj.core.api.Assertions.assertThat
import org.junit.Test
import org.mockito.ArgumentCaptor
import org.mockito.Mockito.*

class AddedTeamsUserTest {
  private class Harness {
    val call = mock(TeamsCall::class.java)
    val person = mock(RemoteParticipant::class.java)
    val results = mutableListOf<Result<Map<String, Any>>>()
    val added = AddedTeamsUser(call, { it() }) { results += it }

    init {
      `when`(call.state).thenReturn(CallState.CONNECTED)
      `when`(person.identifier).thenReturn(MicrosoftTeamsUserIdentifier("9b1e0000-0000-0000-0000-000000000001"))
      `when`(person.state).thenReturn(ParticipantState.CONNECTING)
      `when`(call.remoteParticipants).thenReturn(emptyList())
    }

    fun ring() = added.ring { person }

    fun state(next: ParticipantState) {
      `when`(person.state).thenReturn(next)
      val listener = ArgumentCaptor.forClass(PropertyChangedListener::class.java)
      verify(person).addOnStateChangedListener(listener.capture())
      listener.value.onPropertyChanged(null)
    }

    fun endedWith(code: Int, subcode: Int) {
      val reason = mock(CallEndReason::class.java)
      `when`(reason.code).thenReturn(code)
      `when`(reason.subcode).thenReturn(subcode)
      `when`(person.callEndReason).thenReturn(reason)
    }
  }

  @Test fun waitsWhileTheirTeamsRingsThenSaysTheyJoinedOnce() {
    val h = Harness()
    h.ring()
    h.state(ParticipantState.RINGING)
    assertThat(h.results).isEmpty()
    h.state(ParticipantState.CONNECTED)
    h.added.callEnded()
    assertThat(h.results.map { it.getOrThrow() }).containsExactly(mapOf("joined" to true))
  }

  @Test fun givesTeamsEndCodeWhenTheyDecline() {
    val h = Harness()
    h.ring()
    h.endedWith(603, 0)
    h.state(ParticipantState.DISCONNECTED)
    assertThat(h.results.single().getOrThrow())
      .isEqualTo(mapOf("joined" to false, "endReason_code" to 603, "endReason_subcode" to 0))
  }

  @Test fun droppedFromTheRosterWithoutALastStateDidNotJoin() {
    val h = Harness()
    h.ring()
    h.added.refresh() // Not on the roster yet: still being added.
    `when`(h.call.remoteParticipants).thenReturn(listOf(h.person))
    h.added.refresh()
    assertThat(h.results).isEmpty()
    `when`(h.call.remoteParticipants).thenReturn(emptyList())
    h.added.refresh()
    assertThat(h.results.single().getOrThrow()).isEqualTo(mapOf("joined" to false))
  }

  @Test fun failsWhenTheCallEndsFirstOrAcsRefuses() {
    val ended = Harness()
    ended.ring()
    ended.added.callEnded()
    assertThat(ended.results.single().exceptionOrNull()).hasMessageContaining("call ended")

    val refused = Harness()
    refused.added.ring { throw IllegalStateException("thread ID is missing") }
    assertThat(refused.results.single().exceptionOrNull()).hasMessageContaining("thread ID")

    val over = Harness()
    `when`(over.call.state).thenReturn(CallState.DISCONNECTED)
    over.added.ring { error("never asked") }
    assertThat(over.results.single().exceptionOrNull()).hasMessageContaining("No connected call")
  }

  @Test fun usesTheCallsGroupChatOrAnIdOfItsOwn() {
    assertThat(groupCallThreadId("19:abc@thread.v2")).isEqualTo("19:abc@thread.v2")
    // A one-to-one chat isn't a group's.
    for (none in listOf(null, "", "19:one_two@unq.gbl.spaces")) {
      assertThat(groupCallThreadId(none)).matches("19:[0-9a-f]{32}@thread\\.v2")
    }
  }
}
