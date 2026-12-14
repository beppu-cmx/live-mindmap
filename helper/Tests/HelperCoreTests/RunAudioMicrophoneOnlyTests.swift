import AVFoundation
import Foundation
import Testing
@testable import HelperCore

private typealias AudioStream = AsyncThrowingStream<CapturedAudio, Error>
private typealias ResultStream = AsyncThrowingStream<TranscriptionResult, Error>

private enum Observation: Equatable {
    case permission, created(Track), prepared(Track), started(Track), stopped(Track)
    case split, echo, diarizerMade, heard(Track, Float), forwarded(Track, String), duplicates(Bool)
    case recordingCreated(Track), recorded(Track, Float)
}

private final class Observations: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [Observation] = []
    var values: [Observation] { lock.withLock { entries } }
    func append(_ entry: Observation) { lock.withLock { entries.append(entry) } }
}

private struct MicTranscriber: Transcriber {
    let track: Track
    let observations: Observations
    func prepare() async throws { observations.append(.prepared(track)) }
    func transcribe(_ audio: AudioStream, origin: UInt64) async throws -> ResultStream {
        for try await item in audio {
            observations.append(.heard(track, try #require(item.buffer.floatChannelData)[0][0]))
        }
        return ResultStream { continuation in
            continuation.yield(TranscriptionResult(text: track.rawValue, isFinal: true, start: 1, end: 2))
            continuation.finish()
        }
    }
}

private func makeMicrophoneOnlyAudio(
    _ observations: Observations, permission: Error? = nil, recording: RunAudio.Recording? = nil
) -> RunAudio {
    RunAudio(
        requestMicrophonePermission: {
            observations.append(.permission)
            if let permission { throw permission }
        },
        makeTranscriber: { track in
            observations.append(.created(track))
            return MicTranscriber(track: track, observations: observations)
        },
        startAudio: { track, _ in
            observations.append(.started(track))
            return AudioStream { continuation in
                continuation.yield(constantAudio(value: track == .相手 ? 1 : 4, frames: 1, sampleRate: 48_000, channels: 1, interleaved: false, hostTime: 123))
                continuation.finish()
            }
        },
        stopAudio: { observations.append(.stopped($0)) },
        recording: recording,
        splitAudio: { observations.append(.split); return ($0, $0) },
        echoCancelled: { microphone, _ in observations.append(.echo); return microphone },
        selfPause: SelfPause(paused: false),
        makeDiarizer: { observations.append(.diarizerMade); return nil },
        emitSpeaker: { _ in },
        microphoneOnly: true
    )
}

@Suite("マイクだけの開始時の音声処理（solo）", .timeLimit(.minutes(1)))
struct RunAudioMicrophoneOnlyTests {
    private func relay(_ observations: Observations) -> ([(Track, ResultStream)], Bool) async throws -> Void {
        { tracks, duplicates in
            observations.append(.duplicates(duplicates))
            for (track, results) in tracks {
                for try await result in results { observations.append(.forwarded(track, result.text)) }
            }
        }
    }

    @Test("自分のマイクだけを開始・認識・転送し、相手のタップ・Transcriber・話者分離・AEC は作らない")
    func startsOnlyTheMicrophone() async throws {
        let observations = Observations()
        let audio = makeMicrophoneOnlyAudio(observations)
        try await audio.prepare()
        try await audio.run(origin: 123, marksDuplicates: false, relay: relay(observations))
        audio.stop()
        try await audio.finish()
        let events = observations.values
        #expect(!audio.isDiarizerAbsent)
        #expect(events.contains(.permission))
        #expect(events.contains(.prepared(.自分)))
        #expect(events.contains(.started(.自分)))
        #expect(events.contains(.heard(.自分, 4)))
        #expect(events.contains(.forwarded(.自分, "自分")))
        #expect(events.contains(.stopped(.自分)))
        #expect(!events.contains(.created(.相手)))
        #expect(!events.contains(.prepared(.相手)))
        #expect(!events.contains(.started(.相手)))
        #expect(!events.contains(.stopped(.相手)))
        #expect(!events.contains { if case .forwarded(.相手, _) = $0 { return true }; return false })
        #expect(!events.contains(.split))
        #expect(!events.contains(.echo))
        #expect(!events.contains(.diarizerMade))
    }

    @Test("録音は 自分 のトラックだけを開き、マイクの音声を届けてから、run の完了で録音も終わる")
    func recordsOnlyTheMicrophone() async throws {
        let observations = Observations()
        let recording: RunAudio.Recording = { track, stream, _ in
            observations.append(.recordingCreated(track))
            let (output, continuation) = AudioStream.makeStream(of: CapturedAudio.self, throwing: Error.self)
            let forwarding = Task<Void, Error> {
                do {
                    for try await item in stream {
                        observations.append(.recorded(track, item.buffer.floatChannelData?[0][0] ?? -1))
                        continuation.yield(item)
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                    throw error
                }
            }
            return (stream: output, finished: forwarding)
        }
        let audio = makeMicrophoneOnlyAudio(observations, recording: recording)
        try await audio.prepare()
        try await audio.run(origin: 123, marksDuplicates: false, relay: relay(observations))
        audio.stop()
        try await audio.finish()
        let events = observations.values
        #expect(events.contains(.recordingCreated(.自分)))
        #expect(!events.contains(.recordingCreated(.相手)))
        #expect(events.contains(.recorded(.自分, 4)))
        #expect(!events.contains { if case .recorded(.相手, _) = $0 { return true }; return false })
    }

    @Test("マイクの許可が拒否されたら、入力のないセッションとして続けず、prepare が permissionDenied で失敗する")
    func deniedMicrophoneFailsPrepare() async {
        let observations = Observations()
        let audio = makeMicrophoneOnlyAudio(observations, permission: MicrophoneError.permissionDenied)
        await #expect(throws: MicrophoneError.self) { try await audio.prepare() }
        let events = observations.values
        #expect(events.contains(.permission))
        #expect(!events.contains(.created(.自分)))
        #expect(!events.contains(.created(.相手)))
        #expect(!events.contains { if case .started = $0 { return true }; return false })
    }
}
