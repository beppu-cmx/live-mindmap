import Foundation

public final class LiveSession {
    private let devices: LiveDevices
    private let settings: LiveSettings
    private let server: WebSocketServer
    private let capture: LiveCapture
    private let eventContinuation: AsyncStream<HelperEvent>.Continuation
    private let eventTask: Task<Void, Never>
    private let makeRecording: RunAudio.Recording?
    private var prepared: (audio: RunAudio, origin: UInt64)?

    public convenience init(devices: LiveDevices, settings: LiveSettings) {
        self.init(devices: devices, settings: settings, recording: settings.recording.map { recordingSettings in
            { track, stream, origin in
                let recorder = try TrackRecorder(
                    url: recordingSettings.directory.appendingPathComponent(recordingFileName(track: track, attempt: recordingSettings.attempt)),
                    origin: origin
                )
                return recording(stream, to: recorder)
            }
        })
    }

    init(
        devices: LiveDevices, settings: LiveSettings, recording: RunAudio.Recording?,
        sendEvent: @escaping @Sendable (HelperEvent, WebSocketServer) async -> Void = { event, server in await server.send(event) }
    ) {
        self.devices = devices
        self.settings = settings
        makeRecording = recording
        let server = WebSocketServer(port: settings.port, token: settings.controlToken ?? "", closeDeadline: settings.closeDeadline)
        self.server = server
        let (events, continuation) = AsyncStream.makeStream(of: HelperEvent.self)
        capture = LiveCapture(devices: devices, settings: settings, emitEvent: { continuation.yield($0) })
        eventContinuation = continuation
        eventTask = Task {
            for await event in events { await sendEvent(event, server) }
        }
    }

    public func start() async throws -> UInt16 {
        precondition(prepared == nil, "start must be called once")
        let devices = devices
        let settings = settings
        let capture = capture
        let eventContinuation = eventContinuation
        let audio = RunAudio(
            requestMicrophonePermission: { try await devices.microphone.requestPermission() },
            makeTranscriber: devices.makeTranscriber,
            startMicrophone: { _ in try capture.startMicrophone() },
            stopMicrophone: { capture.stopMicrophone() },
            partner: capture.partner(),
            recording: makeRecording,
            splitAudio: split,
            echoCancelled: { microphone, reference in
                let stream = try echoCancelled(microphone: microphone, reference: reference)
                settings.log(.echoCancellationEnabled)
                return stream
            },
            selfPause: SelfPause(paused: SelfPauseRule(target: devices.source.selfPauseTarget, ownPID: settings.ownPID, restoring: settings.selfPauseCarryOver).paused),
            emitSpeaker: { eventContinuation.yield($0) },
            now: { devices.clock.now() }
        )
        do {
            try await audio.prepare()
            let origin = settings.origin ?? devices.clock.now()
            await server.send(.origin(hostTime: origin))
            if audio.isDiarizerAbsent {
                await server.send(.speakerOff(start: offsetSeconds(from: origin, to: devices.clock.now()), reason: .モデルなし))
            }
            if case .meeting(let meeting) = devices.source, case .denied = meeting.screen {
                settings.log(.screenDenied)
                await server.send(.screenOff(start: offsetSeconds(from: origin, to: devices.clock.now()), reason: .許可なし))
            }
            let port = try await server.start()
            prepared = (audio, origin)
            return port
        } catch {
            capture.stop()
            eventContinuation.finish()
            await eventTask.value
            await server.stop()
            throw error
        }
    }

    public func run() async throws {
        guard let (audio, origin) = prepared else { preconditionFailure("start must complete before run") }
        var monitor: SelfPauseMonitor?
        var monitorTask: Task<Void, Never>?
        var stopObserving: (() -> Void)?
        var controlTask: Task<Void, Never>?
        var screenTasks: [Task<Void, Never>] = []
        var failure: Error?
        var recordingFailure: Error?
        do {
            if !capture.isStopped {
                if audio.hasMyTrack {
                    let rule = SelfPauseRule(target: devices.source.selfPauseTarget, ownPID: settings.ownPID, restoring: settings.selfPauseCarryOver)
                    let server = server
                    let emit: @Sendable (HelperEvent) async -> Void = { await server.send($0) }
                    await announceSelfPause(rule, at: devices.clock.now(), origin: origin, emit: emit)
                    let devices = devices
                    let observer = SelfPauseMonitor(
                        rule: rule, origin: origin,
                        readProcesses: { devices.inputUsage.readProcesses() },
                        sleep: { try await devices.clock.sleep(for: $0) },
                        now: { devices.clock.now() },
                        requestGate: { paused, time in _ = audio.requestSelfPause(paused, at: time) },
                        emit: emit
                    )
                    monitor = observer
                    stopObserving = devices.inputUsage.observe { observer.requestRead() }
                    monitorTask = observer.start()
                    if let token = settings.controlToken, !token.isEmpty {
                        controlTask = Task {
                            await serveSelfPauseRequests(server.messages, token: token) { observer.press($0) }
                        }
                    } else {
                        settings.log(.controlDisabled)
                    }
                }
                if let screen = capture.makeScreen(origin: origin) {
                    let server = server
                    screenTasks = [
                        Task { await screen.run() },
                        Task { await relayScreenEvents(screen.events, to: server) },
                    ]
                }
                try await audio.run(origin: origin, marksDuplicates: settings.marksDuplicates) { tracks, marksDuplicates in
                    try await relay(tracks: tracks, to: server, duplicates: marksDuplicates ? DuplicateMarker() : nil)
                }
            }
        } catch {
            failure = error
        }

        capture.stop()
        stopObserving?()
        monitor?.stop()

        eventContinuation.finish()
        await eventTask.value
        for task in screenTasks { await task.value }
        await monitorTask?.value
        do { try await audio.finish() } catch { recordingFailure = error }

        await server.stop()

        await controlTask?.value

        if let failure { throw failure }
        if let recordingFailure { throw recordingFailure }
    }

    public func stop() { capture.stop() }
}

private extension LiveSource {
    var selfPauseTarget: SelfPauseTarget {
        switch self {
        case .meeting(let meeting): return .app(meeting.app)
        case .solo: return .solo
        }
    }
}

private final class LiveCapture {
    private let lock = NSRecursiveLock()
    private let devices: LiveDevices
    private let settings: LiveSettings
    private let emitEvent: @Sendable (HelperEvent) -> Void
    private var stopped = false
    private var microphoneStarted = false
    private var stopTap: (() -> Void)?
    private var screen: (any LiveScreenSource)?

    init(devices: LiveDevices, settings: LiveSettings, emitEvent: @escaping @Sendable (HelperEvent) -> Void) {
        self.devices = devices
        self.settings = settings
        self.emitEvent = emitEvent
    }

    var isStopped: Bool { lock.withLock { stopped } }

    func partner() -> RunAudio.Partner {
        guard case .meeting(let meeting) = devices.source else { return .solo }
        let devices = devices
        let settings = settings
        let tap = meeting.tap
        let silentJudgement = TapSilentJudgement(
            sleep: { try await devices.clock.sleep(for: $0) },
            hasReceivedFrames: { tap.hasReceivedFrames },
            currentLine: { tap.currentLine() },
            emit: { settings.log(.tapDevices($0)) },
            now: { devices.clock.now() },
            emitEvent: emitEvent
        )
        return .meeting(RunAudio.Meeting(
            start: { try self.startTap(tap, silentJudgement: silentJudgement, origin: $0) },
            stop: { self.stopTapIfStarted() },
            makeDiarizer: meeting.makeDiarizer
        ))
    }

    func startMicrophone() throws -> AsyncThrowingStream<CapturedAudio, Error> {
        try lock.withLock {
            guard !stopped else { return AsyncThrowingStream { $0.finish() } }
            microphoneStarted = true
            return try devices.microphone.start()
        }
    }

    func stopMicrophone() {
        lock.withLock {
            guard microphoneStarted else { return }
            microphoneStarted = false
            devices.microphone.stop()
        }
    }

    private func startTap(_ tap: any LiveTap, silentJudgement: TapSilentJudgement, origin: UInt64) throws -> AsyncThrowingStream<CapturedAudio, Error> {
        try lock.withLock {
            guard !stopped else { return AsyncThrowingStream { $0.finish() } }
            stopTap = {
                silentJudgement.stop()
                tap.stop()
            }
            let stream = try tap.start()
            settings.log(.tapDevices(tap.currentLine()))
            silentJudgement.start(origin: origin)
            return stream
        }
    }

    private func stopTapIfStarted() {
        lock.withLock {
            let stop = stopTap
            stopTap = nil
            stop?()
        }
    }

    func makeScreen(origin: UInt64) -> (any LiveScreenSource)? {
        lock.withLock {
            guard !stopped, case .meeting(let meeting) = devices.source, case let .capture(make) = meeting.screen else { return nil }
            let source = make(origin)
            screen = source
            return source
        }
    }

    func stop() {
        lock.withLock {
            stopped = true
            stopTapIfStarted()
            stopMicrophone()
            screen?.stop()
        }
    }
}
