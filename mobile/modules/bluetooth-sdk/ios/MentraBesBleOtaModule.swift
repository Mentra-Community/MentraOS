import ExpoModulesCore
import Foundation
#if canImport(UIKit)
    import UIKit
#endif

/// Expo surface for the Mentra Live 2 BES firmware update over BLE on iOS: the phone sends
/// `update_ota.bin` straight to the BES2700's OTA GATT service, without the glasses' Android side.
/// The iOS twin of MentraBesBleOtaModule.kt, with the same JS API (src/bes-ble-ota).
///
/// iOS has no Bluetooth addresses: `install` takes the iOS identifier (a UUID) of the glasses, or
/// a blank address for the Mentra Live glasses the SDK is connected to right now. The app must
/// stay in the foreground: iOS gives a backgrounded app only a short grace period.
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

        AsyncFunction("install") { (address: String, filePath: String, promise: Promise) in
            self.lock.lock()
            if self.running {
                self.lock.unlock()
                promise.reject("bes_ble_ota_busy", "A BES BLE OTA is already running")
                return
            }
            self.running = true
            self.lock.unlock()
            Task { @MainActor in
                let target = Self.peripheralId(address)
                self.worker.async {
                    defer {
                        self.lock.lock(); self.running = false; self.lock.unlock()
                    }
                    do {
                        promise.resolve(try self.install(target, filePath))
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

    /// The glasses to update: a UUID as given, or the Mentra Live glasses connected now.
    @MainActor
    private static func peripheralId(_ address: String) -> Result<UUID, BesBleOtaError> {
        let trimmed = address.trimmingCharacters(in: .whitespaces)
        if !trimmed.isEmpty {
            guard let id = UUID(uuidString: trimmed) else {
                return .failure(BesBleOtaError(
                    message: "iOS identifies glasses by UUID, not \(trimmed): pass a blank address for the connected glasses"
                ))
            }
            return .success(id)
        }
        guard let live = DeviceManager.shared.sgc as? MentraLive else {
            return .failure(BesBleOtaError(message: "No Mentra Live glasses are connected"))
        }
        guard let id = live.connectedPeripheralIdentifier else {
            return .failure(BesBleOtaError(message: "The connected glasses have no Bluetooth identifier yet"))
        }
        return .success(id)
    }

    private func install(_ target: Result<UUID, BesBleOtaError>, _ filePath: String) throws -> [String: Any] {
        emit("validating", 0, 0, "Checking \(filePath)")
        let image = try BesBleOtaImage.read(filePath)
        let peripheralId = try target.get()
        let background = beginBackgroundTime()
        defer { endBackgroundTime(background) }

        let gatt = BesBleOtaGatt(peripheralId: peripheralId)
        defer { gatt.close() }
        emit("connecting", 0, image.count, "Connecting to the BES OTA service")
        try gatt.open()
        let session = BesBleOtaSession(link: gatt)
        try session.transfer(image) { sent, total in
            self.emit("transferring", sent, total, "Segment verified at \(sent) of \(total) bytes")
        }
        emit("applying", image.count, image.count, "Whole image verified, applying")
        do {
            try session.apply()
        } catch {
            if gatt.isConnected { throw error }
            // The BES can reboot before its Apply reply reaches us.
            Bridge.log("BesBleOta: BLE dropped before the Apply reply arrived: \(error.localizedDescription)")
            emit("rebooting", image.count, image.count, "Apply reply not seen; check the version after the reboot")
            return result(image, applyConfirmed: false, disconnected: true)
        }
        emit("rebooting", image.count, image.count, "BES confirmed Apply, waiting for it to reboot")
        let disconnected = gatt.awaitDisconnect(seconds: 40)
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
