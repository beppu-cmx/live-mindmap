import CWebRTCAPM

public protocol EchoCanceller: Sendable {
    func processReverse(_ frame: UnsafePointer<Float>)
    func processCapture(_ frame: UnsafeMutablePointer<Float>)
}

public enum EchoCancellationError: Error, CustomStringConvertible {
    case createFailed

    public var description: String {
        switch self {
        case .createFailed: return "WebRTC AEC3 を初期化できない"
        }
    }
}

public let echoFrameSamples = 480
public let echoSampleRate = 48_000

public struct EchoCancellerSettings: Equatable, Sendable, Encodable {
    public var epStrengthDefaultGain: Float
    public var suppressorNormalMaskLfEnrSuppress: Float = 0.4
    public var streamDelayMs: Int32?

    public init(epStrengthDefaultGain: Float) {
        self.epStrengthDefaultGain = epStrengthDefaultGain
    }

    /// Issue #118 の計測の設定。固定コミットの AEC3 の既定値と同じ。変更前の数字を再現する基準なので、値を変えない。
    public static let baseline = EchoCancellerSettings(epStrengthDefaultGain: 1)

    public static let production = EchoCancellerSettings(epStrengthDefaultGain: 0.01)
}

public final class WebRTCEchoCanceller: EchoCanceller, @unchecked Sendable {
    private let handle: ApmRef

    public init(settings: EchoCancellerSettings) throws {
        var raw = ApmEchoSettings(
            ep_strength_default_gain: settings.epStrengthDefaultGain,
            suppressor_normal_mask_lf_enr_suppress: settings.suppressorNormalMaskLfEnrSuppress,
            stream_delay_ms: settings.streamDelayMs ?? -1)
        guard let handle = apm_create(Int32(echoSampleRate), 1, &raw) else { throw EchoCancellationError.createFailed }
        self.handle = handle
    }

    deinit { apm_destroy(handle) }

    public func processReverse(_ frame: UnsafePointer<Float>) {
        let status = apm_process_reverse(handle, frame, Int32(echoFrameSamples))
        assert(status == 0, "apm_process_reverse が失敗した: \(status)")
    }

    public func processCapture(_ frame: UnsafeMutablePointer<Float>) {
        let status = apm_process_capture(handle, frame, Int32(echoFrameSamples))
        assert(status == 0, "apm_process_capture が失敗した: \(status)")
    }
}
