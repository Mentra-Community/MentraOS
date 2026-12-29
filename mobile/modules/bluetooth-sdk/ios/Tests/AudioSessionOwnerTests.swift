@testable import MentraBluetoothSDK
import XCTest

/// The shared audio session's one owner: a recorder's category holds while the app plays, and
/// while another recorder starts and stops.
final class AudioSessionOwnerTests: XCTestCase {
    private typealias Owner = AudioSessionOwner

    private final class FakeSession: AudioSessionOwnerSession {
        var current: Owner.Configuration?
        var applied: [Owner.Configuration] = []
        var active = false
        var activations: [Bool] = []
        var probes = 0

        func apply(_ configuration: Owner.Configuration) throws {
            current = configuration
            applied.append(configuration)
        }

        func setActive(_ active: Bool) throws {
            self.active = active
            activations.append(active)
        }

        func withConfiguration<T>(_ configuration: Owner.Configuration, _ body: () -> T) throws -> T {
            let saved = current
            try apply(configuration)
            probes += 1
            defer { current = saved }
            return body()
        }
    }

    /// The lab's case: the phone mic records, then Mentra AI prepares its speech. Setting
    /// `.playback` would take the mic's input away, so the app is told the mic records and holds
    /// back expo-audio's own category write.
    func testPlaybackWhileThePhoneMicRecordsKeepsItsCategory() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.phoneInternal, for: .phoneMic)
        XCTAssertTrue(try owner.configureForPlayback())

        XCTAssertEqual(session.current, Owner.Recording.phoneInternal.configuration)
        XCTAssertEqual(session.applied, [Owner.Recording.phoneInternal.configuration])
        XCTAssertEqual(session.current?.category, .playAndRecord)
    }

    /// The app's speech plays from the speaker while the phone mic records, where the echo
    /// canceller expects it.
    func testThePhoneMicsCategoryPlaysFromTheSpeaker() {
        XCTAssertTrue(Owner.Recording.phoneInternal.configuration.options.contains(.defaultToSpeaker))
    }

    func testPlaybackGetsItsCategoryBackWhenTheMicStops() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.configureForPlayback()
        try owner.startRecording(.phoneInternal, for: .phoneMic)
        owner.stopRecording(for: .phoneMic)

        XCTAssertEqual(session.applied, [Owner.playback, Owner.Recording.phoneInternal.configuration, Owner.playback])
        XCTAssertNil(owner.recording)
    }

    func testStoppingWithoutPlaybackLeavesTheSession() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.bluetoothClassic, for: .phoneMic)
        owner.stopRecording(for: .phoneMic)

        XCTAssertEqual(session.applied, [Owner.Recording.bluetoothClassic.configuration])
    }

    func testPlaybackAloneIsSetOnce() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        XCTAssertFalse(try owner.configureForPlayback())
        XCTAssertFalse(try owner.configureForPlayback())

        XCTAssertEqual(session.applied, [Owner.playback])
    }

    func testTheBluetoothProbeWaitsUntilTheMicStops() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.phoneInternal, for: .phoneMic)
        XCTAssertNil(owner.withTemporaryConfiguration(Owner.bluetoothProbe) { 1 })
        XCTAssertEqual(session.probes, 0)

        owner.stopRecording(for: .phoneMic)
        XCTAssertEqual(owner.withTemporaryConfiguration(Owner.bluetoothProbe) { 1 }, 1)
        XCTAssertEqual(session.probes, 1)
        XCTAssertEqual(session.current, Owner.Recording.phoneInternal.configuration)
    }

    func testAResetSetsTheSessionAgain() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.phoneInternal, for: .phoneMic)
        owner.reapply()

        XCTAssertEqual(session.applied.count, 2)
        XCTAssertEqual(session.applied.last, Owner.Recording.phoneInternal.configuration)
    }

    func testRecordingWinsThenPlayback() {
        XCTAssertEqual(
            Owner.desired(recordings: [.phoneMic: .phoneInternal], playbackRequested: true),
            Owner.Recording.phoneInternal.configuration
        )
        XCTAssertEqual(Owner.desired(recordings: [:], playbackRequested: true), Owner.playback)
        XCTAssertNil(Owner.desired(recordings: [:], playbackRequested: false))
    }

    // MARK: - Two recorders: the SDK's phone mic and a Teams call's

    func testARecorderActivatesTheSessionAndTheLastOneDeactivatesIt() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.phoneInternal, for: .call)
        XCTAssertTrue(session.active)

        owner.stopRecording(for: .call)
        XCTAssertFalse(session.active)
        XCTAssertEqual(session.activations, [true, false])
    }

    /// Mentra AI's mic stops while a Teams call records from the phone: the call keeps its input
    /// and its active session, and the app's playback still may not set the category.
    func testTheCallKeepsItsInputWhenThePhoneMicStops() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.configureForPlayback()
        try owner.startRecording(.phoneInternal, for: .phoneMic)
        try owner.startRecording(.phoneInternal, for: .call)
        owner.stopRecording(for: .phoneMic)

        XCTAssertEqual(session.current, Owner.Recording.phoneInternal.configuration)
        XCTAssertEqual(session.applied, [Owner.playback, Owner.Recording.phoneInternal.configuration])
        XCTAssertTrue(session.active)
        XCTAssertEqual(session.activations, [true, true])
        XCTAssertTrue(try owner.configureForPlayback())
        XCTAssertEqual(owner.recording, .phoneInternal)
    }

    func testThePhoneMicKeepsItsInputWhenTheCallEnds() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.configureForPlayback()
        try owner.startRecording(.phoneInternal, for: .call)
        try owner.startRecording(.phoneInternal, for: .phoneMic)
        owner.stopRecording(for: .call)

        XCTAssertEqual(session.current, Owner.Recording.phoneInternal.configuration)
        XCTAssertTrue(session.active)
        XCTAssertTrue(try owner.configureForPlayback())
    }

    /// When the call ends and nothing else records, the session is as it was before the call:
    /// inactive, in the playback category.
    func testTheCallsEndRestoresPlayback() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.configureForPlayback()
        try owner.startRecording(.phoneInternal, for: .call)
        XCTAssertTrue(try owner.configureForPlayback())
        owner.stopRecording(for: .call)

        XCTAssertEqual(session.applied, [Owner.playback, Owner.Recording.phoneInternal.configuration, Owner.playback])
        XCTAssertFalse(session.active)
        XCTAssertNil(owner.recording)
        XCTAssertFalse(try owner.configureForPlayback())
    }

    /// The phone mic's choice of input sets the session while both record; the call's comes back
    /// once the phone mic stops.
    func testThePhoneMicSetsTheSessionWhileBothRecord() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.phoneInternal, for: .call)
        try owner.startRecording(.bluetoothClassic, for: .phoneMic)
        XCTAssertEqual(session.current, Owner.Recording.bluetoothClassic.configuration)

        owner.stopRecording(for: .phoneMic)
        XCTAssertEqual(session.current, Owner.Recording.phoneInternal.configuration)
        XCTAssertTrue(session.active)
    }

    func testTheBluetoothProbeWaitsUntilTheCallEnds() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.phoneInternal, for: .call)
        XCTAssertNil(owner.withTemporaryConfiguration(Owner.bluetoothProbe) { 1 })

        owner.stopRecording(for: .call)
        XCTAssertEqual(owner.withTemporaryConfiguration(Owner.bluetoothProbe) { 1 }, 1)
    }

    /// The call's capturer stops on every leave, also when it never recorded.
    func testStoppingARecorderThatDoesNotRecordChangesNothing() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.phoneInternal, for: .phoneMic)
        owner.stopRecording(for: .call)

        XCTAssertEqual(session.applied, [Owner.Recording.phoneInternal.configuration])
        XCTAssertEqual(session.activations, [true])
    }

    func testAResetActivatesTheSessionAgainWhileARecorderRecords() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.phoneInternal, for: .call)
        owner.reapply()

        XCTAssertEqual(session.activations, [true, true])
    }
}
