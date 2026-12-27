import Foundation

/// What every failure in this layer is turned into before it reaches the host.
protocol HelperError {
    var wire: WireError { get }
}

extension WireError: HelperError {
    var wire: WireError { self }
}

extension ActionJournal.Failure: HelperError {
    var wire: WireError {
        switch self {
        case .cannotOpen(let path): return .internalError("The action journal at \(path) could not be opened; no action can run without it.")
        case .cannotWrite(let path): return .internalError("The action journal at \(path) could not be written; the action did not run.")
        case .cannotRewrite(let path): return .internalError("The action journal at \(path) could not be compacted.")
        }
    }
}

/// A line on standard error: the only place the helper talks when nobody is connected.
func log(_ message: String) {
    FileHandle.standardError.write(Data("[yuki-computer-use] \(message)\n".utf8))
}

func errnoMessage() -> String {
    String(cString: strerror(errno))
}
