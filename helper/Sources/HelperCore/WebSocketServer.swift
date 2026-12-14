import Foundation
import Network

public enum WebSocketServerError: Error, CustomStringConvertible {
    case invalidPort(UInt16)
    case noPort

    public var description: String {
        switch self {
        case .invalidPort(let port): return "ポート \(port) は使えない"
        case .noPort: return "待ち受けポートを決められなかった"
        }
    }
}

public actor WebSocketServer {
    private let requestedPort: UInt16
    private let token: String
    private var listener: NWListener?
    private var clients: [ObjectIdentifier: NWConnection] = [:]
    private var awaitingHello: [ObjectIdentifier: NWConnection] = [:]
    private enum Lifecycle {
        case running
        case closing(deadline: Task<Void, Never>)
        case closed
    }
    private var lifecycle = Lifecycle.running
    private var isRunning: Bool {
        if case .running = lifecycle { return true }
        return false
    }
    private var clientWaiters: [CheckedContinuation<Void, Never>] = []
    private var closeWaiters: [CheckedContinuation<Void, Never>] = []
    private let closeDeadline: Duration
    private let queue = DispatchQueue(label: "live-mindmap.websocket")
    private var retained: [HelperEventRetentionSlot: HelperEvent] = [:]
    private var initialEvents: [HelperEvent]? = []
    private let writeStderr: @Sendable (String) -> Void
    public nonisolated let messages: AsyncStream<String>
    private nonisolated let messageContinuation: AsyncStream<String>.Continuation

    /// `token` を Sec-WebSocket-Protocol に載せ、最初のメッセージで `{"type":"hello","token":<token>}` を送った接続だけを登録する。
    /// 空なら、どの接続も登録しない。
    public init(port: UInt16, token: String, closeDeadline: Duration) {
        self.init(port: port, token: token, closeDeadline: closeDeadline, writeStderr: { message in
            FileHandle.standardError.write(Data((message + "\n").utf8))
        })
    }

    init(port: UInt16, token: String, closeDeadline: Duration, writeStderr: @escaping @Sendable (String) -> Void) {
        requestedPort = port
        self.token = token
        self.closeDeadline = closeDeadline
        self.writeStderr = writeStderr
        (messages, messageContinuation) = AsyncStream.makeStream(of: String.self)
    }

    public var clientCount: Int { clients.count }

    public func start() async throws -> UInt16 {
        let parameters = NWParameters.tcp
        let webSocket = NWProtocolWebSocket.Options()
        let token = token
        // ブラウザの WebSocket には同一オリジンの制限が無いので、他のサイトのページからも 127.0.0.1 へつながる。
        // 断った接続でも .ready になることがあるので、登録は hello を確かめてからにする（awaitHello）
        webSocket.setClientRequestHandler(queue) { subprotocols, additionalHeaders in
            // 断るたびに診断を出すと、他のサイトのページが標準エラーを増やせるので、何も出さない
            guard WebSocketServer.acceptsHandshake(subprotocols: subprotocols, headers: additionalHeaders, token: token) else {
                return NWProtocolWebSocket.Response(status: .reject, subprotocol: nil)
            }
            return NWProtocolWebSocket.Response(status: .accept, subprotocol: token)
        }
        parameters.defaultProtocolStack.applicationProtocols.insert(webSocket, at: 0)
        guard let port = requestedPort == 0 ? NWEndpoint.Port.any : NWEndpoint.Port(rawValue: requestedPort) else {
            throw WebSocketServerError.invalidPort(requestedPort)
        }
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: port)
        let listener = try NWListener(using: parameters)
        self.listener = listener

        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return connection.cancel() }
            Task { await self.accept(connection) }
        }
        let resumed = ResumeOnce()
        return try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    guard resumed.take() else { return }
                    if let port = listener.port?.rawValue {
                        continuation.resume(returning: port)
                    } else {
                        continuation.resume(throwing: WebSocketServerError.noPort)
                    }
                case .failed(let error):
                    if resumed.take() { continuation.resume(throwing: error) }
                case .cancelled:
                    if resumed.take() { continuation.resume(throwing: CancellationError()) }
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
    }

    static func acceptsHandshake(subprotocols: [String], headers: [(name: String, value: String)], token: String) -> Bool {
        guard !token.isEmpty, !headers.contains(where: { $0.name.caseInsensitiveCompare("Origin") == .orderedSame }) else { return false }
        return subprotocols.contains { SelfPause.constantTimeEqual($0, token) }
    }

    public func send(_ event: HelperEvent) {
        guard isRunning, let text = encode(event) else { return }
        switch event.delivery(retained: retained[.screen]) {
        case .retain(let slot): retained[slot] = event
        case .bufferUntilFirstClient: initialEvents?.append(event)
        case .connectedOnly: break
        }
        for connection in clients.values {
            send(text, to: connection)
        }
    }

    private func encode(_ event: HelperEvent) -> String? {
        do {
            return try event.jsonString()
        } catch {
            writeStderr("helper event \(event.wireType): JSON にできなかったので送らない")
            return nil
        }
    }

    public func waitForClient() async {
        if !clients.isEmpty || !isRunning { return }
        await withCheckedContinuation { clientWaiters.append($0) }
    }

    private func send(_ text: String, to connection: NWConnection) {
        enqueue(Data(text.utf8), metadata: NWProtocolWebSocket.Metadata(opcode: .text), identifier: "text", to: connection)
    }

    private func sendClose(to connection: NWConnection) {
        let metadata = NWProtocolWebSocket.Metadata(opcode: .close)
        metadata.closeCode = .protocolCode(.normalClosure)
        enqueue(nil, metadata: metadata, identifier: "close", to: connection)
    }

    private func enqueue(_ content: Data?, metadata: NWProtocolWebSocket.Metadata, identifier: String, to connection: NWConnection) {
        let context = NWConnection.ContentContext(identifier: identifier, metadata: [metadata])
        let id = ObjectIdentifier(connection)
        connection.send(content: content, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] error in
            guard let self, error != nil else { return }
            Task { await self.remove(id) }
        })
    }

    private func resumeAll(_ waiters: inout [CheckedContinuation<Void, Never>]) {
        let pending = waiters
        waiters.removeAll()
        for waiter in pending { waiter.resume() }
    }

    public func stop() async {
        if isRunning { beginClosing() }
        guard case .closing = lifecycle else { return }
        await withCheckedContinuation { closeWaiters.append($0) }
    }

    private func beginClosing() {
        listener?.cancel()
        listener = nil
        initialEvents = nil
        resumeAll(&clientWaiters)
        for connection in awaitingHello.values { connection.cancel() }
        awaitingHello.removeAll()
        lifecycle = .closing(deadline: Task {
            do { try await Task.sleep(for: closeDeadline) } catch { return }
            giveUpClosing()
        })
        for connection in clients.values { sendClose(to: connection) }
        finishClosingIfDrained()
    }

    private func giveUpClosing() {
        guard case .closing = lifecycle else { return }
        writeStderr("WebSocket: \(clients.count) 件の接続から \(closeDeadline) 待っても close の返事が来なかったので、届いたか確かめずに切る")
        for id in Array(clients.keys) { remove(id) }
    }

    private func finishClosingIfDrained() {
        guard case .closing(let deadline) = lifecycle, clients.isEmpty else { return }
        deadline.cancel()
        messageContinuation.finish()
        lifecycle = .closed
        resumeAll(&closeWaiters)
    }

    private func accept(_ connection: NWConnection) {
        guard isRunning else { return connection.cancel() }
        let id = ObjectIdentifier(connection)
        connection.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                Task { await self.awaitHello(connection) }
            case .failed, .cancelled:
                Task { await self.remove(id) }
            default:
                break
            }
        }
        connection.start(queue: queue)
    }

    private func awaitHello(_ connection: NWConnection) {
        guard isRunning else { return connection.cancel() }
        let id = ObjectIdentifier(connection)
        awaitingHello[id] = connection
        let token = token
        connection.receiveMessage { [weak self] data, context, _, error in
            guard let self else { return }
            let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
            let authenticated = error == nil && metadata?.opcode == .text
                && data.flatMap { SelfPause.authenticated(String(decoding: $0, as: UTF8.self), type: "hello", token: token) } != nil
            Task { await self.finishHello(id, authenticated: authenticated) }
        }
    }

    private func finishHello(_ id: ObjectIdentifier, authenticated: Bool) {
        guard let connection = awaitingHello.removeValue(forKey: id) else { return }
        guard authenticated else { return connection.cancel() }
        register(connection)
    }

    private func register(_ connection: NWConnection) {
        guard isRunning else { return connection.cancel() }
        clients[ObjectIdentifier(connection)] = connection
        for slot in HelperEventRetentionSlot.allCases {
            if let event = retained[slot], let text = encode(event) { send(text, to: connection) }
        }
        if let events = initialEvents {
            initialEvents = nil
            for event in events {
                if let text = encode(event) { send(text, to: connection) }
            }
        }
        resumeAll(&clientWaiters)
        receiveLoop(connection)
    }

    private func receiveLoop(_ connection: NWConnection) {
        let id = ObjectIdentifier(connection)
        connection.receiveMessage { [weak self] data, context, _, error in
            guard let self else { return }
            let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
            if error != nil || metadata?.opcode == .close {
                Task { await self.remove(id) }
            } else {
                if metadata?.opcode == .text, let data { self.messageContinuation.yield(String(decoding: data, as: UTF8.self)) }
                Task { await self.continueReceiving(id) }
            }
        }
    }

    private func continueReceiving(_ id: ObjectIdentifier) {
        guard let connection = clients[id] else { return }
        receiveLoop(connection)
    }

    private func remove(_ id: ObjectIdentifier) {
        awaitingHello.removeValue(forKey: id)?.cancel()
        clients.removeValue(forKey: id)?.cancel()
        finishClosingIfDrained()
    }
}

private final class ResumeOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false

    func take() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}
