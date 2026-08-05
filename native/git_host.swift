// git_host — reads local git commit history for the Simple Jira Worklog
// extension, so the AI-suggested description can reference what was actually
// committed that day instead of guessing from the ticket title alone.
//
// Transport: browser native messaging over stdio (4-byte native-order length
// prefix + UTF-8 JSON) — identical wire format to cal_host, copied verbatim
// below rather than shared, since these are two independent single-file
// binaries with no runtime dependency on each other.
//
// Also runs standalone for testing:
//
//     ./git_host --cli '{"action":"gitLog","repoPath":"~/code/foo","date":"2026-08-05"}'
//
// Read-only by construction: every git invocation below is a read command
// (rev-parse, config, log, show). Nothing here writes to a repo.
//
// Deliberately its own binary rather than a second action bolted onto
// cal_host: EventKit access is mediated by macOS TCC permission prompts, but
// this shells out to an external process against a user-supplied path — a
// different trust boundary, so it gets its own file instead of blurring
// cal_host's. See CLAUDE.md's Layers section.

import Foundation

// MARK: - Wire types

struct Request: Decodable {
    var action: String?
    var repoPath: String?
    var date: String?         // "YYYY-MM-DD", local day
    var authorEmail: String?  // filter; nil = use the repo's own git config user.email
}

struct CommitInfo: Encodable {
    let subject: String
    let statSummary: String   // "git show --stat" body: file list + totals, trimmed
}

struct Response: Encodable {
    var ok: Bool
    var status: String        // ok | bad_request | path_not_found | not_a_repo | git_not_found | error
    var commits: [CommitInfo]?
    var repoPath: String?
    var authorEmail: String?
    var error: String?
}

// MARK: - git subprocess

let GIT_BIN = "/usr/bin/git"

struct GitResult {
    let exitCode: Int32
    let stdout: String
    let stderr: String
}

/// Every call site passes `arguments` as a real array — never a shell string —
/// so nothing here is interpretable as shell syntax, whatever the repo path or
/// commit message happen to contain.
func runGit(_ arguments: [String], cwd: String? = nil) -> GitResult {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: GIT_BIN)
    process.arguments = arguments
    if let cwd = cwd { process.currentDirectoryURL = URL(fileURLWithPath: cwd) }

    let outPipe = Pipe()
    let errPipe = Pipe()
    process.standardOutput = outPipe
    process.standardError = errPipe

    do {
        try process.run()
    } catch {
        return GitResult(exitCode: -1, stdout: "", stderr: "\(error)")
    }
    process.waitUntilExit()

    let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
    let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
    return GitResult(
        exitCode: process.terminationStatus,
        stdout: String(data: outData, encoding: .utf8) ?? "",
        stderr: String(data: errData, encoding: .utf8) ?? ""
    )
}

func expandPath(_ path: String) -> String {
    (path as NSString).expandingTildeInPath
}

// MARK: - Reading

func dayRange(_ dateString: String) -> (String, String)? {
    let fmt = DateFormatter()
    fmt.locale = Locale(identifier: "en_US_POSIX")
    fmt.dateFormat = "yyyy-MM-dd"
    guard fmt.date(from: dateString) != nil else { return nil }
    // git's --since/--until parse this format directly in the local
    // timezone; no need to round-trip through Date for the query itself.
    return ("\(dateString) 00:00:00", "\(dateString) 23:59:59")
}

func gitLog(_ req: Request) -> Response {
    guard let rawPath = req.repoPath, !rawPath.isEmpty else {
        return Response(ok: false, status: "bad_request", commits: nil, repoPath: nil,
                        authorEmail: nil, error: "repoPath is required")
    }
    let repoPath = expandPath(rawPath)

    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: repoPath, isDirectory: &isDir), isDir.boolValue else {
        return Response(ok: false, status: "path_not_found", commits: nil, repoPath: repoPath,
                        authorEmail: nil, error: "No such directory: \(repoPath)")
    }

    let treeCheck = runGit(["-C", repoPath, "rev-parse", "--is-inside-work-tree"])
    guard treeCheck.exitCode == 0, treeCheck.stdout.trimmingCharacters(in: .whitespacesAndNewlines) == "true" else {
        return Response(ok: false, status: "not_a_repo", commits: nil, repoPath: repoPath,
                        authorEmail: nil, error: "Not a git repository: \(repoPath)")
    }

    guard let dateString = req.date, let (since, until) = dayRange(dateString) else {
        return Response(ok: false, status: "bad_request", commits: nil, repoPath: repoPath,
                        authorEmail: nil, error: "date must be YYYY-MM-DD")
    }

    // Explicit authorEmail wins; otherwise ask the repo for its own configured
    // identity (falls back to --global automatically, same as any git command).
    var authorEmail = req.authorEmail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if authorEmail.isEmpty {
        let cfg = runGit(["-C", repoPath, "config", "user.email"])
        authorEmail = cfg.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard !authorEmail.isEmpty else {
        return Response(ok: false, status: "no_author", commits: nil, repoPath: repoPath,
                        authorEmail: nil, error: "No git author email configured for this repo (git config user.email)")
    }

    let logArgs = [
        "-C", repoPath, "log",
        "--author=\(authorEmail)",
        "--since=\(since)", "--until=\(until)",
        "--date-order",
        "--pretty=format:%H"
    ]
    let hashes = runGit(logArgs)
    guard hashes.exitCode == 0 else {
        return Response(ok: false, status: "error", commits: nil, repoPath: repoPath,
                        authorEmail: authorEmail, error: hashes.stderr.isEmpty ? "git log failed" : hashes.stderr)
    }

    let hashList = hashes.stdout
        .split(separator: "\n")
        .map { String($0).trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty }

    var commits: [CommitInfo] = []
    for hash in hashList {
        // %s (subject) then a blank line then the --stat body — split on the
        // first newline rather than inventing a delimiter, since a commit
        // subject can never itself contain one.
        let show = runGit(["-C", repoPath, "show", "--stat", "--format=%s", hash])
        guard show.exitCode == 0 else { continue }
        let lines = show.stdout.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
        let subject = lines.first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
        let stat = lines.count > 1 ? String(lines[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
        if !subject.isEmpty {
            commits.append(CommitInfo(subject: subject, statSummary: stat))
        }
    }

    return Response(ok: true, status: "ok", commits: commits, repoPath: repoPath,
                    authorEmail: authorEmail, error: nil)
}

/// Pure health probe: binary runs, git binary exists. Never touches a repo.
func ping() -> Response {
    let check = runGit(["--version"])
    guard check.exitCode == 0 else {
        return Response(ok: false, status: "git_not_found", commits: nil, repoPath: nil,
                        authorEmail: nil, error: "git binary not found at \(GIT_BIN)")
    }
    return Response(ok: true, status: "ok", commits: nil, repoPath: nil, authorEmail: nil, error: nil)
}

func handle(_ req: Request) -> Response {
    switch req.action ?? "gitLog" {
    case "gitLog": return gitLog(req)
    case "ping":   return ping()
    default:
        return Response(ok: false, status: "bad_request", commits: nil, repoPath: nil,
                        authorEmail: nil, error: "unknown action")
    }
}

// MARK: - Transport (identical wire format to cal_host)

func encode(_ response: Response) -> Data {
    let enc = JSONEncoder()
    enc.outputFormatting = [.withoutEscapingSlashes]
    return (try? enc.encode(response)) ?? Data(#"{"ok":false,"status":"error"}"#.utf8)
}

func readExactly(_ count: Int) -> Data? {
    var data = Data()
    while data.count < count {
        let chunk = FileHandle.standardInput.readData(ofLength: count - data.count)
        if chunk.isEmpty { return nil }
        data.append(chunk)
    }
    return data
}

func writeMessage(_ payload: Data) {
    var length = UInt32(payload.count)
    var out = Data(bytes: &length, count: 4)   // native byte order, per spec
    out.append(payload)
    FileHandle.standardOutput.write(out)
}

func runNativeMessagingLoop() {
    while true {
        guard let header = readExactly(4) else { return }   // EOF: browser closed us
        let length = header.withUnsafeBytes { $0.load(as: UInt32.self) }
        guard length > 0, length < 8 * 1024 * 1024, let body = readExactly(Int(length)) else { return }
        let req = (try? JSONDecoder().decode(Request.self, from: body)) ?? Request()
        writeMessage(encode(handle(req)))
    }
}

// MARK: - Entry

let args = CommandLine.arguments
if let i = args.firstIndex(of: "--cli") {
    let json = i + 1 < args.count ? args[i + 1] : "{}"
    let req = (try? JSONDecoder().decode(Request.self, from: Data(json.utf8))) ?? Request()
    let enc = JSONEncoder()
    enc.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    let data = (try? enc.encode(handle(req))) ?? Data()
    print(String(data: data, encoding: .utf8) ?? "{}")
} else {
    runNativeMessagingLoop()
}
