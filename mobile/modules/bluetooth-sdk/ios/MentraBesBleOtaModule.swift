import ExpoModulesCore
import Foundation
#if canImport(UIKit)
    import UIKit
#endif

/// Expo surface for the Mentra Live 2 BES firmware update over BLE on iOS: the phone sends
/// `update_ota.bin` to the BES2700 over the connected glasses' BES update channel, without the
/// glasses' Android side. The iOS twin of MentraBesBleOtaModule.kt, with the same JS API
/// (src/bes-ble-ota). The app must stay in the foreground: iOS gives a backgrounded app only a
/// short grace period.
public class MentraBesBleOtaModule: Module {
    private let worker = DispatchQueue(label: "com.mentra.besbleota.worker")
    private let lock = NSLock()
    private var running = false

    public func definition() -> ModuleDefinition {
        Name("MentraBesBleOta")

        Events("besBleOtaProgress")

        AsyncFunction("validateImage") { (filePath: String) -> [String: Any] in
            let image = try BesBleOtaImage.read(filePath)
            return ["size": image.count, "crc32": String(format: "%08x", BesBleOtaProtocol.crc(image))]
        }

        Function("isInstalling") { () -> Bool in
            self.lock.lock(); defer { self.lock.unlock() }
            return self.running
        }

        AsyncFunction("install") { (filePath: String, promise: Promise) in
            self.lock.lock()
            if self.running {
                self.lock.unlock()
                promise.reject("bes_ble_ota_busy", "A BES BLE OTA is already running")
                return
            }
            self.running = true
            self.lock.unlock()
            Task { @MainActor in
                let channel = Self.attachChannel()
                self.worker.async {
                    defer {
                        self.lock.lock(); self.running = false; self.lock.unlock()
                    }
                    do {
                        promise.resolve(try self.install(channel, filePath))
                    } catch {
                        let message = error.localizedDescription
                        Bridge.log("BesBleOta: BES BLE OTA failed: \(message)")
                        self.emit("failed", 0, 0, message)
                        promise.reject("bes_ble_ota_failed", message)
                    }
                }
            }
        }
    }

    /// The connected glasses' BES update channel, on their one Bluetooth link.
    @MainActor
    private static func attachChannel() -> Result<MentraLiveBesUpdateChannel, Error> {
        guard let live = DeviceManager.shared.sgc as? MentraLive else {
            return .failure(BesBleOtaError(message: "No Mentra Live glasses are connected"))
        }
        return Result { try live.attachBesUpdateChannel() }
    }

    private func install(_ attached: Result<MentraLiveBesUpdateChannel, Error>, _ filePath: String) throws -> [String: Any] {
        // An attached channel is closed whatever happens next, so the link stops routing to it.
        let channel = try attached.get()
        defer { channel.close() }
        emit("validating", 0, 0, "Checking \(filePath)")
        let image = try BesBleOtaImage.read(filePath)
        let background = beginBackgroundTime()
        defer { endBackgroundTime(background) }

        emit("connecting", 0, image.count, "Opening the BES update channel")
        try channel.open()
        let session = BesBleOtaSession(link: try BesBleOtaChannelLink(channel))
        try session.transfer(image) { sent, total in
            self.emit("transferring", sent, total, "Segment verified at \(sent) of \(total) bytes")
        }
        emit("applying", image.count, image.count, "Whole image verified, applying")
        do {
            try session.apply()
        } catch {
            if channel.isConnected { throw error }
            Bridge.log("BesBleOta: BLE dropped before the Apply reply arrived: \(error.localizedDescription)")
            emit("rebooting", image.count, image.count, "Apply reply not seen; check the version after the reboot")
            return result(image, applyConfirmed: false, disconnected: true)
        }
        emit("rebooting", image.count, image.count, "BES confirmed Apply, waiting for it to reboot")
        let disconnected = channel.awaitLinkLost(timeout: 40)
        emit("done", image.count, image.count, disconnected ? "BES rebooted" : "BES confirmed Apply but kept the link")
        return result(image, applyConfirmed: true, disconnected: disconnected)
    }

    private func result(_ image: Data, applyConfirmed: Bool, disconnected: Bool) -> [String: Any] {
        [
            "size": image.count,
            "crc32": String(format: "%08x", BesBleOtaProtocol.crc(image)),
            "applyConfirmed": applyConfirmed,
            "disconnected": disconnected,
        ]
    }

    private func emit(_ phase: String, _ sent: Int, _ total: Int, _ message: String) {
        Bridge.log("BesBleOta: \(phase) \(sent)/\(total) \(message)")
        sendEvent("besBleOtaProgress", ["phase": phase, "sent": sent, "total": total, "message": message])
    }

    // A transfer takes minutes: ask iOS to keep running if the user leaves the app meanwhile.
    private func beginBackgroundTime() -> Int {
        #if canImport(UIKit)
            return DispatchQueue.main.sync {
                UIApplication.shared.beginBackgroundTask(withName: "MentraBesBleOta").rawValue
            }
        #else
            return 0
        #endif
    }

    private func endBackgroundTime(_ id: Int) {
        #if canImport(UIKit)
            let task = UIBackgroundTaskIdentifier(rawValue: id)
            if task != .invalid { DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(task) } }
        #endif
    }
}
