import CoreBluetooth
import Foundation

/// One CoreBluetooth client on the BES OTA service: the iOS twin of BesBleOtaGatt.kt.
///
/// It has its own CBCentralManager, separate from the SDK's Mentra Live one. iOS shares the LE
/// link between the app's central managers, so connecting here attaches to the link the SDK
/// already holds, and cancelling here leaves the SDK's connection alone. The SDK never touches
/// the OTA characteristic. Every call blocks and must run off the main thread, on one queue;
/// CoreBluetooth calls back on a private queue.
final class BesBleOtaGatt: NSObject, BesBleOtaLink, @unchecked Sendable {
    static let service = CBUUID(string: "66666666-6666-6666-6666-666666666666")
    private static let characteristicId = CBUUID(string: "77777777-7777-7777-7777-777777777777")

    private enum Event: Equatable {
        case powered, connect, discoverServices, discoverCharacteristics, subscribe, write, disconnect
    }

    private struct Completion {
        let event: Event
        let error: Error?
    }

    private let peripheralId: UUID
    private let callbackQueue = DispatchQueue(label: "com.mentra.besbleota.gatt")
    private let condition = NSCondition()
    private var completions: [Completion] = []
    private var notifications: [Data] = []
    private var linkLost = false
    private var pending = Data()
    private var central: CBCentralManager?
    private var peripheral: CBPeripheral?
    private var characteristic: CBCharacteristic?
    private var subscribed = false
    private(set) var maxWriteSize = 20

    var isConnected: Bool {
        condition.lock(); defer { condition.unlock() }
        return !linkLost
    }

    init(peripheralId: UUID) {
        self.peripheralId = peripheralId
    }

    func open() throws {
        let manager = CBCentralManager(
            delegate: self, queue: callbackQueue, options: [CBCentralManagerOptionShowPowerAlertKey: false]
        )
        central = manager
        if callbackQueue.sync(execute: { manager.state }) != .poweredOn {
            _ = try waitFor(.powered, "Bluetooth to turn on", seconds: 5)
        }
        let target = callbackQueue.sync { manager.retrievePeripherals(withIdentifiers: [peripheralId]).first }
        guard let target else { throw BesBleOtaError(message: "iOS does not know the glasses \(peripheralId.uuidString)") }
        peripheral = target
        callbackQueue.sync {
            target.delegate = self
            manager.connect(target, options: nil)
        }
        _ = try waitFor(.connect, "connect", seconds: 10)
        callbackQueue.sync { target.discoverServices([Self.service]) }
        _ = try waitFor(.discoverServices, "service discovery")
        guard let service = callbackQueue.sync(execute: { target.services?.first { $0.uuid == Self.service } }) else {
            throw BesBleOtaError(message: "These glasses do not offer the BES OTA GATT service (6666/7777)")
        }
        callbackQueue.sync { target.discoverCharacteristics([Self.characteristicId], for: service) }
        _ = try waitFor(.discoverCharacteristics, "characteristic discovery")
        guard let found = callbackQueue.sync(execute: { service.characteristics?.first { $0.uuid == Self.characteristicId } })
        else {
            throw BesBleOtaError(message: "These glasses do not offer the BES OTA GATT service (6666/7777)")
        }
        try besCheck(
            found.properties.contains(.write) && found.properties.contains(.notify),
            "BES OTA characteristic cannot write and notify"
        )
        characteristic = found
        // iOS negotiates the MTU itself; one unacknowledged write is ATT MTU - 3, the size of
        // the acknowledged single writes sent here (larger ones would become long writes).
        let writeLimit = callbackQueue.sync { target.maximumWriteValueLength(for: .withoutResponse) }
        maxWriteSize = min(writeLimit, BesBleOtaProtocol.maxFrameSize)
        try besCheck(
            maxWriteSize >= BesBleOtaProtocol.headerSize + 92,
            "BLE MTU \(writeLimit + 3) is too small for the OTA configuration"
        )
        callbackQueue.sync { target.setNotifyValue(true, for: found) }
        let subscription = try waitFor(.subscribe, "enable notifications", requireSuccess: false)
        if let error = subscription.error as NSError? {
            try besCheck(
                !(error.domain == CBATTErrorDomain && error.code == 0x80),
                "The BES OTA channel is held by another connection (GATT 128). Close other glasses apps and retry."
            )
            throw BesBleOtaError(message: "Enabling OTA notifications failed: \(error.localizedDescription)")
        }
        subscribed = true
        Bridge.log("BesBleOta: BES OTA GATT ready, max_write=\(maxWriteSize)")
    }

    private func push(_ completion: Completion) {
        condition.lock()
        completions.append(completion)
        condition.broadcast()
        condition.unlock()
    }

    private func waitFor(
        _ event: Event, _ step: String, seconds: TimeInterval = 8, requireSuccess: Bool = true
    ) throws -> Completion {
        let deadline = Date().addingTimeInterval(seconds)
        condition.lock()
        defer { condition.unlock() }
        while true {
            while completions.isEmpty {
                if !condition.wait(until: deadline) {
                    throw BesBleOtaError(message: "Timed out: \(step)")
                }
            }
            let result = completions.removeFirst()
            if result.event == .disconnect {
                throw BesBleOtaError(message: "BLE disconnected during \(step)")
            }
            if result.event == event {
                if requireSuccess, let error = result.error {
                    throw BesBleOtaError(message: "\(step) failed: \(error.localizedDescription)")
                }
                return result
            }
        }
    }

    private func write(_ command: UInt8, _ payload: Data, _ step: String) throws {
        let bytes = try BesBleOtaProtocol.frame(command, payload)
        try besCheck(bytes.count <= maxWriteSize, "\(step) is larger than one BLE write")
        guard let peripheral, let characteristic else { throw BesBleOtaError(message: "BES OTA GATT is not open") }
        callbackQueue.sync { peripheral.writeValue(bytes, for: characteristic, type: .withResponse) }
        _ = try waitFor(.write, "send \(step)")
    }

    func writeData(_ payload: Data) throws {
        try write(0x85, payload, "firmware data")
    }

    func exchange(_ command: UInt8, expecting expected: UInt8, _ payload: Data, step: String) throws -> Data {
        let pair = String(format: "0x%02x/0x%02x", command, expected)
        if command != 0x82 { Bridge.log("BesBleOta: TX \(step) \(pair)") }
        try write(command, payload, step)
        let header = BesBleOtaProtocol.headerSize
        let deadline = Date().addingTimeInterval(command == 0x88 ? 30 : 12)
        condition.lock()
        defer { condition.unlock() }
        while true {
            if pending.count >= header {
                let size = Int(BesBleOtaProtocol.leInt(pending, 1))
                try besCheck(size <= BesBleOtaProtocol.maxFrameSize - header, "\(step): invalid OTA frame length")
                if pending.count >= size + header {
                    let frame = Data(pending.prefix(size + header))
                    pending = Data(pending.dropFirst(size + header))
                    let kind = frame[0]
                    let data = frame.subdata(in: header ..< size + header)
                    if kind == 0x8B { continue }
                    if command != 0x82 || kind != expected {
                        let hex = data.map { String(format: "%02x", $0) }.joined(separator: " ")
                        Bridge.log("BesBleOta: RX \(step) \(String(format: "0x%02x", kind)) \(hex)")
                    }
                    try besCheck(
                        kind == expected,
                        "\(step): got \(String(format: "0x%02x", kind)) (status \(data.first.map { String($0) } ?? "none"))"
                    )
                    return data
                }
            }
            while notifications.isEmpty {
                if !condition.wait(until: deadline) {
                    throw BesBleOtaError(message: "\(step): timed out waiting for the BES (\(pair))")
                }
            }
            let next = notifications.removeFirst()
            try besCheck(!next.isEmpty, "\(step): BLE disconnected before the BES replied")
            pending.append(next)
        }
    }

    func awaitDisconnect(seconds: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        condition.lock()
        defer { condition.unlock() }
        while !linkLost {
            if !condition.wait(until: deadline) { return linkLost }
        }
        return true
    }

    func close() {
        guard let central, let peripheral else { return }
        if subscribed, isConnected, let characteristic {
            // The LE link outlives this client: release the BES OTA datapath first.
            callbackQueue.sync { peripheral.setNotifyValue(false, for: characteristic) }
            do {
                _ = try waitFor(.subscribe, "release notifications", seconds: 3, requireSuccess: false)
            } catch {
                Bridge.log("BesBleOta: could not release the OTA notifications before closing: \(error)")
            }
        }
        subscribed = false
        callbackQueue.sync {
            central.cancelPeripheralConnection(peripheral)
            peripheral.delegate = nil
            central.delegate = nil
        }
        self.peripheral = nil
        self.central = nil
    }
}

extension BesBleOtaGatt: CBCentralManagerDelegate, CBPeripheralDelegate {
    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        if central.state == .poweredOn { push(Completion(event: .powered, error: nil)) }
    }

    func centralManager(_: CBCentralManager, didConnect _: CBPeripheral) {
        push(Completion(event: .connect, error: nil))
    }

    func centralManager(_: CBCentralManager, didFailToConnect _: CBPeripheral, error: Error?) {
        push(Completion(event: .disconnect, error: error))
    }

    func centralManager(_: CBCentralManager, didDisconnectPeripheral _: CBPeripheral, error: Error?) {
        Bridge.log("BesBleOta: BLE disconnected \(error?.localizedDescription ?? "")")
        condition.lock()
        linkLost = true
        completions.append(Completion(event: .disconnect, error: error))
        notifications.append(Data())
        condition.broadcast()
        condition.unlock()
    }

    func peripheral(_: CBPeripheral, didDiscoverServices error: Error?) {
        push(Completion(event: .discoverServices, error: error))
    }

    func peripheral(_: CBPeripheral, didDiscoverCharacteristicsFor _: CBService, error: Error?) {
        push(Completion(event: .discoverCharacteristics, error: error))
    }

    func peripheral(_: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        if characteristic.uuid == Self.characteristicId { push(Completion(event: .subscribe, error: error)) }
    }

    func peripheral(_: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        if characteristic.uuid == Self.characteristicId { push(Completion(event: .write, error: error)) }
    }

    func peripheral(_: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error _: Error?) {
        guard characteristic.uuid == Self.characteristicId, let value = characteristic.value, !value.isEmpty else { return }
        condition.lock()
        notifications.append(Data(value))
        condition.broadcast()
        condition.unlock()
    }
}
