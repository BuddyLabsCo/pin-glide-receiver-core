import Foundation
import os
import ReceiverCoreFFI
#if canImport(Synchronization)
import Synchronization
#endif

private struct SmokeFailure: Error, CustomStringConvertible {
    let description: String
}

private func expect(_ condition: Bool, _ message: String) throws {
    if !condition {
        throw SmokeFailure(description: message)
    }
}

private protocol EpochStorage: Sendable {
    func load() -> UInt64
    func store(_ value: UInt64)
}

#if canImport(Synchronization)
@available(macOS 15.0, *)
private final class AtomicEpochStorage: EpochStorage, Sendable {
    private let value: Atomic<UInt64>

    init(initialValue: UInt64) {
        self.value = Atomic<UInt64>(initialValue)
    }

    func load() -> UInt64 {
        value.load(ordering: .acquiring)
    }

    func store(_ newValue: UInt64) {
        value.store(newValue, ordering: .releasing)
    }
}
#endif

private final class FallbackEpochStorage: EpochStorage, Sendable {
    private let state: OSAllocatedUnfairLock<UInt64>

    init(initialValue: UInt64) {
        self.state = OSAllocatedUnfairLock<UInt64>(initialState: initialValue)
    }

    func load() -> UInt64 {
        state.withLock { $0 }
    }

    func store(_ newValue: UInt64) {
        state.withLock { $0 = newValue }
    }
}

private final class SmokeSecretProtector: SecretProtector, Sendable {
    private struct State: Sendable {
        var protectCalls: Int = 0
        var unprotectCalls: Int = 0
        var failProtect: Bool = false
        var failUnprotect: Bool = false
    }

    private let state = OSAllocatedUnfairLock<State>(initialState: State())

    var protectCalls: Int {
        state.withLock { $0.protectCalls }
    }

    var unprotectCalls: Int {
        state.withLock { $0.unprotectCalls }
    }

    func setFailProtect(_ fail: Bool) {
        state.withLock { $0.failProtect = fail }
    }

    func setFailUnprotect(_ fail: Bool) {
        state.withLock { $0.failUnprotect = fail }
    }

    func protect(plaintext: Data) throws -> Data {
        let shouldFail = state.withLock { current -> Bool in
            current.protectCalls += 1
            return current.failProtect
        }
        if shouldFail {
            throw CoreError.Io(message: "simulated keychain protect failure")
        }
        return Data(plaintext.map { $0 ^ 0xA5 })
    }

    func unprotect(ciphertext: Data) throws -> Data {
        let shouldFail = state.withLock { current -> Bool in
            current.unprotectCalls += 1
            return current.failUnprotect
        }
        if shouldFail {
            throw CoreError.InvalidData(message: "simulated keychain unprotect failure")
        }
        return Data(ciphertext.map { $0 ^ 0xA5 })
    }
}

private final class SmokeEventWaker: EventWaker, Sendable {
    private let wakeCount = OSAllocatedUnfairLock<Int>(initialState: 0)

    var count: Int {
        wakeCount.withLock { $0 }
    }

    func wake() {
        wakeCount.withLock { $0 += 1 }
    }
}

private final class SmokeSessionStateProvider: SessionStateProvider, Sendable {
    private let storage: any EpochStorage

    init(initialEpoch: UInt64 = 1) {
        #if canImport(Synchronization)
        if #available(macOS 15.0, *) {
            self.storage = AtomicEpochStorage(initialValue: initialEpoch)
        } else {
            self.storage = FallbackEpochStorage(initialValue: initialEpoch)
        }
        #else
        self.storage = FallbackEpochStorage(initialValue: initialEpoch)
        #endif
    }

    func setLocked() {
        storage.store(0)
    }

    func setUnlocked(epoch: UInt64) {
        precondition(epoch > 0, "unlocked epoch must be non-zero")
        storage.store(epoch)
    }

    func unlockedEpoch() -> UInt64? {
        let current = storage.load()
        return current == 0 ? nil : current
    }
}

private func verifyServiceOriginValidation() throws -> Service {
    let valid = try Service(origin: "https://service.example.com/")
    try expect(
        valid.origin() == "https://service.example.com",
        "expected normalized HTTPS origin, got \(valid.origin())"
    )

    let withPort = try Service(origin: "https://service.example.com:8443")
    try expect(
        withPort.origin() == "https://service.example.com:8443",
        "expected HTTPS origin with port, got \(withPort.origin())"
    )

    let rejectedOrigins = [
        "http://service.example.com",
        "http://127.0.0.1:8080",
        "http://localhost:8080",
        "https://service.example.com/v2",
        "https://service.example.com/?x=1",
        "https://user:pass@service.example.com",
        "ftp://service.example.com",
        "",
        "not-a-url",
    ]
    for origin in rejectedOrigins {
        do {
            _ = try Service(origin: origin)
            throw SmokeFailure(description: "expected invalid origin rejection for \(origin)")
        } catch let error as CreateError {
            try expect(
                error == .InvalidOrigin,
                "expected CreateError.InvalidOrigin for \(origin), got \(error)"
            )
        }
    }

    return valid
}

private func runSmokeTest() throws {
    let service = try verifyServiceOriginValidation()

    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("receiver-core-ffi-smoke-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer {
        try? FileManager.default.removeItem(at: tempDir)
    }

    let protector = SmokeSecretProtector()
    let waker = SmokeEventWaker()
    let sessionState = SmokeSessionStateProvider()
    let connectivity = ConnectivitySource()
    let pairingSettings = PairingSettings(connectivity: connectivity, sessionState: sessionState)

    let core = try Core.start(
        storageDir: tempDir.path,
        protector: protector,
        configured: true,
        waker: waker
    )
    var coreStopped = false
    defer {
        if !coreStopped {
            core.stop()
        }
    }

    try expect(waker.count == 1, "expected initial EventWaker wake on Core.start, got \(waker.count)")
    try expect(
        core.snapshot() == Snapshot(delivery: .unregistered, pairing: nil),
        "expected initial unregistered snapshot, got \(core.snapshot())"
    )

    guard let initialEvent = core.nextEvent() else {
        throw SmokeFailure(description: "expected initial state event from Core.nextEvent()")
    }
    switch initialEvent {
    case .state(let snapshot):
        try expect(
            snapshot == Snapshot(delivery: .unregistered, pairing: nil),
            "expected unregistered initial event snapshot, got \(snapshot)"
        )
    default:
        throw SmokeFailure(description: "expected initial .state event")
    }
    try expect(core.nextEvent() == nil, "expected drained event queue after initial event")

    let started = try core.startReceiver(service: service, settings: pairingSettings)
    try expect(
        started.startup == .unregistered,
        "expected .unregistered ReceptionStartup, got \(started.startup)"
    )
    try expect(started.operation == nil, "expected no PairingOperation for unregistered startReceiver")

    let wakesBeforeRefresh = waker.count
    try core.submit(command: .refresh)
    try expect(
        waker.count == wakesBeforeRefresh + 1,
        "expected wake on empty-to-non-empty Refresh event"
    )
    guard let refreshEvent = core.nextEvent() else {
        throw SmokeFailure(description: "expected queued Refresh event")
    }
    switch refreshEvent {
    case .refresh:
        break
    default:
        throw SmokeFailure(description: "expected .refresh event")
    }
    try expect(core.nextEvent() == nil, "expected drained event queue after Refresh")

    sessionState.setLocked()
    try core.submit(command: .sessionLocked)
    sessionState.setUnlocked(epoch: 2)
    try core.submit(command: .sessionUnlocked(epoch: 2))

    try expect(
        core.settings() == SettingsSnapshot(enabled: false, source: .builtIn, custom: nil),
        "expected default SettingsSnapshot, got \(core.settings())"
    )

    try core.setModelSource(source: .custom)
    try core.setExtractionEnabled(enabled: true)

    protector.setFailProtect(true)
    do {
        try core.saveCustomModel(
            baseUrl: "https://models.example.com/v1",
            modelName: "smoke-model",
            effort: "medium",
            newKey: "sk-smoke-secret"
        )
        throw SmokeFailure(description: "expected SecretProtector.protect failure to propagate")
    } catch let error as CoreError {
        switch error {
        case .Io:
            break
        default:
            throw SmokeFailure(description: "expected CoreError.Io from protect failure, got \(error)")
        }
    }
    try expect(core.settings().custom == nil, "protect failure must not mutate saved custom model")
    protector.setFailProtect(false)

    try core.saveCustomModel(
        baseUrl: "https://models.example.com/v1",
        modelName: "smoke-model",
        effort: "medium",
        newKey: "sk-smoke-secret"
    )
    try expect(protector.protectCalls >= 2, "expected SecretProtector.protect to be invoked")

    let settingsFile = tempDir.appendingPathComponent("core-settings.json")
    try expect(
        FileManager.default.fileExists(atPath: settingsFile.path),
        "expected core-settings.json to be persisted in storageDir"
    )
    let persistedSettingsRaw = try String(contentsOf: settingsFile, encoding: .utf8)
    try expect(
        !persistedSettingsRaw.contains("sk-smoke-secret"),
        "core-settings.json must never store plaintext custom API keys"
    )

    let expectedSettings = SettingsSnapshot(
        enabled: true,
        source: .custom,
        custom: CustomModel(
            baseUrl: "https://models.example.com/v1",
            modelName: "smoke-model",
            reasoningEffort: "medium",
            hasSavedKey: true
        )
    )
    try expect(core.settings() == expectedSettings, "unexpected SettingsSnapshot after save")

    protector.setFailUnprotect(true)
    do {
        _ = try core.revealCustomKey(baseUrl: "https://models.example.com/v1")
        throw SmokeFailure(description: "expected SecretProtector.unprotect failure to propagate")
    } catch let error as CoreError {
        switch error {
        case .InvalidData:
            break
        default:
            throw SmokeFailure(description: "expected CoreError.InvalidData from unprotect failure, got \(error)")
        }
    }
    protector.setFailUnprotect(false)

    let revealed = try core.revealCustomKey(baseUrl: "https://models.example.com/v2")
    try expect(revealed == "sk-smoke-secret", "unexpected revealed custom key")
    try expect(protector.unprotectCalls >= 2, "expected SecretProtector.unprotect to be invoked")

    do {
        _ = try core.revealCustomKey(baseUrl: "https://other.example.com/v1")
        throw SmokeFailure(description: "expected cross-origin revealCustomKey to throw")
    } catch let error as CoreError {
        switch error {
        case .InvalidInput:
            break
        default:
            throw SmokeFailure(description: "expected CoreError.InvalidInput, got \(error)")
        }
    }

    core.stop()
    coreStopped = true
    core.stop()

    do {
        try core.submit(command: .refresh)
        throw SmokeFailure(description: "expected submit after Core.stop() to throw CoreError.Stopped")
    } catch let error as CoreError {
        switch error {
        case .Stopped:
            break
        default:
            throw SmokeFailure(description: "expected CoreError.Stopped after stop, got \(error)")
        }
    }

    let reopenedWaker = SmokeEventWaker()
    let reopened = try Core.start(
        storageDir: tempDir.path,
        protector: protector,
        configured: true,
        waker: reopenedWaker
    )
    defer {
        reopened.stop()
    }
    try expect(
        reopened.settings() == expectedSettings,
        "expected core-settings.json settings to persist across Core restart"
    )
    let reloadedKey = try reopened.revealCustomKey(baseUrl: "https://models.example.com/v1")
    try expect(
        reloadedKey == "sk-smoke-secret",
        "expected protected custom key to persist across Core restart"
    )
}

do {
    try runSmokeTest()
    print("ReceiverCoreFFI Swift 6 behavioral smoke test passed.")
} catch {
    try? FileHandle.standardError.write(
        contentsOf: Data("ReceiverCoreFFI Swift 6 smoke test failed: \(error)\n".utf8)
    )
    exit(1)
}
