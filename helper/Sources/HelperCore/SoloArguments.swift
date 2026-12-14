import Foundation

public struct SoloArguments: Equatable {
    public var port: UInt16
    public var closeDeadline: Duration
    public var audioDir: String?
    public var origin: UInt64?
    public var audioIndex: Int
    public var selfPauseCarryOver: SelfPauseCarryOver
}

public func parseSoloArguments(_ arguments: [String]) -> Result<SoloArguments, RunArgumentsError> {
    var options = LiveArgumentOptions()
    var index = 0
    while index < arguments.count {
        switch parseLiveArgumentOption(arguments, at: index, into: &options) {
        case .success(let consumed): index += consumed
        case .failure(let error): return .failure(error)
        }
    }
    guard let closeDeadline = options.closeDeadline else {
        return .failure(RunArgumentsError("--close-deadline-ms が必要"))
    }
    return .success(SoloArguments(
        port: options.port, closeDeadline: closeDeadline, audioDir: options.audioDir, origin: options.origin,
        audioIndex: options.audioIndex, selfPauseCarryOver: options.carryOver
    ))
}
