import Foundation

/// A value that arrives once, awaited by any number of tasks: the Swift side of Kotlin's
/// `CompletableDeferred`. Waiters resume in the order they started waiting, and a waiter whose
/// task is cancelled stops waiting with `CancellationError`.
@MainActor
final class GlassesWifiDeferred<T> {
    private(set) var result: Result<T, Error>?
    private var waiters: [(id: Int, continuation: CheckedContinuation<T, Error>)] = []
    private var callbacks: [(Result<T, Error>) -> Void] = []
    private var nextId = 0

    var isCompleted: Bool { result != nil }

    @discardableResult
    func complete(_ value: Result<T, Error>) -> Bool {
        guard result == nil else { return false }
        result = value
        let waiting = waiters
        waiters = []
        let calls = callbacks
        callbacks = []
        for waiter in waiting { waiter.continuation.resume(with: value) }
        for call in calls { call(value) }
        return true
    }

    /// Calls `callback` once the value is there: now, if it already is.
    func onComplete(_ callback: @escaping (Result<T, Error>) -> Void) {
        if let result { callback(result) } else { callbacks.append(callback) }
    }

    func value() async throws -> T {
        if let result { return try result.get() }
        nextId += 1
        let id = nextId
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                if let result {
                    continuation.resume(with: result)
                } else if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                } else {
                    waiters.append((id, continuation))
                }
            }
        } onCancel: {
            Task { @MainActor in self.drop(id) }
        }
    }

    private func drop(_ id: Int) {
        guard let index = waiters.firstIndex(where: { $0.id == id }) else { return }
        waiters.remove(at: index).continuation.resume(throwing: CancellationError())
    }
}

extension GlassesWifiDeferred where T == Void {
    @discardableResult
    func complete() -> Bool { complete(.success(())) }
}

/// Work started on the main actor that others can cancel and wait for: Kotlin's `Job`.
@MainActor
final class GlassesWifiJob {
    fileprivate var task: Task<Void, Never>?
    let done = GlassesWifiDeferred<Void>()

    var isCompleted: Bool { done.isCompleted }

    func cancel() { task?.cancel() }

    /// Waits for the work to finish, however it finishes; throws only if the waiting task is cancelled.
    func join() async throws { try await done.value() }

    /// A job that is already over.
    static func finished() -> GlassesWifiJob {
        let job = GlassesWifiJob()
        job.done.complete()
        return job
    }
}

/// The tasks one owner started, so it can cancel them all: Kotlin's `CoroutineScope`.
@MainActor
final class GlassesWifiScope {
    private var jobs: [ObjectIdentifier: GlassesWifiJob] = [:]
    private(set) var closed = false

    @discardableResult
    func launch(_ body: @escaping @MainActor () async throws -> Void) -> GlassesWifiJob {
        let job = GlassesWifiJob()
        guard !closed else {
            job.done.complete()
            return job
        }
        let key = ObjectIdentifier(job)
        jobs[key] = job
        job.task = Task { @MainActor [weak self] in
            do { try await body() } catch {}
            self?.jobs.removeValue(forKey: key)
            job.done.complete()
        }
        return job
    }

    /// Runs `body` in its own task; its result arrives in the deferred.
    func async<T>(_ body: @escaping @MainActor () async throws -> T) -> GlassesWifiDeferred<T> {
        let deferred = GlassesWifiDeferred<T>()
        launch {
            do { deferred.complete(.success(try await body())) } catch { deferred.complete(.failure(error)) }
        }
        if closed { deferred.complete(.failure(CancellationError())) }
        return deferred
    }

    func cancel() {
        closed = true
        for job in jobs.values { job.cancel() }
    }
}

/// One holder at a time, first come first served: Kotlin's `Mutex`.
@MainActor
final class GlassesWifiLock {
    private var locked = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    func withLock<T>(_ body: @MainActor () async throws -> T) async rethrows -> T {
        if locked {
            await withCheckedContinuation { waiting.append($0) }
        } else {
            locked = true
        }
        defer {
            if waiting.isEmpty { locked = false } else { waiting.removeFirst().resume() }
        }
        return try await body()
    }
}
