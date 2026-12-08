import AppKit
import ApplicationServices
import Foundation

private let clock = ContinuousClock()
private let packageIDs = ["dev.example.mivark.release-smoke07", "dev.example.mivark.performance08"]
private let pollMs = 10
private let commandTimeout = 15.0
private let shellButton = "打开文件 Markdown、JSON、代码、配置、日志、PDF 和图片 ⌘ O"

struct ProbeError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

func milliseconds(since start: ContinuousClock.Instant) -> Double {
    let elapsed = start.duration(to: clock.now).components
    return (Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15)
}

func waitFor<T>(_ name: String, timeout: Double = commandTimeout, _ check: () -> T?) throws -> T {
    let start = clock.now
    repeat {
        if let result = check() { return result }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: Double(pollMs) / 1000))
    } while milliseconds(since: start) < timeout * 1000
    throw ProbeError("Waited \(timeout)s for \(name)")
}

func ax<T>(_ item: AXUIElement, _ key: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(item, key as CFString, &value) == .success else { return nil }
    return value as? T
}

func children(_ item: AXUIElement) -> [AXUIElement] {
    ax(item, "AXChildren") ?? []
}

func find(_ item: AXUIElement, depth: Int = 12, _ matches: (AXUIElement) -> Bool) -> AXUIElement? {
    if matches(item) { return item }
    guard depth > 0 else { return nil }
    for child in children(item) {
        if let result = find(child, depth: depth - 1, matches) { return result }
    }
    return nil
}

func named(_ item: AXUIElement, _ name: String, role: String) -> Bool {
    let itemRole: String? = ax(item, "AXRole")
    guard itemRole == role else { return false }
    let label: String? = ax(item, "AXTitle")
    if label == name { return true }
    let description: String? = ax(item, "AXDescription")
    return description == name
}

func frame(_ item: AXUIElement) -> CGRect? {
    guard let position: CFTypeRef = ax(item, "AXPosition"), CFGetTypeID(position) == AXValueGetTypeID(),
          let size: CFTypeRef = ax(item, "AXSize"), CFGetTypeID(size) == AXValueGetTypeID()
    else { return nil }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
          AXValueGetValue(size as! AXValue, .cgSize, &dimensions),
          dimensions.width > 0, dimensions.height > 0
    else { return nil }
    return CGRect(origin: point, size: dimensions)
}

func press(_ item: AXUIElement, _ name: String) throws {
    let result = AXUIElementPerformAction(item, kAXPressAction as CFString)
    guard result == .success else { throw ProbeError("\(name): AXPress returned \(result.rawValue)") }
}

func writeRecord(_ record: [String: Any]) throws {
    var result = record
    result["timestamp"] = ISO8601DateFormatter().string(from: Date())
    var bytes = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys, .withoutEscapingSlashes])
    bytes.append(10)
    try FileHandle.standardOutput.write(contentsOf: bytes)
}

func processMemory(_ pid: pid_t) -> [String: Any]? {
    var info = rusage_info_v4()
    let result = withUnsafeMutablePointer(to: &info) { pointer in
        pointer.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) {
            proc_pid_rusage(pid, RUSAGE_INFO_V4, $0)
        }
    }
    guard result == 0 else { return nil }
    return ["pid": pid, "rssBytes": info.ri_resident_size, "physicalFootprintBytes": info.ri_phys_footprint]
}

func webKitProcesses() -> [pid_t: String] {
    let ps = Process()
    let pipe = Pipe()
    ps.executableURL = URL(fileURLWithPath: "/bin/ps")
    ps.arguments = ["-axo", "pid=,comm="]
    ps.standardOutput = pipe
    guard (try? ps.run()) != nil else { return [:] }
    let output = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    ps.waitUntilExit()
    return Dictionary(uniqueKeysWithValues: output.split(separator: "\n").compactMap { line in
        let fields = line.split(separator: " ", maxSplits: 1)
        guard fields.count == 2, let pid = pid_t(fields[0]),
              fields[1].hasPrefix("/System/Library/Frameworks/WebKit.framework/"),
              let name = fields[1].split(separator: "/").last
        else { return nil }
        return (pid, String(name))
    })
}

final class Mivark {
    let app: URL
    let fixtures: URL
    let process: Process
    let accessibility: AXUIElement
    let start: ContinuousClock.Instant
    private let existingWebKit: Set<pid_t>
    private var editorWindow: AXUIElement?

    init(app: URL, fixtures: URL, home: URL) throws {
        self.app = app
        self.fixtures = fixtures
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        self.existingWebKit = Set(webKitProcesses().keys)
        let process = Process()
        process.executableURL = app.appendingPathComponent("Contents/MacOS/mivark")
        var env = ProcessInfo.processInfo.environment
        env["HOME"] = home.path
        env["CFFIXED_USER_HOME"] = home.path
        process.environment = env
        process.standardOutput = FileHandle.standardError
        process.standardError = FileHandle.standardError
        self.start = clock.now
        try process.run()
        self.process = process
        self.accessibility = AXUIElementCreateApplication(process.processIdentifier)
        AXUIElementSetMessagingTimeout(accessibility, 0.12)
    }

    deinit {
        if process.isRunning { process.terminate() }
    }

    var pid: pid_t { process.processIdentifier }

    func stop() throws {
        if process.isRunning { process.terminate() }
        let _: Bool = try waitFor("Mivark process exit") { self.process.isRunning ? nil : true }
    }

    func webArea() -> AXUIElement? {
        if let window = editorWindow, let area = find(window, depth: 5, {
            let role: String? = ax($0, "AXRole")
            return role == "AXWebArea"
        }) { return area }
        let windows: [AXUIElement] = ax(accessibility, "AXWindows") ?? []
        editorWindow = windows.first
        guard let editorWindow else { return nil }
        return find(editorWindow, depth: 5) {
            let role: String? = ax($0, "AXRole")
            return role == "AXWebArea"
        }
    }

    func button(_ name: String, role: String = "AXButton") -> AXUIElement? {
        guard let area = webArea() else { return nil }
        return find(area) { named($0, name, role: role) }
    }

    func ready() throws -> Double {
        _ = try waitFor("foreground welcome Open File button", timeout: 15) {
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == self.pid else {
                NSRunningApplication(processIdentifier: self.pid)?.activate()
                return nil as AXUIElement?
            }
            guard let button = self.button(shellButton), frame(button) != nil, enabled(button)
            else { return nil }
            return button
        }
        return milliseconds(since: start)
    }

    func open(_ file: String) throws -> ContinuousClock.Instant {
        let open = Process()
        open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        open.arguments = ["-a", app.path, fixtures.appendingPathComponent(file).path]
        let start = clock.now
        try open.run()
        open.waitUntilExit()
        guard open.terminationStatus == 0 else { throw ProbeError("LaunchServices open failed for \(file)") }
        return start
    }

    func forward(_ file: String) throws -> ContinuousClock.Instant {
        guard process.isRunning else { throw ProbeError("Mivark stopped before opening \(file)") }
        let cli = Process()
        cli.executableURL = process.executableURL
        cli.environment = process.environment
        cli.arguments = [fixtures.appendingPathComponent(file).path]
        cli.standardOutput = FileHandle.standardError
        cli.standardError = FileHandle.standardError
        let start = clock.now
        try cli.run()
        defer { if cli.isRunning { cli.terminate() } }
        let _: Bool = try waitFor("CLI handoff for \(file)") { cli.isRunning ? nil : true }
        guard cli.terminationStatus == 0, process.isRunning else {
            throw ProbeError("CLI handoff failed for \(file)")
        }
        return start
    }

    func close(_ file: String) throws {
        let close = try waitFor("close tab \(file)") { self.button("关闭 " + file) }
        try press(close, "close tab")
        let _: Bool = try waitFor("tab removal \(file)") {
            self.button("关闭 " + file) == nil && self.button(shellButton) != nil ? true : nil
        }
    }

    func waitForEditor(_ name: String? = nil, duration: Double = commandTimeout) throws -> AXUIElement {
        try waitFor("editor " + (name ?? "AXTextArea"), timeout: duration) {
            guard let area = self.webArea() else { return nil }
            return find(area) { item in
                let actualRole: String? = ax(item, "AXRole")
                guard actualRole == "AXTextArea", frame(item) != nil else { return false }
                guard let name else { return true }
                return named(item, name, role: "AXTextArea")
            }
        }
    }

    func fileIsActive(_ name: String) -> Bool {
        guard let editorWindow else { return false }
        let title: String? = ax(editorWindow, "AXTitle")
        return title?.hasSuffix("— " + name) == true
    }

    func memory() throws -> [String: Any] {
        guard let app = processMemory(pid) else { throw ProbeError("Cannot read Mivark process memory") }
        let services = webKitProcesses().filter { !existingWebKit.contains($0.key) }
        let webKit = services.sorted { $0.key < $1.key }.compactMap { pid, name -> [String: Any]? in
            guard var sample = processMemory(pid) else { return nil }
            sample["process"] = name
            return sample
        }
        return ["app": app, "newWebKitProcesses": webKit]
    }
}

func startup(app: URL, fixtures: URL, home: URL) throws -> Mivark {
    guard !packageIDs.contains(where: {
        !NSRunningApplication.runningApplications(withBundleIdentifier: $0).isEmpty
    }) else {
        throw ProbeError("An isolated performance preview is already running")
    }
    return try Mivark(app: app, fixtures: fixtures, home: home)
}

func enabled(_ item: AXUIElement) -> Bool {
    let value: Bool? = ax(item, "AXEnabled")
    return value == true
}

func editorCanReceiveFocus(_ item: AXUIElement) -> Bool {
    var settable: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(item, kAXFocusedAttribute as CFString, &settable) == .success
        && settable.boolValue
}

func markdown(_ mivark: Mivark, file: String, mode: String) throws -> [String: Any] {
    let start = try mivark.open(file)
    let toolbar = try waitFor("active Markdown tab and mode toggle") { () -> AXUIElement? in
        guard let button = mivark.button(mode, role: "AXCheckBox"), mivark.fileIsActive(file)
        else { return nil }
        return button
    }
    let openToToolbarMs = milliseconds(since: start)
    let switchStart = clock.now
    try press(toolbar, mode)
    if file == "dense.md", mode == "WYSIWYG 编辑" {
        let reason = "正文超过 4000 个非空行，结构复杂度保护已禁用富文本编辑"
        let content = try waitFor("complexity guard and source fallback") { () -> AXUIElement? in
            guard let area = mivark.webArea() else { return nil }
            return find(area) {
                let role: String? = ax($0, "AXRole")
                guard role == "AXStaticText" else { return false }
                let value: String? = ax($0, "AXValue")
                return value?.contains(reason) == true
            }
        }
        guard frame(content) != nil else { throw ProbeError("Guard message is not visible") }
        let rejectionMs = milliseconds(since: switchStart)
        let source = try waitFor("source fallback toggle") { mivark.button("源码模式", role: "AXCheckBox") }
        let sourceStart = clock.now
        try press(source, "source after rich guard")
        let editor = try mivark.waitForEditor()
        guard editorCanReceiveFocus(editor) else { throw ProbeError("Source fallback cannot receive focus") }
        return ["elapsedMs": milliseconds(since: start), "rejectionMs": rejectionMs,
                "sourceSwitchMs": milliseconds(since: sourceStart),
                "openToToolbarMs": openToToolbarMs, "fallbackReason": reason]
    }
    let editor = try mivark.waitForEditor(duration: 40)
    guard editorCanReceiveFocus(editor) else { throw ProbeError("Markdown editor cannot receive focus") }
    return ["elapsedMs": milliseconds(since: start), "modeMs": milliseconds(since: switchStart),
            "openToToolbarMs": openToToolbarMs]
}

func openRawJSON(_ mivark: Mivark, viaCLI: Bool) throws -> Double {
    let start = try viaCLI ? mivark.forward("worker.json") : mivark.open("worker.json")
    let raw = try mivark.waitForEditor("JSON 原文")
    guard editorCanReceiveFocus(raw) else { throw ProbeError("JSON Raw focus unavailable") }
    return milliseconds(since: start)
}

func json(_ mivark: Mivark, viaCLI: Bool = false) throws -> [[String: Any]] {
    let rawMs = try openRawJSON(mivark, viaCLI: viaCLI)
    let form = try waitFor("JSON Form toggle") {
        mivark.button("表单", role: "AXCheckBox").flatMap { enabled($0) ? $0 : nil }
    }
    let workerStart = clock.now
    try press(form, "JSON Form toggle")
    let branch = try waitFor("interactive Worker root items") {
        mivark.button("展开 items").flatMap { enabled($0) ? $0 : nil }
    }
    let workerMs = milliseconds(since: workerStart)
    let expandStart = clock.now
    try press(branch, "expand items")
    _ = try waitFor("visible first Worker array row") {
        mivark.button("展开 [0]").flatMap { enabled($0) ? $0 : nil }
    }
    return [["scenario": "json-raw", "elapsedMs": rawMs],
            ["scenario": "json-worker-root", "elapsedMs": workerMs],
            ["scenario": "json-worker-expand", "elapsedMs": milliseconds(since: expandStart)]]
}

func pdfPane(_ mivark: Mivark) -> AXUIElement? {
    guard let area = mivark.webArea() else { return nil }
    return find(area) { named($0, "PDF 页面", role: "AXGroup") }
}

func visiblePdfPage(_ pane: AXUIElement, center: CGPoint) -> Int? {
    // A native wheel step can stop with the viewport center on the 16 px inter-page gap.
    for offset in [0.0, 24.0, -24.0] {
        let point = CGPoint(x: center.x, y: center.y + offset)
        if let page = find(pane, depth: 4, { item in
            let role: String? = ax(item, "AXRole")
            return role == "AXImage" && frame(item)?.contains(point) == true
        }), let label: String = ax(page, "AXTitle") {
            return label.split(separator: " ").dropFirst().first.flatMap { Int($0) }
        }
    }
    return nil
}

func visibleWindows() -> [[String: Any]] {
    CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] ?? []
}

func pdfWheelEvent(_ mivark: Mivark, center: CGPoint) throws -> CGEvent {
    let window = visibleWindows().first { window in
        guard let layer = window[kCGWindowLayer as String] as? Int, layer == 0,
              let data = window[kCGWindowBounds as String] as? [String: Any],
              let bounds = CGRect(dictionaryRepresentation: data as CFDictionary)
        else { return false }
        return bounds.contains(center)
    }
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == mivark.pid,
          window?[kCGWindowOwnerPID as String] as? pid_t == mivark.pid,
          let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel,
                              wheelCount: 1, wheel1: -4000, wheel2: 0, wheel3: 0)
    else { throw ProbeError("The isolated Mivark window must be uppermost at the PDF viewport") }
    event.location = center
    return event
}

func pdfOpenSamples(_ mivark: Mivark, repetitions: Int) throws {
    for iteration in 1...repetitions {
        let (_, _, _, elapsedMs) = try openPDF(mivark)
        try writeRecord(["scenario": "pdf-open", "iteration": iteration, "elapsedMs": elapsedMs])
        try mivark.close("scroll.pdf")
    }
}

func pdfScrollSamples(_ mivark: Mivark, repetitions: Int, homes: URL) throws {
    let (pane, center, first, _) = try openPDF(mivark)
    try recordWindow(mivark, to: homes.appendingPathComponent("pdf-first.png"))
    try scrollPDF(mivark, pane: pane, center: center, first: first, repetitions: repetitions)
    try recordWindow(mivark, to: homes.appendingPathComponent("pdf-last.png"))
    try mivark.close("scroll.pdf")
}

func recordWindow(_ mivark: Mivark, to path: URL) throws {
    guard let window = visibleWindows().first(where: {
        $0[kCGWindowOwnerPID as String] as? pid_t == mivark.pid && $0[kCGWindowLayer as String] as? Int == 0
    }), let id = window[kCGWindowNumber as String] as? Int else {
        throw ProbeError("PDF screenshot window missing")
    }
    let capture = Process()
    capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    capture.arguments = ["-x", "-o", "-l", String(id), path.path]
    try capture.run()
    capture.waitUntilExit()
    guard capture.terminationStatus == 0 else { throw ProbeError("PDF screenshot failed") }
}

func openPDF(_ mivark: Mivark) throws -> (AXUIElement, CGPoint, Int, Double) {
    let start = try mivark.open("scroll.pdf")
    let pane = try waitFor("PDF scrolling pane") { pdfPane(mivark) }
    let bounds = try waitFor("PDF viewport size") { frame(pane) }
    let center = CGPoint(x: bounds.midX, y: bounds.midY)
    let first = try waitFor("first visible PDF page") { visiblePdfPage(pane, center: center) }
    guard first == 1 else { throw ProbeError("Expected PDF page 1, got \(first)") }
    return (pane, center, first, milliseconds(since: start))
}

func scrollPDF(_ mivark: Mivark, pane: AXUIElement, center: CGPoint, first: Int, repetitions: Int) throws {
    var previous = first
    for iteration in 1...repetitions {
        // A previous wheel event can advance past the first detected canvas.
        let from = try waitFor("PDF page before scroll") { visiblePdfPage(pane, center: center) }
        guard from >= previous else { throw ProbeError("PDF scroll moved backwards") }
        let event = try pdfWheelEvent(mivark, center: center)
        let begin = clock.now
        event.post(tap: .cghidEventTap)
        let next = try waitFor("PDF page advance from \(from)") {
            visiblePdfPage(pane, center: center).flatMap { $0 > from ? $0 : nil }
        }
        try writeRecord(["scenario": "pdf-scroll", "iteration": iteration,
                         "elapsedMs": milliseconds(since: begin), "fromPage": from, "toPage": next])
        previous = next
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.24))
    }
}

func typing(_ mivark: Mivark, repetitions: Int) throws {
    _ = try markdown(mivark, file: "small.md", mode: "源码模式")
    let editor = try mivark.waitForEditor()
    let focus = AXUIElementSetAttributeValue(editor, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    var selection = CFRange(location: 0, length: 0)
    guard focus == .success, let range = AXValueCreate(.cfRange, &selection),
          AXUIElementSetAttributeValue(editor, kAXSelectedTextRangeAttribute as CFString, range) == .success
    else { throw ProbeError("Cannot focus and position source editor") }
    var prefix = ""
    let characters = Array("q".utf16)
    for iteration in 1...repetitions {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == mivark.pid,
              let down = CGEvent(keyboardEventSource: nil, virtualKey: 12, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 12, keyDown: false)
        else { throw ProbeError("Typing requires foreground Mivark window") }
        characters.withUnsafeBufferPointer { buffer in
            down.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
        }
        prefix += "q"
        let expected = prefix + "# Benchmark"
        let begin = clock.now
        down.postToPid(mivark.pid)
        up.postToPid(mivark.pid)
        let _: Bool = try waitFor("typed text at start of source") {
            let value: String? = ax(editor, "AXValue")
            return value?.hasPrefix(expected) == true ? true : nil
        }
        try writeRecord(["scenario": "typing-key-to-ax", "iteration": iteration,
                         "elapsedMs": milliseconds(since: begin)])
        Thread.sleep(forTimeInterval: 0.08)
    }
}

func run(app: URL, fixtures: URL, homes: URL, repetitions: Int, suite: String) throws {
    if suite == "cold" {
        for iteration in 1...repetitions {
            let mivark = try startup(app: app, fixtures: fixtures, home: homes.appendingPathComponent("cold-\(iteration)"))
            defer { try? mivark.stop() }
            let elapsed = try mivark.ready()
            try writeRecord(["scenario": "cold", "iteration": iteration, "elapsedMs": elapsed, "pid": mivark.pid])
        }
        return
    }

    let mivark = try startup(app: app, fixtures: fixtures, home: homes.appendingPathComponent(suite))
    defer { try? mivark.stop() }
    _ = try mivark.ready()
    switch suite {
    case "markdown":
        let tasks = [("small.md", "源码模式", "markdown-100k-source"),
                     ("small.md", "WYSIWYG 编辑", "markdown-100k-rich"),
                     ("near.md", "源码模式", "markdown-1m-source"),
                     ("near.md", "WYSIWYG 编辑", "markdown-1m-rich"),
                     ("dense.md", "源码模式", "markdown-1m-dense-source"),
                     ("dense.md", "WYSIWYG 编辑", "markdown-1m-dense-fallback")]
        for iteration in 1...repetitions {
            for (file, mode, scenario) in tasks {
                var record = try markdown(mivark, file: file, mode: mode)
                record["scenario"] = scenario
                record["iteration"] = iteration
                try writeRecord(record)
                try mivark.close(file)
            }
        }
    case "reader":
        let file = "dense.md"
        for iteration in 1...repetitions {
            let start = try mivark.open(file)
            _ = try waitFor("first rendered Markdown heading") {
                guard let heading = mivark.button("Benchmark", role: "AXHeading"),
                      frame(heading) != nil, mivark.fileIsActive(file) else { return nil as AXUIElement? }
                return heading
            }
            try writeRecord(["scenario": "markdown-1m-dense-reader", "iteration": iteration,
                             "elapsedMs": milliseconds(since: start)])
            try mivark.close(file)
        }
    case "json":
        for iteration in 1...repetitions {
            for var record in try json(mivark) {
                record["iteration"] = iteration
                try writeRecord(record)
            }
            try mivark.close("worker.json")
        }
    case "pdf-open":
        try pdfOpenSamples(mivark, repetitions: repetitions)
    case "pdf-scroll":
        try pdfScrollSamples(mivark, repetitions: repetitions, homes: homes)
    case "typing":
        try typing(mivark, repetitions: repetitions)
    case "memory", "memory-json", "memory-json-raw", "memory-image":
        for iteration in 1...repetitions {
            try writeRecord(["scenario": "idle-memory", "iteration": iteration, "memory": try mivark.memory()])
            Thread.sleep(forTimeInterval: 0.20)
        }
        for iteration in 1...20 {
            if suite != "memory-image" {
                if suite == "memory-json-raw" {
                    _ = try openRawJSON(mivark, viaCLI: true)
                } else {
                    _ = try json(mivark, viaCLI: true)
                }
                try writeRecord(["scenario": "repeat-json-open", "iteration": iteration, "memory": try mivark.memory()])
                try mivark.close("worker.json")
            }
            if suite == "memory" || suite == "memory-image" {
                let file = "repeat.bmp"
                _ = try mivark.forward(file)
                _ = try waitFor("decoded repeat image") { () -> AXUIElement? in
                    guard let area = mivark.webArea(), mivark.fileIsActive(file) else { return nil }
                    return find(area) { named($0, "document image", role: "AXImage") && frame($0) != nil }
                }
                try writeRecord(["scenario": "repeat-image-open", "iteration": iteration, "memory": try mivark.memory()])
                try mivark.close(file)
            }
            Thread.sleep(forTimeInterval: 0.35)
            try writeRecord(["scenario": "repeat-closed", "iteration": iteration, "memory": try mivark.memory()])
        }
        for seconds in [2.0, 5.0, 10.0] {
            Thread.sleep(forTimeInterval: seconds)
            try writeRecord(["scenario": "repeat-settled", "secondsSincePreviousSample": seconds,
                             "memory": try mivark.memory()])
        }
    default:
        throw ProbeError("Unknown suite \(suite)")
    }
}

do {
    let arguments = Array(CommandLine.arguments.dropFirst())
    guard arguments.count == 5, let repetitions = Int(arguments[3]), repetitions > 0 else {
        throw ProbeError("Usage: macos APP FIXTURES HOMES REPETITIONS cold|markdown|reader|json|pdf-open|pdf-scroll|typing|memory|memory-json|memory-json-raw|memory-image")
    }
    guard AXIsProcessTrusted() else { throw ProbeError("Accessibility access is required for the probe") }
    let app = URL(fileURLWithPath: arguments[0])
    guard let identifier = Bundle(url: app)?.bundleIdentifier, packageIDs.contains(identifier) else {
        throw ProbeError("Expected an isolated Mivark performance preview")
    }
    try run(app: app, fixtures: URL(fileURLWithPath: arguments[1]), homes: URL(fileURLWithPath: arguments[2]),
            repetitions: repetitions, suite: arguments[4])
} catch {
    try? writeRecord(["error": String(describing: error)])
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
