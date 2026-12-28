import Foundation

/// The Unix socket the host talks to: one listener, as many connections as the host opens, each
/// read on its own queue so nothing waits on the main thread.
///
/// A connection starts with the auth line. A wrong token is answered and the connection is
/// dropped. After that every line is a request handed to `handler`, and its reply goes back on
/// the same connection. The host sends one request at a time per connection; connections are
/// independent and served concurrently.
final class Server {
    struct Reply {
        let message: OutgoingMessage
        /// The reply is the last thing the helper does before it exits.
        let shutsDown: Bool
    }

    enum Failure: Error, HelperError {
        case socket(String)

        var wire: WireError {
            switch self {
            case .socket(let message): return .internalError("The socket failed: \(message)")
            }
        }
    }

    typealias Handler = (_ id: String, _ method: String, _ params: JSONValue?) -> Reply

    /// How long a connection may sit before it authenticates.
    private static let authTimeout: TimeInterval = 10
    private static let chunkSize = 64 * 1024

    private let token: String
    private let handler: Handler
    private let onActivity: () -> Void
    private var listenFd: Int32 = -1
    private var socketPath: String?
    private let lock = NSLock()
    private var connections: [ObjectIdentifier: Connection] = [:]
    private var stopped = false
    /// Called once the reply to `shutdown` has been written; the process does not outlive it.
    var onShutdown: (() -> Void)?
    private let acceptQueue = DispatchQueue(label: "dev.yuki.computer-use.accept")
    private let workQueue = DispatchQueue(label: "dev.yuki.computer-use.work", attributes: .concurrent)

    init(token: String, handler: @escaping Handler, onActivity: @escaping () -> Void) {
        self.token = token
        self.handler = handler
        self.onActivity = onActivity
    }

    /// Creates the socket's directory, clears a stale socket at the path, binds and listens.
    ///
    /// The directory is 0700 and the socket 0600: the token inside is the second lock, and both
    /// are needed for a process on this Mac to reach the helper at all.
    func serve(on socketPath: String) throws {
        let directory = (socketPath as NSString).deletingLastPathComponent
        try FileManager.default.createDirectory(
            atPath: directory, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        guard chmod(directory, 0o700) == 0 else { throw Failure.socket("chmod \(directory): \(errnoMessage())") }
        // Whatever is at the path is a socket of a helper that is gone, or a stray file; either
        // way bind needs the path free. It is only removed when it is a socket, never a file a
        // person put there.
        if let attributes = try? FileManager.default.attributesOfItem(atPath: socketPath) {
            let isSocket = (attributes[.type] as? FileAttributeType) == FileAttributeType.typeSocket
            if isSocket { unlink(socketPath) }
        }

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure.socket("socket(): \(errnoMessage())") }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8)
        guard pathBytes.count < MemoryLayout.size(ofValue: address.sun_path) else {
            close(fd)
            throw Failure.socket("path too long for a Unix socket: \(socketPath)")
        }
        withUnsafeMutablePointer(to: &address.sun_path) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: pathBytes.count + 1) { bytes in
                for (index, byte) in pathBytes.enumerated() { bytes[index] = CChar(bitPattern: byte) }
                bytes[pathBytes.count] = 0
            }
        }
        let bound = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockaddrPointer in
                bind(fd, sockaddrPointer, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bound == 0 else {
            let message = errnoMessage()
            close(fd)
            throw Failure.socket("bind(\(socketPath)): \(message)")
        }
        guard chmod(socketPath, 0o600) == 0, listen(fd, 8) == 0 else {
            let message = errnoMessage()
            close(fd)
            throw Failure.socket("listen(\(socketPath)): \(message)")
        }
        listenFd = fd
        self.socketPath = socketPath
    }

    /// Starts accepting connections on a background queue.
    func start() {
        acceptQueue.async { [weak self] in self?.acceptLoop() }
    }

    /// Closes the listener and removes the socket file; open connections end with the process.
    func stop() {
        lock.lock()
        stopped = true
        let fd = listenFd
        listenFd = -1
        let path = socketPath
        lock.unlock()
        if fd >= 0 { close(fd) }
        if let path { unlink(path) }
    }

    /// Sends a notification to every authenticated connection.
    func broadcast(_ message: OutgoingMessage) {
        guard let data = try? message.encoded() else { return }
        lock.lock()
        let targets = connections.values.filter(\.authenticated)
        lock.unlock()
        for connection in targets { connection.queue(data) }
    }

    // MARK: - Connections

    private func acceptLoop() {
        while true {
            lock.lock()
            let fd = listenFd
            lock.unlock()
            if fd < 0 { return }
            var address = sockaddr_un()
            var length = socklen_t(MemoryLayout<sockaddr_un>.size)
            let accepted = withUnsafeMutablePointer(to: &address) { pointer in
                pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockaddrPointer in
                    accept(fd, sockaddrPointer, &length)
                }
            }
            if accepted < 0 {
                if errno == EINTR { continue }
                lock.lock()
                let wasStopped = stopped
                lock.unlock()
                if !wasStopped { log("accept() failed: \(errnoMessage())") }
                return
            }
            let connection = Connection(fd: accepted)
            lock.lock()
            connections[ObjectIdentifier(connection)] = connection
            lock.unlock()
            workQueue.async { [weak self] in self?.serveConnection(connection) }
        }
    }

    private func serveConnection(_ connection: Connection) {
        defer {
            lock.lock()
            connections[ObjectIdentifier(connection)] = nil
            lock.unlock()
            // Last: what was queued for this connection (the reply to its last request, a
            // notification) is written before its descriptor goes.
            connection.closeAfterWriting()
        }
        setReceiveTimeout(connection.fd, Server.authTimeout)
        var framer = LineFramer()
        var chunk = [UInt8](repeating: 0, count: Server.chunkSize)

        while true {
            let count = chunk.withUnsafeMutableBytes { raw in
                recv(connection.fd, raw.baseAddress, Server.chunkSize, 0)
            }
            if count == 0 { return }
            if count < 0 {
                if errno == EINTR { continue }
                // A connection that never authenticated in time, a reset, or a closed peer.
                return
            }
            onActivity()
            let lines: [Data]
            do {
                lines = try framer.append(Data(chunk[0..<count]))
            } catch {
                // Over the limit: the rest of that line is swallowed and the connection ends.
                if connection.authenticated {
                    let failure = WireError(code: .internal, message: "A line exceeded the 8 MiB limit.")
                    connection.writeNow(encoded(.failure(id: "", error: failure)))
                }
                return
            }
            for line in lines {
                if !connection.authenticated {
                    guard authenticate(line, on: connection) else { return }
                    continue
                }
                if dispatch(line, on: connection) {
                    onShutdown?()
                    return
                }
            }
        }
    }

    /// Handles one request line and writes its reply. True when the reply was to `shutdown`.
    private func dispatch(_ line: Data, on connection: Connection) -> Bool {
        let request: IncomingMessage
        do {
            request = try IncomingMessage.decode(line)
        } catch let error as WireError {
            connection.writeNow(encoded(.failure(id: IncomingMessage.peekId(line) ?? "", error: error)))
            return false
        } catch {
            let error = WireError.internalError("The line could not be read.")
            connection.writeNow(encoded(.failure(id: IncomingMessage.peekId(line) ?? "", error: error)))
            return false
        }
        guard case .request(let id, let method, let params) = request else {
            // A second auth line is a protocol mistake: answered, and the connection stays.
            connection.writeNow(encoded(.failure(id: "", error: .invalidArgs("already authenticated"))))
            return false
        }
        let reply = handler(id, method, params)
        let data = encoded(reply.message)
        if reply.shutsDown {
            // Written before the process exits, so the reply reaches the host.
            connection.writeNow(data)
        } else {
            connection.queue(data)
        }
        return reply.shutsDown
    }

    /// True when the first line carried the token; the answer is written either way.
    private func authenticate(_ line: Data, on connection: Connection) -> Bool {
        let incoming = try? IncomingMessage.decode(line)
        guard case .auth(let supplied)? = incoming, Self.equal(supplied, token) else {
            connection.writeNow(encoded(.unauthorized(
                message: "The token is wrong, or the first line was not the auth line."
            )))
            return false
        }
        lock.lock()
        connection.authenticated = true
        lock.unlock()
        setReceiveTimeout(connection.fd, 0)
        connection.writeNow(encoded(.ready))
        return true
    }

    /// Compared without stopping at the first difference, so time says nothing about the token.
    private static func equal(_ lhs: String, _ rhs: String) -> Bool {
        guard lhs.utf8.count == rhs.utf8.count else { return false }
        var difference: UInt8 = 0
        for (a, b) in zip(lhs.utf8, rhs.utf8) { difference |= a ^ b }
        return difference == 0
    }

    private func encoded(_ message: OutgoingMessage) -> Data {
        (try? message.encoded()) ?? Data("{\"id\":\"\",\"ok\":false,\"error\":{\"code\":\"internal\",\"message\":\"The reply could not be encoded.\"}}".utf8)
    }

    private func setReceiveTimeout(_ fd: Int32, _ seconds: TimeInterval) {
        var timeout = timeval()
        timeout.tv_sec = Int(seconds)
        timeout.tv_usec = suseconds_t((seconds - Double(Int(seconds))) * 1_000_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    }

    /// One connection's file descriptor and its outgoing queue.
    private final class Connection {
        let fd: Int32
        private let writeQueue = DispatchQueue(label: "dev.yuki.computer-use.write")
        private let writeLock = NSLock()
        private var closed = false
        var authenticated = false

        init(fd: Int32) {
            self.fd = fd
        }

        /// Queues a line to be written; safe from any queue.
        func queue(_ data: Data) {
            writeQueue.async { [self] in self.writeLocked(data) }
        }

        /// Writes a line before returning, for the replies that end the connection.
        func writeNow(_ data: Data) {
            writeLock.lock()
            defer { writeLock.unlock() }
            writeLocked(data)
        }

        /// Marks the connection closed and releases its descriptor; later writes are dropped.
        func shutDown() {
            writeLock.lock()
            closed = true
            writeLock.unlock()
            close(fd)
        }

        /// Closes the connection after everything already queued on it has been written. It runs
        /// on the queue that writes, so a reply queued a moment ago is not cut off by the close
        /// when the peer's end of the connection ends right after its request.
        func closeAfterWriting() {
            writeQueue.async { [self] in shutDown() }
        }

        /// The whole line in one `send`, so a request's reply is never interleaved with a
        /// notification's; a line fits the socket buffer many times over.
        private func writeLocked(_ data: Data) {
            guard !closed, !data.isEmpty else { return }
            var line = data
            line.append(0x0A)
            line.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { return }
                var done = 0
                while done < raw.count {
                    let n = send(fd, base.advanced(by: done), raw.count - done, 0)
                    if n <= 0 {
                        if n < 0 && errno == EINTR { continue }
                        closed = true
                        return
                    }
                    done += n
                }
            }
        }
    }
}
