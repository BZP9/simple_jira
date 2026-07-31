// cal_host — reads macOS Calendar meetings for the Simple Jira Worklog extension.
//
// Transport: browser native messaging over stdio (4-byte native-order length
// prefix + UTF-8 JSON). Also runs standalone for testing:
//
//     ./cal_host --cli '{"action":"getEvents","date":"2026-07-29"}'
//
// Read-only by construction: no EventKit save/remove calls exist in this file.

import EventKit
import Foundation

// MARK: - Wire types

struct Request: Decodable {
    var action: String?
    var date: String?           // "YYYY-MM-DD", local day
    var timeZone: String?       // IANA id; defaults to system zone
    var calendars: [String]?    // allowlist of calendar titles; nil = all
    var includeTentative: Bool? // default true
}

struct Meeting: Encodable {
    let subject: String
    let startLocal: String      // "HH:MM"
    let endLocal: String        // "HH:MM"
    let showAs: String          // busy | tentative | free | oof | unknown
    let calendar: String
    let uid: String             // stable per occurrence, for dedup
    let untitled: Bool
}

struct CalendarInfo: Encodable {
    let title: String
    let identifier: String
    let source: String
    let color: String?
}

struct Response: Encodable {
    var ok: Bool
    var status: String          // ok | not_determined | denied | write_only | restricted | unsupported_os | bad_request | error
    var events: [Meeting]?
    var calendars: [CalendarInfo]?
    var error: String?
    var app: String?            // host app that owns the TCC grant
    var bundleId: String?
    var macos: String?
    var reset: String?          // exact recovery command, computed not guessed
}

// MARK: - Environment

/// The TCC grant belongs to whatever app spawned this process, not to this
/// binary and not to the terminal. Report that app so the UI can name it.
func hostApp() -> (name: String, bundleId: String) {
    var pid = getppid()
    // Walk up until we find a process with a bundle id (browser), max 6 hops.
    for _ in 0..<6 {
        if pid <= 1 { break }
        if let app = NSRunningApplicationLike(pid: pid) { return app }
        pid = parentPid(of: pid) ?? 0
    }
    return ("this application", "")
}

func NSRunningApplicationLike(pid: pid_t) -> (name: String, bundleId: String)? {
    // Avoid AppKit (this is a CLI); ask launch services indirectly via the
    // process's bundle path when it has one.
    var pathBuf = [CChar](repeating: 0, count: 4 * 1024)
    guard proc_pidpath(pid, &pathBuf, UInt32(pathBuf.count)) > 0 else { return nil }
    let exePath = String(cString: pathBuf)
    guard let range = exePath.range(of: ".app/Contents/MacOS/") else { return nil }
    let appPath = String(exePath[..<range.lowerBound]) + ".app"
    let plistPath = appPath + "/Contents/Info.plist"
    guard let dict = NSDictionary(contentsOfFile: plistPath),
          let bundleId = dict["CFBundleIdentifier"] as? String else { return nil }
    let name = (dict["CFBundleName"] as? String)
        ?? URL(fileURLWithPath: appPath).deletingPathExtension().lastPathComponent
    return (name, bundleId)
}

func parentPid(of pid: pid_t) -> pid_t? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
    return info.kp_eproc.e_ppid
}

func osVersionString() -> String {
    let v = ProcessInfo.processInfo.operatingSystemVersion
    return "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
}

// MARK: - Access

/// Maps EKAuthorizationStatus to our wire status. `write_only` is called out
/// separately because it is the trap: reading needs full access, "Add Only"
/// records write-only, and macOS then never prompts again.
func accessStatus() -> String {
    switch EKEventStore.authorizationStatus(for: .event) {
    case .notDetermined: return "not_determined"
    case .restricted:    return "restricted"
    case .denied:        return "denied"
    case .fullAccess:    return "ok"
    case .writeOnly:     return "write_only"
    case .authorized:    return "ok"
    @unknown default:    return "denied"
    }
}

func requestAccess(_ store: EKEventStore) -> Bool {
    let sem = DispatchSemaphore(value: 0)
    var granted = false
    let handler: (Bool, Error?) -> Void = { ok, _ in granted = ok; sem.signal() }
    if #available(macOS 14.0, *) {
        store.requestFullAccessToEvents(completion: handler)
    } else {
        store.requestAccess(to: .event, completion: handler)
    }
    _ = sem.wait(timeout: .now() + 60)
    return granted
}

func accessFailure(_ status: String) -> Response {
    let app = hostApp()
    let reset = app.bundleId.isEmpty
        ? "tccutil reset Calendar"
        : "tccutil reset Calendar \(app.bundleId)"
    let message: String
    switch status {
    case "write_only":
        message = "\(app.name) has add-only calendar access; reading meetings needs Full Access."
    case "denied":
        message = "\(app.name) was denied calendar access."
    case "restricted":
        message = "Calendar access is restricted by policy on this Mac."
    default:
        message = "\(app.name) has no calendar access yet."
    }
    return Response(ok: false, status: status, events: nil, calendars: nil,
                    error: message, app: app.name, bundleId: app.bundleId,
                    macos: osVersionString(), reset: reset)
}

// MARK: - Reading

func dayBounds(_ dateString: String, _ tz: TimeZone) -> (Date, Date)? {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = tz
    let fmt = DateFormatter()
    fmt.calendar = cal
    fmt.timeZone = tz
    fmt.locale = Locale(identifier: "en_US_POSIX")
    fmt.dateFormat = "yyyy-MM-dd"
    guard let start = fmt.date(from: dateString),
          let end = cal.date(byAdding: .day, value: 1, to: start) else { return nil }
    return (start, end)
}

func showAsString(_ availability: EKEventAvailability) -> String {
    switch availability {
    case .busy:        return "busy"
    case .free:        return "free"
    case .tentative:   return "tentative"
    case .unavailable: return "oof"
    case .notSupported: return "unknown"
    @unknown default:  return "unknown"
    }
}

/// True when the current user declined this event.
func selfDeclined(_ event: EKEvent) -> Bool {
    guard let attendees = event.attendees else { return false }
    for a in attendees where a.isCurrentUser {
        if a.participantStatus == .declined { return true }
    }
    return false
}

func getEvents(_ req: Request) -> Response {
    let store = EKEventStore()
    var status = accessStatus()
    if status == "not_determined" {
        _ = requestAccess(store)
        status = accessStatus()
    }
    guard status == "ok" else { return accessFailure(status) }

    let tz = req.timeZone.flatMap(TimeZone.init(identifier:)) ?? TimeZone.current
    guard let dateString = req.date, let (start, end) = dayBounds(dateString, tz) else {
        return Response(ok: false, status: "bad_request", events: nil, calendars: nil,
                        error: "date must be YYYY-MM-DD", app: nil, bundleId: nil,
                        macos: nil, reset: nil)
    }

    // Title allowlist. nil/empty means every calendar.
    let allow = Set(req.calendars ?? [])
    let allCalendars = store.calendars(for: .event)
    let selected = allow.isEmpty ? allCalendars : allCalendars.filter { allow.contains($0.title) }
    if selected.isEmpty {
        return Response(ok: true, status: "ok", events: [], calendars: nil, error: nil,
                        app: nil, bundleId: nil, macos: nil, reset: nil)
    }

    let includeTentative = req.includeTentative ?? true
    let pred = store.predicateForEvents(withStart: start, end: end, calendars: selected)

    let hm = DateFormatter()
    hm.timeZone = tz
    hm.locale = Locale(identifier: "en_US_POSIX")
    hm.dateFormat = "HH:mm"

    let meetings: [Meeting] = store.events(matching: pred)
        .filter { ev in
            if ev.isAllDay { return false }
            if ev.status == .canceled { return false }
            if ev.availability == .free { return false }
            if !includeTentative && ev.availability == .tentative { return false }
            if selfDeclined(ev) { return false }
            return ev.endDate > ev.startDate
        }
        .sorted { $0.startDate < $1.startDate }
        .map { ev in
            let title = (ev.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            // Occurrence-stable id: series id alone repeats across every weekly
            // instance, so pin it to this occurrence's start.
            let base = ev.eventIdentifier ?? ev.calendarItemIdentifier
            let uid = "\(base)@\(Int(ev.occurrenceDate?.timeIntervalSince1970 ?? ev.startDate.timeIntervalSince1970))"
            return Meeting(
                subject: String(title.prefix(200)),
                startLocal: hm.string(from: ev.startDate),
                endLocal: hm.string(from: ev.endDate),
                showAs: showAsString(ev.availability),
                calendar: ev.calendar.title,
                uid: uid,
                untitled: title.isEmpty
            )
        }

    return Response(ok: true, status: "ok", events: meetings, calendars: nil, error: nil,
                    app: nil, bundleId: nil, macos: nil, reset: nil)
}

func listCalendars() -> Response {
    let store = EKEventStore()
    var status = accessStatus()
    if status == "not_determined" {
        _ = requestAccess(store)
        status = accessStatus()
    }
    guard status == "ok" else { return accessFailure(status) }

    let infos = store.calendars(for: .event)
        .sorted { $0.title.localizedCompare($1.title) == .orderedAscending }
        .map { cal -> CalendarInfo in
            var hex: String? = nil
            if let cg = cal.cgColor, let comps = cg.components, comps.count >= 3 {
                hex = String(format: "#%02X%02X%02X",
                             Int(comps[0] * 255), Int(comps[1] * 255), Int(comps[2] * 255))
            }
            return CalendarInfo(title: cal.title,
                                identifier: cal.calendarIdentifier,
                                source: cal.source?.title ?? "",
                                color: hex)
        }

    return Response(ok: true, status: "ok", events: nil, calendars: infos, error: nil,
                    app: nil, bundleId: nil, macos: nil, reset: nil)
}

/// Pure status probe — deliberately never prompts, so a UI can render access
/// state without throwing a system dialog at the user unasked. Use
/// `requestAccess` for the deliberate "grant this" action.
func ping() -> Response {
    let app = hostApp()
    return Response(ok: true, status: accessStatus(), events: nil, calendars: nil,
                    error: nil, app: app.name, bundleId: app.bundleId,
                    macos: osVersionString(), reset: nil)
}

/// Explicitly asks for calendar access, raising the macOS prompt when the state
/// is still undetermined. Returns the resulting state either way; an already
/// answered state (denied / write_only) cannot re-prompt and comes back with the
/// recovery command instead.
func requestAccessAction() -> Response {
    let store = EKEventStore()
    if accessStatus() == "not_determined" {
        _ = requestAccess(store)
    }
    let status = accessStatus()
    guard status == "ok" else { return accessFailure(status) }
    let app = hostApp()
    return Response(ok: true, status: "ok", events: nil, calendars: nil, error: nil,
                    app: app.name, bundleId: app.bundleId,
                    macos: osVersionString(), reset: nil)
}

func handle(_ req: Request) -> Response {
    switch req.action ?? "getEvents" {
    case "getEvents":     return getEvents(req)
    case "listCalendars": return listCalendars()
    case "ping":          return ping()
    case "requestAccess": return requestAccessAction()
    default:
        return Response(ok: false, status: "bad_request", events: nil, calendars: nil,
                        error: "unknown action", app: nil, bundleId: nil,
                        macos: nil, reset: nil)
    }
}

// MARK: - Transport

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
