import Testing
import HelperCore

@Suite("solo の引数解釈（parseSoloArguments）")
struct SoloArgumentsTests {
    private let deadline = ["--close-deadline-ms", "3000"]

    @Test("--app なしで解析でき、既定値は port=8765・audioDir=nil・origin=nil・audioIndex=1")
    func parsesWithoutApp() throws {
        let args = try parseSoloArguments(deadline).get()
        #expect(args.port == 8765)
        #expect(args.closeDeadline == .milliseconds(3000))
        #expect(args.audioDir == nil)
        #expect(args.origin == nil)
        #expect(args.audioIndex == 1)
        #expect(args.selfPauseCarryOver == .initial)
    }

    @Test("--port・--audio-dir・--origin・--audio-index・--self-* を読む")
    func readsSharedOptions() throws {
        let args = try parseSoloArguments(deadline + [
            "--port", "12345", "--audio-dir", "/tmp/session", "--origin", "9007199254740993", "--audio-index", "3",
            "--self-manual", "pause", "--self-basis", "using", "--self-last-known", "idle", "--self-idle-for", "1.5",
        ]).get()
        #expect(args.port == 12345)
        #expect(args.audioDir == "/tmp/session")
        #expect(args.origin == 9_007_199_254_740_993)
        #expect(args.audioIndex == 3)
        #expect(args.selfPauseCarryOver == SelfPauseCarryOver(manual: .pause, basis: .using, lastKnown: .idle, idleFor: 1.5))
    }

    @Test("--close-deadline-ms がないと拒否される")
    func missingCloseDeadline() {
        #expect(throws: RunArgumentsError.self) { try parseSoloArguments(["--port", "1234"]).get() }
    }

    @Test("--app は黙って無視せず、不明な引数として拒否される")
    func appIsRejected() {
        guard case .failure(let error) = parseSoloArguments(deadline + ["--app", "us.zoom.xos"]) else {
            Issue.record("--app を受け付けた")
            return
        }
        #expect(error.message.contains("不明な引数"))
        #expect(error.message.contains("--app"))
    }

    @Test("--no-screen は共有画面がないので、不明な引数として拒否される")
    func noScreenIsRejected() {
        guard case .failure(let error) = parseSoloArguments(deadline + ["--no-screen"]) else {
            Issue.record("--no-screen を受け付けた")
            return
        }
        #expect(error.message.contains("--no-screen"))
    }

    @Test("値が不正な共通の引数は拒否される", arguments: [
        ["--port", "65536"], ["--port", "abc"], ["--origin", "-1"], ["--audio-index", "0"],
        ["--self-manual", "resume"], ["--self-basis", "unknown"], ["--self-idle-for", "-1"],
    ])
    func invalidValues(flag: [String]) {
        guard case .failure = parseSoloArguments(deadline + flag) else {
            Issue.record("\(flag) を受け付けた")
            return
        }
    }

    @Test("--close-deadline-ms が負なら拒否される")
    func negativeDeadline() {
        guard case .failure = parseSoloArguments(["--close-deadline-ms", "-1"]) else {
            Issue.record("負の期限を受け付けた")
            return
        }
    }
}
