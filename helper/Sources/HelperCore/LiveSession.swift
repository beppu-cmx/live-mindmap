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
            startAudio: { try capture.startAudio($0, origin: $1) },
            stopAudio: { capture.stopAudio($0) },
            recording: makeRecording,
            splitAudio: split,
            echoCancelled: { microphone, reference in
                let stream = try echoCancelled(microphone: microphone, reference: reference)
                settings.log(.echoCancellationEnabled)
                return stream
            },
            selfPause: SelfPause(paused: SelfPauseRule(app: settings.bundleID, ownPID: settings.ownPID, restoring: settings.selfPauseCarryOver).paused),
            makeDiarizer: devices.makeDiarizer,
            emitSpeaker: { eventContinuation.yield($0) },
            microphoneOnly: settings.microphoneOnly,
            now: { devices.clock.now() }
        )
        do {
            try await audio.prepare()
            let origin = settings.origin ?? devices.clock.now()
            await server.send(.origin(hostTime: origin))
            if audio.isDiarizerAbsent {
                await server.send(.speakerOff(start: offsetSeconds(from: origin, to: devices.clock.now()), reason: .モデルなし))
            }
            if case .denied = devices.screen {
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
                    let rule = SelfPauseRule(app: settings.bundleID, ownPID: settings.ownPID, restoring: settings.selfPauseCarryOver)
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

private final class LiveCapture {
    private let lock = NSRecursiveLock()
    private let devices: LiveDevices
    private let settings: LiveSettings
    private let silentJudgement: TapSilentJudgement
    private var stopped = false
    private var startedTracks: Set<Track> = []
    private var screen: (any LiveScreenSource)?

    init(devices: LiveDevices, settings: LiveSettings, emitEvent: @escaping @Sendable (HelperEvent) -> Void) {
        self.devices = devices
        self.settings = settings
        silentJudgement = TapSilentJudgement(
            sleep: { try await devices.clock.sleep(for: $0) },
            hasReceivedFrames: { devices.tap.hasReceivedFrames },
            currentLine: { devices.tap.currentLine() },
            emit: { settings.log(.tapDevices($0)) },
            now: { devices.clock.now() },
            emitEvent: emitEvent
        )
    }

    var isStopped: Bool { lock.withLock { stopped } }

    func startAudio(_ track: Track, origin: UInt64) throws -> AsyncThrowingStream<CapturedAudio, Error> {
        try lock.withLock {
            guard !stopped else { return AsyncThrowingStream { $0.finish() } }
            startedTracks.insert(track)
            if track == .自分 { return try devices.microphone.start() }
            let stream = try devices.tap.start()
            settings.log(.tapDevices(devices.tap.currentLine()))
            silentJudgement.start(origin: origin)
            return stream
        }
    }

    func stopAudio(_ track: Track) {
        lock.withLock {
            guard startedTracks.remove(track) != nil else { return }
            if track == .相手 {
                silentJudgement.stop()
                devices.tap.stop()
            } else {
                devices.microphone.stop()
            }
        }
    }

    func makeScreen(origin: UInt64) -> (any LiveScreenSource)? {
        lock.withLock {
            guard !stopped, case let .capture(make) = devices.screen else { return nil }
            let source = make(origin)
            screen = source
            return source
        }
    }

    func stop() {
        lock.withLock {
            stopped = true
            stopAudio(.相手)
            stopAudio(.自分)
            screen?.stop()
        }
    }
}
