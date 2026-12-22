package com.mentra.acsmeeting

import com.azure.android.communication.calling.CallState
import com.azure.android.communication.calling.ParticipantState
import com.azure.android.communication.calling.PropertyChangedListener
import com.azure.android.communication.calling.RemoteParticipant
import com.azure.android.communication.calling.TeamsCall
import java.util.UUID

/**
 * One Teams user being rung into a call that is already up, until they join or don't.
 *
 * Everything runs on the session executor: [dispatch] brings ACS's own callbacks there. [complete] is called once.
 */
internal class AddedTeamsUser(
  private val active: TeamsCall,
  private val dispatch: (() -> Unit) -> Unit,
  private val complete: (Result<Map<String, Any>>) -> Unit,
) {
  private var participant: RemoteParticipant? = null
  private val listener = PropertyChangedListener { dispatch { refresh() } }
  private var listed = false
  var settled = false
    private set

  /** [add] asks ACS to ring them. */
  fun ring(add: (TeamsCall) -> RemoteParticipant) {
    try {
      check(active.state == CallState.CONNECTED) { "No connected call" }
      val added = add(active)
      participant = added
      added.addOnStateChangedListener(listener)
      refresh()
    } catch (error: Exception) {
      settle(Result.failure(error))
    }
  }

  /** Where they are now. Also run on every roster change, in case ACS drops them without a last state event. */
  fun refresh() {
    val added = participant ?: return
    if (settled) return
    val gone = active.remoteParticipants.none { it.identifier.rawId == added.identifier.rawId }
    if (!gone) listed = true
    when {
      added.state == ParticipantState.CONNECTED -> settle(Result.success(mapOf("joined" to true)))
      added.state == ParticipantState.DISCONNECTED || (listed && gone) -> {
        val end = added.callEndReason
        settle(
          Result.success(
            buildMap {
              put("joined", false)
              if (end != null) {
                put("endReason_code", end.code)
                put("endReason_subcode", end.subcode)
              }
            },
          ),
        )
      }
    }
  }

  /** The call ended, or the wearer left, before they answered. */
  fun callEnded() = settle(Result.failure(IllegalStateException("The call ended")))

  private fun settle(result: Result<Map<String, Any>>) {
    if (settled) return
    settled = true
    try {
      participant?.removeOnStateChangedListener(listener)
    } catch (_: Exception) {
    }
    complete(result)
  }
}

/**
 * The chat ID ACS wants before it turns a one-to-one Teams call into a group call. A call that has a chat uses it. One
 * that has none gets an ID of its own: Teams takes one that names no chat, so nobody has to be allowed to make chats,
 * and nothing is left in anyone's Teams (design_docs/miniapps/call/directory/spec.md, "Adding people to a call").
 */
internal fun groupCallThreadId(existing: String?): String =
  existing?.takeIf { it.endsWith("@thread.v2") } ?: "19:${UUID.randomUUID().toString().replace("-", "")}@thread.v2"
