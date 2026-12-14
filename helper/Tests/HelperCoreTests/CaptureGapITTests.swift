import AVFoundation
import CoreAudio
import Foundation
import Testing
@testable import HelperCore

private let captureRate = 48_000
private let cycleFrames = 480
private let markerFrames = 2_400
private let loudness: Float = 0.1

private struct CapturePlan {
    let start: Double
    let end: Double
    let markers: [Double]
    var gaps: [Range<Double>] = []

    private func frame(_ seconds: Double) -> Int { Int((seconds * Double(captureRate)).rounded()) }

    func stream(origin: UInt64) -> AsyncThrowingStream<CapturedAudio, Error> {
        let format = AVAudioFormat(standardFormatWithSampleRate: Double(captureRate), channels: 1)!
        let markerStarts = markers.map(frame)
        let dropped = gaps.map { frame($0.lowerBound)..<frame($0.upperBound) }
        var captured: [CapturedAudio] = []
        for first in stride(from: frame(start), to: frame(end), by: cycleFrames) where !dropped.contains(where: { $0.contains(first) }) {
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(cycleFrames))!
            buffer.frameLength = AVAudioFrameCount(cycleFrames)
            for index in 0..<cycleFrames {
                let position = first + index
                let marker = markerStarts.first { ($0..<($0 + markerFrames)).contains(position) }
                buffer.floatChannelData![0][index] = marker.map {
                    0.5 * Float(sin(2 * Double.pi * 1_000 * Double(position - $0) / Double(captureRate)))
                } ?? 0
            }
            let nanos = UInt64(first) * 1_000_000_000 / UInt64(captureRate)
            captured.append(CapturedAudio(buffer: buffer, hostTime: origin + AudioConvertNanosToHostTime(nanos)))
        }
        return AsyncThrowingStream { continuation in
            captured.forEach { continuation.yield($0) }
            continuation.finish()
        }
    }
}

private struct OnsetDetector {
    let sampleRate: Double
    private var position = 0
    private var lastLoud: Int?

    init(sampleRate: Double) { self.sampleRate = sampleRate }

    mutating func feed(_ samples: UnsafeBufferPointer<Float>) -> [Double] {
        var onsets: [Double] = []
        for (index, sample) in samples.enumerated() where abs(sample) > loudness {
            let frame = position + index
            if lastLoud.map({ frame - $0 > Int(sampleRate / 10) }) ?? true { onsets.append(Double(frame) / sampleRate) }
            lastLoud = frame
        }
        position += samples.count
        return onsets
    }
}

private func onsets(in url: URL) throws -> [Double] {
    let file = try AVAudioFile(forReading: url)
    let buffer = try #require(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
    try file.read(into: buffer)
    var detector = OnsetDetector(sampleRate: file.processingFormat.sampleRate)
    return detector.feed(UnsafeBufferPointer(start: try #require(buffer.floatChannelData)[0], count: Int(buffer.frameLength)))
}

private struct MarkerTranscriber: Transcriber {
    func prepare() async throws {}

    func transcribe(
        _ audio: AsyncThrowingStream<CapturedAudio, Error>, origin: UInt64
    ) async throws -> AsyncThrowingStream<TranscriptionResult, Error> {
        let timeline = TrackTimeline(origin: origin)
        var detector = OnsetDetector(sampleRate: Double(captureRate))
        var onsets: [Double] = []
        for try await item in audio {
            timeline.record(item)
            let samples = try #require(item.buffer.floatChannelData)[0]
            onsets += detector.feed(UnsafeBufferPointer(start: samples, count: Int(item.buffer.frameLength)))
        }
        let results = onsets.map { timeline.align(TranscriptionResult(text: "目印", isFinal: true, start: $0, end: $0 + 0.05)) }
        return AsyncThrowingStream { continuation in
            results.forEach { continuation.yield($0) }
            continuation.finish()
        }
    }
}

private func expectMarkers(_ found: [Double], at expected: [Double], tolerance: Double, _ label: String) {
    let aligned = found.count == expected.count && zip(found, expected).allSatisfy { abs($0 - $1) < tolerance }
    #expect(aligned, "\(label): 目印 \(found.map { String(format: "%.4f", $0) }) / 会議の時刻 \(expected)")
}

@Suite("取得の空白と会議の時間軸", .timeLimit(.minutes(1)))
struct CaptureGapITTests {
    @Test("自分 の取得だけに空白があっても、両方の録音・混ぜた音・発言の時刻で、目印の位置が会議の時刻と合う", arguments: [false, true])
    func markersFollowHostTimeAcrossCaptureGap(marksDuplicates: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("live-mindmap-capture-gap-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let origin: UInt64 = 1_000_000_000
        let their = CapturePlan(start: 0.2, end: 3.2, markers: [0.5, 1.4, 2.6])
        let mine = CapturePlan(
            start: 0.1, end: 3.1, markers: [0.8, 1.9, 2.9],
            gaps: [0.3..<0.31, 0.45..<0.46, 0.6..<0.61, 1.2..<1.5, 2.4..<2.41])

        let audio = RunAudio(
            requestMicrophonePermission: {},
            makeTranscriber: { _ in MarkerTranscriber() },
            startAudio: { track, _ in (track == .相手 ? their : mine).stream(origin: origin) },
            stopAudio: { _ in },
            recording: { track, stream, origin in
                let url = directory.appendingPathComponent(recordingFileName(track: track, attempt: 1))
                return recording(stream, to: try TrackRecorder(url: url, origin: origin))
            },
            splitAudio: split,
            echoCancelled: { echoCancelledStream(microphone: $0, reference: $1, canceller: RecordingEchoCanceller()) },
            selfPause: SelfPause(),
            makeDiarizer: { nil },
            emitSpeaker: { _ in }
        )
        try await audio.prepare()
        var remarks: [Track: [Double]] = [:]
        try await audio.run(origin: origin, marksDuplicates: marksDuplicates) { tracks, _ in
            for (track, results) in tracks {
                for try await result in results { remarks[track, default: []].append(result.start) }
            }
        }
        audio.stop()
        try await audio.finish()
        let mixed = directory.appendingPathComponent("mix.m4a")
        try await mixRecordings(try mixInputs(inSession: directory, track: nil), to: mixed, reportSkipped: { _ in })

        expectMarkers(try onsets(in: directory.appendingPathComponent("相手.m4a")), at: their.markers, tolerance: 0.003, "相手 の録音")
        expectMarkers(try onsets(in: directory.appendingPathComponent("自分.m4a")), at: mine.markers, tolerance: 0.003, "自分 の録音")
        expectMarkers(try onsets(in: mixed), at: (their.markers + mine.markers).sorted(), tolerance: 0.003, "混ぜた音")
        expectMarkers(remarks[.相手] ?? [], at: their.markers, tolerance: 0.001, "相手 の発言")
        expectMarkers(remarks[.自分] ?? [], at: mine.markers, tolerance: 0.001, "自分 の発言")
    }
}
