import Foundation

public protocol LiveTap {
    func start() throws -> AsyncThrowingStream<CapturedAudio, Error>
    func stop()
    var hasReceivedFrames: Bool { get }
    func currentLine() -> String
}

public protocol LiveMicrophone {
    func requestPermission() async throws
    func start() throws -> AsyncThrowingStream<CapturedAudio, Error>
    func stop()
}

public protocol LiveInputUsage {
    func readProcesses() -> [InputProcess]?
    func observe(_ onChange: @escaping @Sendable () -> Void) -> () -> Void
}

public protocol LiveClock {
    func now() -> UInt64
    func sleep(for duration: Duration) async throws
}

public protocol LiveScreenSource {
    var events: AsyncStream<HelperEvent> { get }
    func run() async
    func stop()
}

public enum LiveScreen {
    case off
    case denied
    case capture((UInt64) -> any LiveScreenSource)
}

public struct LiveMeeting {
    public let app: String
    public let tap: any LiveTap
    public let screen: LiveScreen
    public let makeDiarizer: () -> (any SpeakerDiarizer)?

    public init(app: String, tap: any LiveTap, screen: LiveScreen, makeDiarizer: @escaping () -> (any SpeakerDiarizer)?) {
        self.app = app
        self.tap = tap
        self.screen = screen
        self.makeDiarizer = makeDiarizer
    }
}

public enum LiveSource {
    case meeting(LiveMeeting)
    case solo
}

public struct LiveDevices {
    public let source: LiveSource
    public let microphone: any LiveMicrophone
    public let makeTranscriber: (Track) -> any Transcriber
    public let inputUsage: any LiveInputUsage
    public let clock: any LiveClock

    public init(
        source: LiveSource, microphone: any LiveMicrophone,
        makeTranscriber: @escaping (Track) -> any Transcriber,
        inputUsage: any LiveInputUsage, clock: any LiveClock
    ) {
        self.source = source
        self.microphone = microphone
        self.makeTranscriber = makeTranscriber
        self.inputUsage = inputUsage
        self.clock = clock
    }
}
