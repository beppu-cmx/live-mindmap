import Foundation
@testable import HelperCore

extension RunAudio {
    convenience init(
        requestMicrophonePermission: @escaping () async throws -> Void,
        makeTranscriber: @escaping (Track) -> Transcriber,
        startAudio: @escaping (Track, UInt64) throws -> AudioStream,
        stopAudio: @escaping (Track) -> Void,
        recording: Recording?,
        splitAudio: @escaping (AudioStream) -> (AudioStream, AudioStream),
        echoCancelled: @escaping (AudioStream, AudioStream) throws -> AudioStream,
        selfPause: SelfPause,
        makeDiarizer: @escaping () -> SpeakerDiarizer?,
        emitSpeaker: @escaping (HelperEvent) -> Void
    ) {
        self.init(
            requestMicrophonePermission: requestMicrophonePermission,
            makeTranscriber: makeTranscriber,
            startMicrophone: { try startAudio(.自分, $0) },
            stopMicrophone: { stopAudio(.自分) },
            partner: .meeting(Meeting(
                start: { try startAudio(.相手, $0) },
                stop: { stopAudio(.相手) },
                makeDiarizer: makeDiarizer
            )),
            recording: recording,
            splitAudio: splitAudio,
            echoCancelled: echoCancelled,
            selfPause: selfPause,
            emitSpeaker: emitSpeaker
        )
    }
}
