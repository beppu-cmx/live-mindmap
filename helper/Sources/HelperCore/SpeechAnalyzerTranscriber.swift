import AVFoundation
import Speech

public enum TranscriberError: Error, CustomStringConvertible {
    case unsupportedLocale(String)
    case noCompatibleFormat
    case conversionFailed(String)
    case backlogExceeded(limit: Int)

    public var description: String {
        switch self {
        case .unsupportedLocale(let id): return "SpeechTranscriber が \(id) に対応していない"
        case .noCompatibleFormat: return "SpeechAnalyzer が受け付ける音声形式を決められない"
        case .conversionFailed(let reason): return "音声形式の変換に失敗した: \(reason)"
        case .backlogExceeded(let limit): return "SpeechAnalyzer の処理が追いつかず、未消費の入力が上限（\(limit) 個）を超えた"
        }
    }
}

public final class SpeechAnalyzerTranscriber: Transcriber {
    private let locale = Locale(identifier: "ja-JP")
    private let transcriber: SpeechTranscriber

    private var analyzerFormat: AVAudioFormat?

    public init() {
        transcriber = SpeechTranscriber(
            locale: Locale(identifier: "ja-JP"),
            transcriptionOptions: [],
            // .fastResults がないと、約 11.5 秒分の音声をまとめて処理し、途中結果も確定も塊で遅れて出る（2026-10-02 実測）
            reportingOptions: [.volatileResults, .fastResults],
            attributeOptions: [.audioTimeRange]
        )
    }

    public func prepare() async throws {
        guard await SpeechTranscriber.supportedLocale(equivalentTo: locale) != nil else {
            throw TranscriberError.unsupportedLocale(locale.identifier)
        }
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await request.downloadAndInstall()
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
            throw TranscriberError.noCompatibleFormat
        }
        analyzerFormat = format
    }

    public func transcribe(_ audio: AsyncThrowingStream<CapturedAudio, Error>, origin: UInt64) async throws -> AsyncThrowingStream<TranscriptionResult, Error> {
        guard let format = analyzerFormat else { throw TranscriberError.noCompatibleFormat }
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let limit = downstreamBacklogLimit
        let (inputs, inputBuilder) = AsyncStream.makeStream(of: AnalyzerInput.self, bufferingPolicy: .bufferingOldest(limit))
        try await analyzer.start(inputSequence: inputs)

        let transcriber = self.transcriber
        let timeline = TrackTimeline(origin: origin)
        return AsyncThrowingStream { continuation in
            let feeder = Task {
                var converter: AVAudioConverter?
                var received = false
                do {
                    for try await captured in audio {
                        received = true
                        let buffer = captured.buffer
                        timeline.record(captured)
                        if converter == nil {
                            converter = AVAudioConverter(from: buffer.format, to: format)
                        }
                        guard let converter else {
                            throw TranscriberError.conversionFailed("\(buffer.format) → \(format)")
                        }
                        let input = AnalyzerInput(buffer: try Self.convert(buffer, with: converter, to: format))
                        if case .dropped = inputBuilder.yield(input) {
                            throw TranscriberError.backlogExceeded(limit: limit)
                        }
                    }
                } catch {
                    inputBuilder.finish()
                    continuation.finish(throwing: error)
                    await analyzer.cancelAndFinishNow()
                    return
                }
                inputBuilder.finish()
                // 入力が 0 件のまま finalize を呼ぶと戻らず、結果の流れが終わらない（#70）。
                if !received {
                    continuation.finish()
                    await analyzer.cancelAndFinishNow()
                    return
                }
                do {
                    try await analyzer.finalizeAndFinishThroughEndOfInput()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            let collector = Task {
                do {
                    for try await result in transcriber.results {
                        let range = result.range
                        continuation.yield(timeline.align(TranscriptionResult(
                            text: String(result.text.characters),
                            isFinal: result.isFinal,
                            start: range.start.isNumeric ? range.start.seconds : 0,
                            end: range.end.isNumeric ? range.end.seconds : 0,
                            wordTimes: Self.wordTimes(of: result.text)
                        )))
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in
                feeder.cancel()
                collector.cancel()
            }
        }
    }

    static func wordTimes(of text: AttributedString) -> [WordTime] {
        var utf16Offset = 0
        var times: [WordTime] = []
        for run in text.runs {
            let utf16Length = String(text.characters[run.range]).utf16.count
            if let range = run.audioTimeRange, range.start.isNumeric, range.end.isNumeric {
                times.append(WordTime(utf16Offset: utf16Offset, utf16Length: utf16Length, start: range.start.seconds, end: range.end.seconds))
            }
            utf16Offset += utf16Length
        }
        return times
    }

    public static func convert(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter, to format: AVAudioFormat) throws -> AVAudioPCMBuffer {
        let ratio = format.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 16
        var pieces: [AVAudioPCMBuffer] = []
        var supplied: AVAudioFrameCount = 0
        repeat {
            guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else {
                throw TranscriberError.conversionFailed("出力バッファを作れない")
            }
            let before = supplied
            var conversionError: NSError?
            let status = converter.convert(to: output, error: &conversionError) { requested, inputStatus in
                let count = min(requested, buffer.frameLength - supplied)
                guard count > 0, let slice = frames(of: buffer, from: supplied, count: count) else {
                    inputStatus.pointee = .noDataNow
                    return nil
                }
                supplied += count
                inputStatus.pointee = .haveData
                return slice
            }
            if status == .error {
                throw TranscriberError.conversionFailed(conversionError?.localizedDescription ?? "不明")
            }
            if supplied == before, output.frameLength == 0, supplied < buffer.frameLength {
                throw TranscriberError.conversionFailed("変換が進まない")
            }
            pieces.append(output)
        } while supplied < buffer.frameLength
        return pieces.count == 1 ? pieces[0] : try joined(pieces, format: format)
    }

    private static func frames(of buffer: AVAudioPCMBuffer, from start: AVAudioFrameCount, count: AVAudioFrameCount) -> AVAudioPCMBuffer? {
        if start == 0, count == buffer.frameLength { return buffer }
        guard let slice = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: count) else { return nil }
        copy(count, from: buffer, at: start, into: slice, at: 0)
        return slice
    }

    private static func joined(_ pieces: [AVAudioPCMBuffer], format: AVAudioFormat) throws -> AVAudioPCMBuffer {
        guard let whole = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: pieces.reduce(0) { $0 + $1.frameLength }) else {
            throw TranscriberError.conversionFailed("出力バッファを作れない")
        }
        for piece in pieces { copy(piece.frameLength, from: piece, at: 0, into: whole, at: whole.frameLength) }
        return whole
    }

    private static func copy(
        _ count: AVAudioFrameCount, from source: AVAudioPCMBuffer, at start: AVAudioFrameCount,
        into target: AVAudioPCMBuffer, at offset: AVAudioFrameCount
    ) {
        let bytesPerFrame = Int(source.format.streamDescription.pointee.mBytesPerFrame)
        let from = UnsafeMutableAudioBufferListPointer(source.mutableAudioBufferList)
        let to = UnsafeMutableAudioBufferListPointer(target.mutableAudioBufferList)
        for (fromBuffer, toBuffer) in zip(from, to) {
            guard let fromData = fromBuffer.mData, let toData = toBuffer.mData else { continue }
            memcpy(toData + Int(offset) * bytesPerFrame, fromData + Int(start) * bytesPerFrame, Int(count) * bytesPerFrame)
        }
        target.frameLength = offset + count
    }
}

extension SpeechAnalyzerTranscriber: FileTranscriber {
    public func transcribe(_ inputs: FileAudioInputs) async throws -> AsyncThrowingStream<TranscriptionResult, Error> {
        guard let format = analyzerFormat else { throw TranscriberError.noCompatibleFormat }
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let transcriber = self.transcriber
        let origin = FileTimeOrigin()
        return AsyncThrowingStream { continuation in
            let feeder = Task {
                do {
                    let last = try await analyzer.analyzeSequence(ConvertedAnalyzerInputs(base: inputs, format: format, origin: origin))
                    if let last {
                        try await analyzer.finalizeAndFinish(through: last)
                    } else {
                        // 入力が 0 件のまま finalize を呼ぶと戻らず、結果の流れが終わらない（#70）。確定させる結果が無いので、捨てる。
                        await analyzer.cancelAndFinishNow()
                    }
                } catch {
                    continuation.finish(throwing: error)
                    await analyzer.cancelAndFinishNow()
                }
            }
            let collector = Task {
                do {
                    for try await result in transcriber.results {
                        let range = result.range
                        continuation.yield(TranscriptionResult(
                            text: String(result.text.characters),
                            isFinal: result.isFinal,
                            start: range.start.isNumeric ? range.start.seconds : 0,
                            end: range.end.isNumeric ? range.end.seconds : 0,
                            wordTimes: Self.wordTimes(of: result.text)
                        ).shifted(by: origin.seconds))
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in
                feeder.cancel()
                collector.cancel()
            }
        }
    }
}

private struct ConvertedAnalyzerInputs: AsyncSequence {
    typealias Element = AnalyzerInput

    let base: FileAudioInputs
    let format: AVAudioFormat
    let origin: FileTimeOrigin

    func makeAsyncIterator() -> Iterator {
        Iterator(base: base.makeAsyncIterator(), format: format, origin: origin)
    }

    struct Iterator: AsyncIteratorProtocol {
        var base: FileAudioInputs.Iterator
        let format: AVAudioFormat
        let origin: FileTimeOrigin
        var converter: AVAudioConverter?

        init(base: FileAudioInputs.Iterator, format: AVAudioFormat, origin: FileTimeOrigin) {
            self.base = base
            self.format = format
            self.origin = origin
        }

        mutating func next() async throws -> AnalyzerInput? {
            guard let input = try await base.next() else { return nil }
            if let start = input.bufferStartTime, start.isNumeric { origin.record(start.seconds) }
            if converter == nil {
                converter = AVAudioConverter(from: input.buffer.format, to: format)
            }
            guard let converter else {
                throw TranscriberError.conversionFailed("\(input.buffer.format) → \(format)")
            }
            let converted = try SpeechAnalyzerTranscriber.convert(input.buffer, with: converter, to: format)
            // 位置は渡さない。変換後のバッファの長さは丸めで元とずれ、元の位置を明示すると「前の入力と重なる」と拒否される。
            return AnalyzerInput(buffer: converted)
        }
    }
}

private final class FileTimeOrigin: @unchecked Sendable {
    private let lock = NSLock()
    private var first: Double?

    func record(_ seconds: Double) {
        lock.lock()
        defer { lock.unlock() }
        if first == nil { first = seconds }
    }

    var seconds: Double {
        lock.lock()
        defer { lock.unlock() }
        return first ?? 0
    }
}
