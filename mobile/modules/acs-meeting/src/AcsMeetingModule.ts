import {NativeModule, requireNativeModule} from "expo"

import type {AcsAddedTeamsUser, AcsMeetingJoinOptions, AcsMeetingModuleEvents, AcsMeetingState} from "./AcsMeeting.types"

declare class AcsMeetingNativeModule extends NativeModule<AcsMeetingModuleEvents> {
  supportsTeamsIdentity(): boolean
  join(options: AcsMeetingJoinOptions): Promise<AcsMeetingState>
  /** Sign in to ACS before SoftAP so Teams is not resolved through glasses DNS. */
  prepareAgent(options: {
    token: string
    displayName?: string
    identityMode?: "guest" | "teams-user"
  }): Promise<AcsMeetingState>
  leave(): Promise<void>
  admitParticipant?(participantId: string): Promise<void>
  /**
   * Ring one more Teams user, by directory object ID, into a connected call to a person (`join` with `callee`), which
   * becomes a group call. Resolves when they join, or with ACS's end code when they don't. Rejects when ACS doesn't
   * place the ring, or the call ends first. Android only, until iOS ships an ACS SDK that can add a Teams user.
   */
  addTeamsUser?(teamsUserId: string): Promise<AcsAddedTeamsUser>
  /**
   * Leave, and resolve only once the hang-up, the agent disposal, and the network releases have
   * finished. Use this explicit barrier across platforms; Android `leave()` only queues cleanup.
   */
  leaveAndAwait(options: {timeoutMs: number}): Promise<{completed: boolean}>
  setMuted(muted: boolean): Promise<AcsMeetingState>
  /**
   * Stop or resume the outgoing video stream (ACS `stopVideo`/`startVideo`). The call, the glasses
   * media source and the preview tap stay up; frames are dropped before ACS while stopped.
   */
  setVideoEnabled(enabled: boolean): Promise<AcsMeetingState>
  setAudioSource(source: "glasses" | "phone"): Promise<AcsMeetingState>
  updateVideoSource(whepUrl: string): Promise<void>
  /** Force a WHEP rebuild on the current URL (phone changed networks). */
  restartVideoSource(): Promise<void>
  /**
   * SoftAP: destroy the current ingest listener generation and bind a new one.
   * Resolves with the new URL the glasses must publish to. Rejects rather than
   * reuse a stale listener.
   */
  rebindSoftApIngest(): Promise<string>
  beginTrace(traceId: string): Promise<void>
  getState(): Promise<AcsMeetingState>
}

export default requireNativeModule<AcsMeetingNativeModule>("MentraAcsMeeting")
