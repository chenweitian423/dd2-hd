import Darwin
import Foundation

/// Minimal loopback-only static HTTP/1.1 server for the bundled web engine.
///
/// Serves `http://127.0.0.1:<port>/index.html` plus `jsnes.min.js`, `engine.js`, `style.css`
/// and `rom/dd2.nes` from the app bundle's `web/` folder. A real HTTP origin keeps `localStorage`,
/// `fetch()`, the CSP and WebAudio behaving exactly like they do in a browser.
/// One connection per request (`Connection: close`), which is all WKWebView needs.
final class LocalHTTPServer {

    enum ServerError: Error {
        case socketFailed(Int32)
        case bindFailed(Int32)
        case listenFailed(Int32)
    }

    private static let contentSecurityPolicy =
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:"

    private static let mimeTypes: [String: String] = [
        "html": "text/html; charset=utf-8",
        "js": "text/javascript; charset=utf-8",
        "css": "text/css; charset=utf-8",
        "json": "application/json; charset=utf-8",
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "svg": "image/svg+xml",
        "ico": "image/x-icon",
        "txt": "text/plain; charset=utf-8",
        "nes": "application/octet-stream",
        "wav": "audio/wav",
        "mp3": "audio/mpeg",
        "ogg": "audio/ogg"
    ]

    private let webRoot: URL
    private let queue = DispatchQueue(label: "com.dd2hd.http", qos: .userInitiated, attributes: .concurrent)
    private let stateLock = NSLock()
    private var listenFD: Int32 = -1
    private var boundPort: UInt16 = 0
    private var running = false

    init(webRoot: URL) {
        self.webRoot = webRoot
    }

    deinit {
        stop()
    }

    /// Starts listening on 127.0.0.1. Prefers `preferredPort` so that the page origin (and with it
    /// `localStorage` settings / save states) stays stable across launches.
    func start(preferredPort: UInt16 = 0) throws -> UInt16 {
        signal(SIGPIPE, SIG_IGN)
        if preferredPort != 0, let port = try? bindAndListen(port: preferredPort) {
            return port
        }
        return try bindAndListen(port: 0)
    }

    func stop() {
        stateLock.lock()
        let fd = listenFD
        let wasRunning = running
        listenFD = -1
        running = false
        stateLock.unlock()
        if wasRunning, fd >= 0 {
            shutdown(fd, SHUT_RDWR)
            close(fd)
        }
    }

    private var isRunning: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return running
    }

    private func bindAndListen(port requestedPort: UInt16) throws -> UInt16 {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw ServerError.socketFailed(errno) }

        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = requestedPort.bigEndian
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindResult = withUnsafePointer(to: &address) { pointer -> Int32 in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { rebound in
                bind(fd, rebound, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0 else {
            let code = errno
            close(fd)
            throw ServerError.bindFailed(code)
        }
        guard listen(fd, 32) == 0 else {
            let code = errno
            close(fd)
            throw ServerError.listenFailed(code)
        }

        var bound = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameResult = withUnsafeMutablePointer(to: &bound) { pointer -> Int32 in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { rebound in
                getsockname(fd, rebound, &length)
            }
        }
        guard nameResult == 0 else {
            let code = errno
            close(fd)
            throw ServerError.bindFailed(code)
        }

        stateLock.lock()
        listenFD = fd
        boundPort = UInt16(bigEndian: bound.sin_port)
        running = true
        let port = boundPort
        stateLock.unlock()

        queue.async { [weak self] in
            self?.acceptLoop(fd: fd)
        }
        return port
    }

    private func acceptLoop(fd: Int32) {
        while isRunning {
            var clientAddress = sockaddr_in()
            var clientLength = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddress) { pointer -> Int32 in
                pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { rebound in
                    accept(fd, rebound, &clientLength)
                }
            }
            if clientFD < 0 {
                if errno == EINTR { continue }
                if !isRunning { break }
                usleep(10_000)
                continue
            }
            queue.async { [weak self] in
                self?.handleConnection(fd: clientFD)
            }
        }
    }

    // MARK: - Request handling

    private func handleConnection(fd: Int32) {
        defer { close(fd) }
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))

        guard let head = readRequestHead(fd: fd) else {
            respondStatus(fd: fd, status: "400 Bad Request")
            return
        }
        guard let requestLine = head.components(separatedBy: "\r\n").first else {
            respondStatus(fd: fd, status: "400 Bad Request")
            return
        }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 3 else {
            respondStatus(fd: fd, status: "400 Bad Request")
            return
        }
        let method = String(parts[0]).uppercased()
        guard method == "GET" || method == "HEAD" else {
            respondStatus(fd: fd, status: "405 Method Not Allowed")
            return
        }

        var path = String(parts[1])
        if let questionMark = path.firstIndex(of: "?") {
            path = String(path[..<questionMark])
        }
        path = path.removingPercentEncoding ?? path
        route(fd: fd, path: path, headOnly: method == "HEAD")
    }

    private func readRequestHead(fd: Int32) -> String? {
        let marker = Data("\r\n\r\n".utf8)
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while data.count < 32_768 {
            let received = recv(fd, &buffer, buffer.count, 0)
            if received <= 0 { break }
            data.append(contentsOf: buffer[0..<received])
            if data.range(of: marker) != nil { break }
        }
        guard let range = data.range(of: marker) else { return nil }
        return String(data: data.subdata(in: 0..<range.lowerBound), encoding: .utf8)
    }

    private func route(fd: Int32, path: String, headOnly: Bool) {
        let relative: String
        if path == "/" {
            relative = "index.html"
        } else {
            relative = String(path.dropFirst())
        }
        guard !relative.isEmpty,
              !relative.contains(".."),
              !relative.hasPrefix("/"),
              !relative.contains("\\") else {
            respond(fd: fd, status: "404 Not Found", contentType: "text/plain; charset=utf-8", extraHeaders: "", body: Data("not found".utf8), headOnly: headOnly)
            return
        }
        let fileURL = webRoot.appendingPathComponent(relative)
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDirectory), !isDirectory.boolValue else {
            respond(fd: fd, status: "404 Not Found", contentType: "text/plain; charset=utf-8", extraHeaders: "", body: Data("not found".utf8), headOnly: headOnly)
            return
        }
        let ext = fileURL.pathExtension.lowercased()
        let contentType = Self.mimeTypes[ext] ?? "application/octet-stream"
        var extra = "Cache-Control: no-cache\r\n"
        if ext == "html" {
            extra += "Content-Security-Policy: \(Self.contentSecurityPolicy)\r\n"
        }
        sendFile(fd: fd, fileURL: fileURL, contentType: contentType, extraHeaders: extra, headOnly: headOnly)
    }

    // MARK: - Responses

    private func respondStatus(fd: Int32, status: String) {
        respond(fd: fd, status: status, contentType: "text/plain; charset=utf-8", extraHeaders: "", body: Data(), headOnly: false)
    }

    private func respond(fd: Int32, status: String, contentType: String, extraHeaders: String, body: Data, headOnly: Bool) {
        let header = "HTTP/1.1 \(status)\r\n" +
            "Content-Type: \(contentType)\r\n" +
            "Content-Length: \(body.count)\r\n" +
            extraHeaders +
            "Connection: close\r\n\r\n"
        writeAll(fd: fd, data: Data(header.utf8))
        if !headOnly, !body.isEmpty {
            writeAll(fd: fd, data: body)
        }
    }

    private func sendFile(fd: Int32, fileURL: URL, contentType: String, extraHeaders: String, headOnly: Bool) {
        guard let handle = try? FileHandle(forReadingFrom: fileURL) else {
            respondStatus(fd: fd, status: "404 Not Found")
            return
        }
        defer { try? handle.close() }
        let size: UInt64
        do {
            size = try handle.seekToEnd()
            try handle.seek(toOffset: 0)
        } catch {
            respondStatus(fd: fd, status: "500 Internal Server Error")
            return
        }
        let header = "HTTP/1.1 200 OK\r\n" +
            "Content-Type: \(contentType)\r\n" +
            "Content-Length: \(size)\r\n" +
            extraHeaders +
            "Connection: close\r\n\r\n"
        writeAll(fd: fd, data: Data(header.utf8))
        if headOnly { return }
        while true {
            let chunk: Data?
            do {
                chunk = try handle.read(upToCount: 262_144)
            } catch {
                break
            }
            guard let data = chunk, !data.isEmpty else { break }
            writeAll(fd: fd, data: data)
        }
    }

    private func writeAll(fd: Int32, data: Data) {
        data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            guard let base = raw.bindMemory(to: UInt8.self).baseAddress, raw.count > 0 else { return }
            var sent = 0
            while sent < raw.count {
                let written = send(fd, base + sent, raw.count - sent, 0)
                if written <= 0 {
                    if errno == EINTR { continue }
                    break
                }
                sent += written
            }
        }
    }
}
