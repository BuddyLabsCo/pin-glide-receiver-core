import Foundation
import os
import ReceiverCoreFFI

private struct SmokeFailure: Error, CustomStringConvertible {
    let description: String
}

private func expect(_ condition: Bool, _ message: String) throws {
    if !condition {
        throw SmokeFailure(description: message)
    }
}

private final class SmokeSecretProtector: SecretProtector, Sendable {
    private let protectCount = OSAllocatedUnfairLock<Int>(initialState: 0)
    private let unprotectCount = OSAllocatedUnfairLock<Int>(initialState: 0)

    var protectCalls: Int {
        protectCount.withLock { $0 }
    }

    var unprotectCalls: Int {
        unprotectCount.withLock { $0 }
    }

    func protect(plaintext: Data) throws -> Data {
        protectCount.withLock { $0 += 1 }
        return Data(plaintext.map { $0 ^ 0xA5 })
    }

    func unprotect(ciphertext: Data) throws -> Data {
        unprotectCount.withLock { $0 += 1 }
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
    private let epochState = OSAllocatedUnfairLock<UInt64>(initialState: 1)

    func setLocked() {
        epochState.withLock { $0 = 0 }
    }

    func setUnlocked(epoch: UInt64) {
        precondition(epoch > 0, "unlocked epoch must be non-zero")
        epochState.withLock { $0 = epoch }
    }

    func unlockedEpoch() -> UInt64? {
        let current = epochState.withLock { $0 }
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
    try expect(sessionState.unlockedEpoch() == nil, "expected locked session epoch to be nil")
    try core.submit(command: .sessionLocked)
    sessionState.setUnlocked(epoch: 2)
    try expect(sessionState.unlockedEpoch() == 2, "expected unlocked session epoch 2")
    try core.submit(command: .sessionUnlocked(epoch: 2))

    try expect(
        core.settings() == SettingsSnapshot(enabled: false, source: .builtIn, custom: nil),
        "expected default SettingsSnapshot, got \(core.settings())"
    )

    try core.setModelSource(source: .custom)
    try core.setExtractionEnabled(enabled: true)
    try core.saveCustomModel(
        baseUrl: "https://models.example.com/v1",
        modelName: "smoke-model",
        effort: "medium",
        newKey: "sk-smoke-secret"
    )
    try expect(protector.protectCalls >= 1, "expected SecretProtector.protect to be invoked")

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

    let revealed = try core.revealCustomKey(baseUrl: "https://models.example.com/v2")
    try expect(revealed == "sk-smoke-secret", "unexpected revealed custom key")
    try expect(protector.unprotectCalls >= 1, "expected SecretProtector.unprotect to be invoked")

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
    fputs("ReceiverCoreFFI Swift 6 smoke test failed: \(error)\n", stderr)
    exit(1)
}
