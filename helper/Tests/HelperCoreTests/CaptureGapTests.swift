import AVFoundation
import CoreAudio
import Testing
@testable import HelperCore

private let base: UInt64 = 1_000_000_000

private func at(_ seconds: Double) -> UInt64 {
    base + AudioConvertNanosToHostTime(UInt64((seconds * 1_000_000_000).rounded()))
}

private func captured(at hostTimes: [UInt64]) -> AsyncThrowingStream<CapturedAudio, Error> {
    AsyncThrowingStream { continuation in
        for hostTime in hostTimes {
            continuation.yield(constantAudio(value: 0.5, frames: 480, sampleRate: 48_000, channels: 1, interleaved: false, hostTime: hostTime))
        }
        continuation.finish()
    }
}

private func isSilent(_ audio: CapturedAudio) -> Bool {
    let samples = audio.buffer.floatChannelData![0]
    return (0..<Int(audio.buffer.frameLength)).allSatisfy { samples[$0] == 0 }
}

@Suite("取得の空白を埋める")
struct CaptureGapTests {
    @Test("前の音の終わりから 5 ms 以内の揺れ、重なり、戻った時刻には無音を足さず、そのまま流す")
    func smallOffsetsPassThrough() async throws {
        let hostTimes = [at(0), at(0.0103), at(0.015), at(0.01)]
        let output = try await collect(gapFilled(captured(at: hostTimes)))
        #expect(output.map(\.hostTime) == hostTimes)
        #expect(!output.contains(where: isSilent))
    }

    @Test("10 ms の空白には、空白の始まりの時刻から同じ長さの無音を入れる")
    func tenMillisecondGapIsFilled() async throws {
        let output = try await collect(gapFilled(captured(at: [at(0), at(0.02)])))
        #expect(output.map(\.hostTime) == [at(0), at(0.01), at(0.02)])
        #expect(output.map(\.buffer.frameLength) == [480, 480, 480])
        #expect(output.map(isSilent) == [false, true, false])
    }

    @Test("1 時間の空白も、流れの上限より少ない数の無音に分け、合わせて空白と同じ長さにする")
    func longGapStaysUnderBacklogLimit() async throws {
        let output = try await collect(gapFilled(captured(at: [at(0), at(3_600.01)])))
        let silences = output.dropFirst().dropLast()
        #expect(silences.count < downstreamBacklogLimit)
        #expect(silences.reduce(0) { $0 + Int($1.buffer.frameLength) } == 3_600 * 48_000)
        #expect(silences.first.map(isSilent) == true)
        #expect(silences.last.map(isSilent) == true)
        #expect(output.last?.hostTime == at(3_600.01))
    }
}
