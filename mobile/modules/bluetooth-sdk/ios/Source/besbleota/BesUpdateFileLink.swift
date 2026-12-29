import Foundation
#if canImport(UIKit)
    import UIKit
#endif

/// The transport's file link to the BES updater, the Swift port of the Android SDK's
/// `besbleota/BesUpdateFileLink.kt`: Mentra Live 2's BES firmware (`update_ota.bin`) over the BES
/// update channel (GATT 6666/7777) of the glasses' Bluetooth link, which ends at the BES2700
/// without the glasses' Android side. The image is the update itself, so a file here ends with the
/// BES applying it: the send succeeds once the BES confirmed Apply, or dropped the link to restart
/// before its reply arrived. It installs whatever image it is given. The app should stay in the
/// foreground: iOS gives a backgrounded app only a short grace period.
final class BesUpdateFileLink: TransportFileLink, @unchecked Sendable {
    let name = GlassesTransport.besUpdate
    private weak var glasses: MentraLiveBase?
    private let worker = DispatchQueue(label: "com.mentra.besbleota.worker")

    init(glasses: MentraLiveBase) {
        self.glasses = glasses
    }

    func isUp() -> Bool {
        glasses?.besUpdateAvailable ?? false
    }

    func carries(_ file: TransportOutgoingFile) -> Bool {
        !file.needsFastLink && file.whole
    }

    func sendFile(_: String, _ file: TransportOutgoingFile,
                  progress: @escaping @Sendable (Int64, Int64) -> Void, done: @escaping @Sendable (String?) -> Void)
    {
        Task { @MainActor [weak glasses, worker] in
            // An attached channel is closed whatever happens next, so the link stops routing to it.
            let attached = Result { () throws -> MentraLiveBesUpdateChannel in
                guard let glasses else { throw BesBleOtaError(message: "No Mentra Live glasses are connected") }
                return try glasses.attachBesUpdateChannel()
            }
            worker.async {
                do {
                    try Self.install(try attached.get(), file.path, progress)
                    done(nil)
                } catch {
                    Bridge.log("BesBleOta: BES update failed: \(error.localizedDescription)")
                    done(error.localizedDescription)
                }
            }
        }
    }

    private static func install(_ channel: MentraLiveBesUpdateChannel, _ path: String,
                                _ progress: @escaping @Sendable (Int64, Int64) -> Void) throws
    {
        defer { channel.close() }
        let image = try BesBleOtaImage.read(path)
        let background = beginBackgroundTime()
        defer { endBackgroundTime(background) }
        try channel.open()
        let session = BesBleOtaSession(link: try BesBleOtaChannelLink(channel))
        try session.transfer(image) { sent, total in
            Bridge.log("BesBleOta: segment verified at \(sent) of \(total) bytes")
            progress(Int64(sent), Int64(total))
        }
        Bridge.log("BesBleOta: whole image verified, applying")
        do {
            try session.apply()
        } catch {
            if channel.isConnected { throw error }
            // The BES can restart before its Apply reply reaches us.
            Bridge.log("BesBleOta: Bluetooth dropped before the Apply reply arrived; the version after the restart tells")
            return
        }
        let restarted = channel.awaitLinkLost(timeout: 40)
        Bridge.log(restarted ? "BesBleOta: BES confirmed Apply and restarted" : "BesBleOta: BES confirmed Apply but kept the link")
    }

    // A transfer takes minutes: ask iOS to keep running if the user leaves the app meanwhile.
    private static func beginBackgroundTime() -> Int {
        #if canImport(UIKit)
            return DispatchQueue.main.sync {
                UIApplication.shared.beginBackgroundTask(withName: "MentraBesBleOta").rawValue
            }
        #else
            return 0
        #endif
    }

    private static func endBackgroundTime(_ id: Int) {
        #if canImport(UIKit)
            let task = UIBackgroundTaskIdentifier(rawValue: id)
            if task != .invalid { DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(task) } }
        #endif
    }
}
