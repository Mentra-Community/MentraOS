import ExpoModulesCore
import Foundation

/// The glasses Wi-Fi link for JavaScript, the iOS side of Android's module of the same name: a
/// thin bridge to the SDK's `glassesWifi`, which owns the link (holds, the join, losses and
/// restores) and the traffic to the glasses over it.
public final class MentraLocalNetworkModule: Module {
    /// The holds JavaScript has, by its hold id: a hold still coming up has a task, a hold that is
    /// up has its hold.
    @MainActor private var holds: [String: GlassesWifiHold] = [:]
    @MainActor private var pending: [String: Task<Void, Never>] = [:]
    @MainActor private var beforeJoins: [String: CheckedContinuation<Void, Error>] = [:]
    @MainActor private var listening = false
    @MainActor private var removers: [() -> Void] = []
    /// The link as the SDK last reported it, for the synchronous `glassesWifiLink`, which runs on
    /// the JavaScript thread.
    private let linkLock = NSLock()
    private var currentLink: [String: Any]?

    public func definition() -> ModuleDefinition {
        Name("MentraLocalNetwork")
        Events(
            "glassesWifiLinkChanged", "glassesWifiHoldEvent", "glassesWifiBeforeJoin", "glassesWifiPermissionRequired",
            "glassesWifiReport", "glassesWifiJoinFailure", "downloadProgress", "uploadProgress", "socketMessage", "socketClosed"
        )

        // Where the glasses Wi-Fi service saves files it fetches, such as deferred photos.
        Function("cacheDirectory") { () -> String in
            FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.path ?? NSTemporaryDirectory()
        }

        // JS timers pause while the app is in the background.
        AsyncFunction("delay") { (ms: Int, promise: Promise) in
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(max(0, ms))) {
                promise.resolve(nil)
            }
        }

        Function("glassesWifiLink") { () -> [String: Any]? in
            self.linkLock.lock()
            defer { self.linkLock.unlock() }
            return self.currentLink
        }

        AsyncFunction("glassesWifiHold") { (holdId: String, consumer: String, purpose: String, beforeJoin: Bool, promise: Promise) in
            Task { @MainActor in self.hold(holdId, consumer, purpose, beforeJoin, promise) }
        }

        AsyncFunction("glassesWifiBeforeJoinDone") { (holdId: String, error: String?, promise: Promise) in
            Task { @MainActor in
                if let waiting = self.beforeJoins.removeValue(forKey: holdId) {
                    if let error { waiting.resume(throwing: GlassesWifiFailure(error)) } else { waiting.resume() }
                }
                promise.resolve(nil)
            }
        }

        AsyncFunction("glassesWifiHoldIfUp") { (holdId: String, consumer: String, promise: Promise) in
            Task { @MainActor in
                guard let wifi = self.glassesWifi(), let hold = try? await wifi.holdIfUp(consumer: consumer) else {
                    promise.resolve(nil); return
                }
                self.keep(holdId, hold)
                promise.resolve(["ok": true, "binding": hold.binding.toMap()])
            }
        }

        // Gives back a hold, up or still coming up: one coming up settles as cancelled.
        AsyncFunction("glassesWifiRelease") { (holdId: String, promise: Promise) in
            Task { @MainActor in
                self.pending.removeValue(forKey: holdId)?.cancel()
                self.beforeJoins.removeValue(forKey: holdId)?.resume(throwing: CancellationError())
                if let hold = self.holds.removeValue(forKey: holdId) { await hold.release() }
                promise.resolve(nil)
            }
        }

        // The phone's own internet, as the OS reports it: the wrapper waits for it to come back
        // after a join that took the phone's Wi-Fi.
        AsyncFunction("phoneHasInternet") { (promise: Promise) in
            Task { @MainActor in promise.resolve(await self.glassesWifi()?.phoneHasInternet() ?? false) }
        }

        AsyncFunction("awaitPhoneInternet") { (timeoutMs: Int, promise: Promise) in
            Task { @MainActor in promise.resolve(await self.glassesWifi()?.awaitPhoneInternet(timeoutMs: Int64(timeoutMs)) ?? false) }
        }

        AsyncFunction("download") { (requestId: String, url: String, destination: String, headers: [String: String],
                                     connectionTimeoutMs: Int, readTimeoutMs: Int, promise: Promise) in
            Task { @MainActor in
                guard let network = self.glassesWifi()?.network else { promise.reject("ERR_LOCAL_DOWNLOAD", "Bluetooth SDK is closed"); return }
                network.download(
                    requestId: requestId, url: url, destination: destination, headers: headers,
                    connectTimeoutMs: connectionTimeoutMs, readTimeoutMs: readTimeoutMs,
                    onBegin: { [weak self] start in
                        self?.sendEvent("downloadProgress", [
                            "requestId": start.requestId, "bytesWritten": 0, "contentLength": start.contentLength,
                            "statusCode": start.statusCode, "headers": start.headers,
                        ])
                    },
                    onProgress: { [weak self] written, length in
                        self?.sendEvent("downloadProgress", ["requestId": requestId, "bytesWritten": written, "contentLength": length])
                    }
                ) { result in
                    switch result {
                    case let .success(download):
                        promise.resolve(["statusCode": download.statusCode, "bytesWritten": download.bytesWritten, "headers": download.headers])
                    case let .failure(error): promise.reject(error.code, error.message)
                    }
                }
            }
        }

        AsyncFunction("upload") { (requestId: String, url: String, source: String, headers: [String: String],
                                   _: Int, readTimeoutMs: Int, promise: Promise) in
            Task { @MainActor in
                guard let network = self.glassesWifi()?.network else { promise.reject("ERR_LOCAL_UPLOAD", "Bluetooth SDK is closed"); return }
                network.upload(
                    requestId: requestId, url: url, source: source, headers: headers, readTimeoutMs: readTimeoutMs,
                    onProgress: { [weak self] sent, length in
                        self?.sendEvent("uploadProgress", ["requestId": requestId, "bytesSent": sent, "contentLength": length])
                    }
                ) { result in
                    switch result {
                    case let .success(upload): promise.resolve(["statusCode": upload.statusCode, "body": upload.body])
                    case let .failure(error): promise.reject(error.code, error.message)
                    }
                }
            }
        }

        AsyncFunction("openSocket") { (socketId: String, url: String, timeoutMs: Int, promise: Promise) in
            Task { @MainActor in
                guard let network = self.glassesWifi()?.network else { promise.reject("ERR_LOCAL_SOCKET", "Bluetooth SDK is closed"); return }
                network.openSocket(
                    socketId: socketId, url: url, timeoutMs: timeoutMs,
                    onMessage: { [weak self] text in self?.sendEvent("socketMessage", ["socketId": socketId, "text": text]) },
                    onClosed: { [weak self] reason in self?.sendEvent("socketClosed", ["socketId": socketId, "reason": reason]) }
                ) { result in
                    switch result {
                    case .success: promise.resolve(nil)
                    case let .failure(error): promise.reject(error.code, error.message)
                    }
                }
            }
        }

        AsyncFunction("socketSend") { (socketId: String, text: String, promise: Promise) in
            Task { @MainActor in promise.resolve(self.glassesWifi()?.network.socketSend(socketId, text) ?? false) }
        }

        AsyncFunction("closeSocket") { (socketId: String, promise: Promise) in
            Task { @MainActor in
                self.glassesWifi()?.network.closeSocket(socketId)
                promise.resolve(nil)
            }
        }

        AsyncFunction("cancel") { (requestId: String, promise: Promise) in
            Task { @MainActor in
                self.glassesWifi()?.network.cancel(requestId)
                promise.resolve(nil)
            }
        }

        // JavaScript's holds end with it; the SDK module ends the link itself when it closes.
        // A JavaScript reload makes a new module while the SDK's link may be up: copy it now.
        OnCreate {
            Task { @MainActor in _ = self.glassesWifi() }
        }

        OnDestroy {
            Task { @MainActor in
                self.pending.values.forEach { $0.cancel() }
                self.pending = [:]
                let held = Array(self.holds.values)
                self.holds = [:]
                self.removers.forEach { $0() }
                self.removers = []
                for hold in held { await hold.release() }
            }
        }
    }

    /// The SDK's glasses Wi-Fi link, through the BluetoothSdk module that owns the SDK; its link
    /// and join-failure listeners are wired on first use.
    @MainActor
    private func glassesWifi() -> GlassesWifi? {
        guard let module = appContext?.moduleRegistry.get(moduleWithName: "BluetoothSdk") as? BluetoothSdkModule else { return nil }
        let wifi = module.sharedSdk().glassesWifi
        if !listening {
            listening = true
            setLink(wifi.link)
            removers.append(wifi.addLinkListener { [weak self] binding in
                self?.setLink(binding)
                self?.sendEvent("glassesWifiLinkChanged", ["binding": binding?.toMap() as Any? ?? NSNull()])
            })
            removers.append(wifi.addWifiDirectJoinFailureListener { [weak self] failure in
                self?.sendEvent("glassesWifiJoinFailure", [
                    "stage": failure.error.stage.rawValue,
                    "code": failure.error.code as Any? ?? NSNull(),
                    "message": failure.error.message,
                    "consumers": failure.consumers,
                ])
            })
        }
        return wifi
    }

    private func setLink(_ binding: GlassesWifiBinding?) {
        linkLock.lock()
        currentLink = binding?.toMap()
        linkLock.unlock()
    }

    /// Asks JavaScript to run the hold's step before the join, and waits for its answer.
    @MainActor
    private func waitBeforeJoin(_ holdId: String, _ ssid: String) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            beforeJoins[holdId] = continuation
            sendEvent("glassesWifiBeforeJoin", ["holdId": holdId, "ssid": ssid])
        }
    }

    @MainActor
    private func hold(_ holdId: String, _ consumer: String, _ purpose: String, _ beforeJoin: Bool, _ promise: Promise) {
        guard let wifi = glassesWifi() else {
            promise.resolve(["ok": false, "stage": NSNull(), "code": "sdk_closed", "message": "Bluetooth SDK is closed", "cancelled": false])
            return
        }
        var step: (@MainActor (String) async throws -> Void)?
        if beforeJoin {
            step = { [weak self] ssid in
                try await self?.waitBeforeJoin(holdId, ssid)
            }
        }
        let options = GlassesWifiHoldOptions(
            consumer: consumer,
            purpose: .fromWire(purpose),
            beforeJoin: step,
            onPermissionRequired: { [weak self] answer in
                self?.sendEvent("glassesWifiPermissionRequired", ["holdId": holdId, "systemAnswer": answer])
            },
            report: { [weak self] line in self?.sendEvent("glassesWifiReport", ["holdId": holdId, "line": line]) }
        )
        pending[holdId] = Task { @MainActor in
            do {
                let hold = try await wifi.hold(options)
                guard self.pending.removeValue(forKey: holdId) != nil else {
                    // Released while the last step finished: give it back.
                    await hold.release()
                    promise.resolve(Self.cancelled())
                    return
                }
                self.keep(holdId, hold)
                promise.resolve(["ok": true, "binding": hold.binding.toMap()])
            } catch {
                self.pending.removeValue(forKey: holdId)
                self.beforeJoins.removeValue(forKey: holdId)?.resume(throwing: CancellationError())
                if error is CancellationError {
                    promise.resolve(Self.cancelled())
                } else if let failure = error as? GlassesWifiError {
                    promise.resolve([
                        "ok": false, "stage": failure.stage.rawValue, "code": failure.code as Any? ?? NSNull(),
                        "message": failure.message, "cancelled": false,
                    ])
                } else {
                    promise.resolve(["ok": false, "stage": NSNull(), "code": NSNull(), "message": glassesWifiMessage(error), "cancelled": false])
                }
            }
        }
    }

    private static func cancelled() -> [String: Any] {
        ["ok": false, "stage": NSNull(), "code": NSNull(), "message": GlassesWifiCancelled().message, "cancelled": true]
    }

    /// Keeps a hold that is up, and forwards what it hears.
    @MainActor
    private func keep(_ holdId: String, _ hold: GlassesWifiHold) {
        holds[holdId] = hold
        hold.addListener { [weak self] event in
            var body: [String: Any] = ["holdId": holdId]
            switch event {
            case let .lost(reason, deadlineAt):
                body["type"] = "lost"
                body["reason"] = reason
                body["deadlineAt"] = Double(deadlineAt)
            case let .restored(binding):
                body["type"] = "restored"
                body["binding"] = binding.toMap()
            case let .ended(reason):
                body["type"] = "ended"
                body["reason"] = reason
            }
            self?.sendEvent("glassesWifiHoldEvent", body)
        }
    }
}

