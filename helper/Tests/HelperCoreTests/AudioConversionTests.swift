import AVFoundation
import Foundation
import Testing
@testable import HelperCore

@Suite("形式の変換")
struct AudioConversionTests {
    private let sizes = Array(repeating: 480, count: 10) + [5_280] + Array(repeating: 480, count: 5) + [7_200] + Array(repeating: 480, count: 20)

    private func converted(to sampleRate: Double) throws -> (input: [Float], output: [Float]) {
        let source = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let target = try #require(AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1))
        let converter = try #require(AVAudioConverter(from: source, to: target))
        var input: [Float] = []
        var output: [Float] = []
        func append(_ buffer: AVAudioPCMBuffer) throws {
            output += UnsafeBufferPointer(start: try #require(buffer.floatChannelData)[0], count: Int(buffer.frameLength))
        }
        for size in sizes {
            let buffer = try #require(AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(size)))
            buffer.frameLength = AVAudioFrameCount(size)
            for index in 0..<size {
                let sample = Float(input.count % 1_000) / 1_000
                buffer.floatChannelData![0][index] = sample
                input.append(sample)
            }
            try append(try SpeechAnalyzerTranscriber.convert(buffer, with: converter, to: target))
        }
        let rest = try #require(AVAudioPCMBuffer(pcmFormat: target, frameCapacity: 16_384))
        _ = converter.convert(to: rest, error: nil) { _, status in
            status.pointee = .endOfStream
            return nil
        }
        try append(rest)
        return (input, output)
    }

    @Test("途中に大きいバッファ（5280・7200 フレーム）が混ざっても、同じ形式への変換はフレームを落とさず、入力と同じ並びで返す")
    func sameFormatKeepsEveryFrame() throws {
        let (input, output) = try converted(to: 48_000)
        #expect(output.count == input.count)
        let firstDifference = zip(input, output).enumerated().first { $0.element.0 != $0.element.1 }?.offset
        #expect(firstDifference == nil)
    }

    @Test("途中に大きいバッファ（5280・7200 フレーム）が混ざっても、16 kHz への変換は入力の長さぶんのフレームを返す")
    func resamplingKeepsTheDuration() throws {
        let (input, output) = try converted(to: 16_000)
        #expect(abs(output.count - input.count / 3) <= 1, "入力 \(input.count) フレーム → 出力 \(output.count) フレーム")
    }
}
