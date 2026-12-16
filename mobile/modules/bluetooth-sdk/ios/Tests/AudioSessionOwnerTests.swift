@testable import MentraBluetoothSDK
import XCTest

/// The shared audio session's one owner: the phone mic's category holds while the app plays.
final class AudioSessionOwnerTests: XCTestCase {
    private typealias Owner = AudioSessionOwner

    private final class FakeSession: AudioSessionOwnerSession {
        var current: Owner.Configuration?
        var applied: [Owner.Configuration] = []
        var probes = 0

        func apply(_ configuration: Owner.Configuration) throws {
            current = configuration
            applied.append(configuration)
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
        try owner.startRecording(.phoneInternal)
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
        try owner.startRecording(.phoneInternal)
        owner.stopRecording()

        XCTAssertEqual(session.applied, [Owner.playback, Owner.Recording.phoneInternal.configuration, Owner.playback])
        XCTAssertNil(owner.recording)
    }

    func testStoppingWithoutPlaybackLeavesTheSession() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.bluetoothClassic)
        owner.stopRecording()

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
        try owner.startRecording(.phoneInternal)
        XCTAssertNil(owner.withTemporaryConfiguration(Owner.bluetoothProbe) { 1 })
        XCTAssertEqual(session.probes, 0)

        owner.stopRecording()
        XCTAssertEqual(owner.withTemporaryConfiguration(Owner.bluetoothProbe) { 1 }, 1)
        XCTAssertEqual(session.probes, 1)
        XCTAssertEqual(session.current, Owner.Recording.phoneInternal.configuration)
    }

    func testAResetSetsTheSessionAgain() throws {
        let session = FakeSession()
        let owner = Owner(session: session)
        try owner.startRecording(.phoneInternal)
        owner.reapply()

        XCTAssertEqual(session.applied.count, 2)
        XCTAssertEqual(session.applied.last, Owner.Recording.phoneInternal.configuration)
    }

    func testRecordingWinsThenPlayback() {
        XCTAssertEqual(Owner.desired(recording: .phoneInternal, playbackRequested: true), Owner.Recording.phoneInternal.configuration)
        XCTAssertEqual(Owner.desired(recording: nil, playbackRequested: true), Owner.playback)
        XCTAssertNil(Owner.desired(recording: nil, playbackRequested: false))
    }
}
