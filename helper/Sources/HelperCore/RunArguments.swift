import Foundation

public struct RunArguments: Equatable {
    public var app: String
    public var port: UInt16
    public var closeDeadline: Duration
    public var audioDir: String?
    public var origin: UInt64?
    public var audioIndex: Int
    public var noScreen: Bool
    public var selfPauseCarryOver: SelfPauseCarryOver

    public init(app: String, port: UInt16 = 8765, closeDeadline: Duration, audioDir: String? = nil, origin: UInt64? = nil, audioIndex: Int = 1, noScreen: Bool = false, selfPauseCarryOver: SelfPauseCarryOver = .initial) {
        self.app = app
        self.port = port
        self.closeDeadline = closeDeadline
        self.audioDir = audioDir
        self.origin = origin
        self.audioIndex = audioIndex
        self.noScreen = noScreen
        self.selfPauseCarryOver = selfPauseCarryOver
    }
}

public struct RunArgumentsError: Error, Equatable {
    public let message: String
    public init(_ message: String) { self.message = message }
}

private let defaultRunPort: UInt16 = 8765

/// run と solo が共有する引数（録音・原点・自分の休止）の読み取り結果
struct LiveArgumentOptions {
    var port = defaultRunPort
    var closeDeadline: Duration?
    var audioDir: String?
    var origin: UInt64?
    var audioIndex = 1
    var carryOver = SelfPauseCarryOver.initial
}

/// 共有の引数を index の位置から 1 つ読んで options へ書き込み、消費した個数を返す。共有の引数でなければ nil。
/// 値が不正なら失敗を返す。呼び出し側は nil を「不明な引数」として扱う
func parseLiveArgumentOption(_ arguments: [String], at index: Int, into options: inout LiveArgumentOptions) -> Result<Int, RunArgumentsError>? {
    switch arguments[index] {
    case "--port" where index + 1 < arguments.count:
        guard let value = UInt16(arguments[index + 1]) else {
            return .failure(RunArgumentsError("--port は 0〜65535 の整数にする"))
        }
        options.port = value
        return .success(2)
    case "--audio-dir" where index + 1 < arguments.count:
        options.audioDir = arguments[index + 1]
        return .success(2)
    case "--close-deadline-ms" where index + 1 < arguments.count:
        guard let value = Int64(arguments[index + 1]), value >= 0 else {
            return .failure(RunArgumentsError("--close-deadline-ms は 0 以上の整数にする"))
        }
        options.closeDeadline = .milliseconds(value)
        return .success(2)
    case "--origin" where index + 1 < arguments.count:
        guard let value = UInt64(arguments[index + 1]) else {
            return .failure(RunArgumentsError("--origin は 0 以上の整数にする"))
        }
        options.origin = value
        return .success(2)
    case "--audio-index" where index + 1 < arguments.count:
        guard let value = Int(arguments[index + 1]), value >= 1 else {
            return .failure(RunArgumentsError("--audio-index は 1 以上の整数にする"))
        }
        options.audioIndex = value
        return .success(2)
    case "--self-manual" where index + 1 < arguments.count:
        guard let value = SelfPauseManual(rawValue: arguments[index + 1]), value != .none else {
            return .failure(RunArgumentsError("--self-manual は pause か take にする"))
        }
        options.carryOver.manual = value
        return .success(2)
    case "--self-basis" where index + 1 < arguments.count:
        guard let value = InputJudgement(rawValue: arguments[index + 1]), value != .unknown else {
            return .failure(RunArgumentsError("--self-basis は using か idle にする"))
        }
        options.carryOver.basis = value
        return .success(2)
    case "--self-last-known" where index + 1 < arguments.count:
        guard let value = InputJudgement(rawValue: arguments[index + 1]), value != .unknown else {
            return .failure(RunArgumentsError("--self-last-known は using か idle にする"))
        }
        options.carryOver.lastKnown = value
        return .success(2)
    case "--self-idle-for" where index + 1 < arguments.count:
        guard let value = Double(arguments[index + 1]), value.isFinite, value >= 0 else {
            return .failure(RunArgumentsError("--self-idle-for は 0 以上の数にする"))
        }
        options.carryOver.idleFor = value
        return .success(2)
    default:
        return nil
    }
}

public func parseRunArguments(_ arguments: [String]) -> Result<RunArguments, RunArgumentsError> {
    var app: String?
    var noScreen = false
    var options = LiveArgumentOptions()
    var index = 0
    while index < arguments.count {
        switch arguments[index] {
        case "--app" where index + 1 < arguments.count:
            app = arguments[index + 1]
            index += 2
        case "--no-screen":
            noScreen = true
            index += 1
        default:
            switch parseLiveArgumentOption(arguments, at: index, into: &options) {
            case .success(let consumed)?: index += consumed
            case .failure(let error)?: return .failure(error)
            case nil: return .failure(RunArgumentsError("不明な引数: \(arguments[index])"))
            }
        }
    }
    guard let app else {
        return .failure(RunArgumentsError("--app が必要"))
    }
    guard let closeDeadline = options.closeDeadline else {
        return .failure(RunArgumentsError("--close-deadline-ms が必要"))
    }
    return .success(RunArguments(app: app, port: options.port, closeDeadline: closeDeadline, audioDir: options.audioDir, origin: options.origin, audioIndex: options.audioIndex, noScreen: noScreen, selfPauseCarryOver: options.carryOver))
}
