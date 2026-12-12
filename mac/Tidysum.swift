// Tidysum.app (decision 0038): a double-click way to install and open Tidysum on a Mac, for people
// who never open Terminal. It wraps the one-step installer (install.sh, decision 0012) and adds
// nothing of its own to Tidysum: the first launch runs the installer it carries, every launch makes
// sure Tidysum runs and opens it in the browser, and while it is open a menu bar icon shows how
// Tidysum is doing. Tidysum itself runs in the background either way (a launchd agent, at every
// login) and keeps itself up to date (decision 0037); quitting this app changes neither.
//
// It is also how Tidysum's notifications reach the owner on a Mac: `Tidysum --notify <title> <body>`
// posts one as Tidysum, with its icon, and clicking it opens the page.
//
// Built by mac/build.sh (no Xcode project). TIDYSUM_HOME, TIDYSUM_BIN_DIR and the installer's other
// settings pass through from the app's environment, for tests.

import AppKit
import UserNotifications

let tidysumHome: String = {
  if let home = ProcessInfo.processInfo.environment["TIDYSUM_HOME"], !home.isEmpty { return home }
  return NSHomeDirectory() + "/.tidysum"
}()
let launcher = tidysumHome + "/bin/tidysum"

/// A setting from Tidysum's .env, without quotes (as install.sh reads it).
func envValue(_ key: String) -> String? {
  guard let text = try? String(contentsOfFile: tidysumHome + "/.env", encoding: .utf8) else {
    return nil
  }
  var value: String?
  for line in text.split(separator: "\n") where line.hasPrefix(key + "=") {
    value = String(line.dropFirst(key.count + 1))
      .trimmingCharacters(in: CharacterSet(charactersIn: "\"' \r"))
  }
  return value
}

/// The page's address, worked out as install.sh and `tidysum status` do.
func pageURL() -> URL {
  var host = envValue("HOST") ?? ""
  if host.isEmpty || host == "0.0.0.0" || host == "::" { host = "127.0.0.1" }
  if host.contains(":") { host = "[\(host)]" }
  let port = envValue("PORT").flatMap { $0.isEmpty ? nil : $0 } ?? "8080"
  return URL(string: "http://\(host):\(port)")!
}

/// No proxy for the page on this computer.
let localSession: URLSession = {
  let config = URLSessionConfiguration.ephemeral
  config.connectionProxyDictionary = [:]
  config.timeoutIntervalForRequest = 3
  return URLSession(configuration: config)
}()

func checkPage(_ done: @escaping (Bool) -> Void) {
  localSession.dataTask(with: pageURL().appendingPathComponent("healthz")) { _, response, _ in
    let ok = (response as? HTTPURLResponse)?.statusCode == 200
    DispatchQueue.main.async { done(ok) }
  }.resume()
}

/// Runs a command, hands each line of its output to `line` and its exit code and whole output to
/// `done`, on the main thread. One reader takes the output to its end before `done`, so the last
/// lines (an installer's error) are never lost.
func run(
  _ path: String, _ args: [String], extraEnv: [String: String] = [:],
  done: @escaping (Int32, String) -> Void, line: @escaping (String) -> Void = { _ in }
) {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: path)
  process.arguments = args
  var env = ProcessInfo.processInfo.environment
  // Apps opened from the Finder get a short PATH; the installer needs curl, tar, shasum, ditto.
  env["PATH"] = (env["PATH"].map { $0 + ":" } ?? "") + "/usr/bin:/bin:/usr/sbin:/sbin"
  env["TIDYSUM_FROM_APP"] = "1"
  for (key, value) in extraEnv { env[key] = value }
  process.environment = env
  process.currentDirectoryURL = URL(fileURLWithPath: NSHomeDirectory())
  let pipe = Pipe()
  process.standardOutput = pipe
  process.standardError = pipe
  process.standardInput = FileHandle.nullDevice
  do {
    try process.run()
  } catch {
    done(127, "\(path): \(error.localizedDescription)")
    return
  }
  try? pipe.fileHandleForWriting.close()
  DispatchQueue.global(qos: .userInitiated).async {
    let reader = pipe.fileHandleForReading
    var all = Data()
    var pending = Data()
    while true {
      let chunk = reader.availableData
      if chunk.isEmpty { break }
      all.append(chunk)
      pending.append(chunk)
      while let newline = pending.firstIndex(of: 10) {
        let text = String(decoding: pending[pending.startIndex..<newline], as: UTF8.self)
        pending.removeSubrange(pending.startIndex...newline)
        if !text.isEmpty { DispatchQueue.main.async { line(text) } }
      }
    }
    process.waitUntilExit()
    let status = process.terminationStatus
    let output = String(decoding: all, as: UTF8.self)
    DispatchQueue.main.async { done(status, output) }
  }
}

// MARK: Notifications

/// What `--notify` exits with when the owner turned Tidysum's notifications off in System
/// Settings: Tidysum then says nothing (other exits, it falls back to a plain notification).
let notificationsOff: Int32 = 3

/// What a notification's completion handlers report, read once they are done (or given up on).
final class ExitStatus: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Int32 = 1
  var code: Int32 {
    get {
      lock.lock()
      defer { lock.unlock() }
      return value
    }
    set {
      lock.lock()
      value = newValue
      lock.unlock()
    }
  }
}

/// `Tidysum --notify <title> <body> [<page>]`: Tidysum (src/actions/schedule.ts) runs this app's
/// executable to tell the owner something, so the notification comes from Tidysum, with its icon,
/// and not from Script Editor as `osascript` does. A click opens <page> (the address the Tidysum
/// that sent it answers at). It posts and exits, without a menu bar icon. The first time, macOS
/// asks the owner whether Tidysum may notify them.
func notifyAndExit(title: String, body: String, page: String?) -> Never {
  let center = UNUserNotificationCenter.current()
  let finished = DispatchSemaphore(value: 0)
  let status = ExitStatus()
  center.requestAuthorization(options: [.alert, .sound]) { granted, error in
    guard granted else {
      center.getNotificationSettings { settings in
        if settings.authorizationStatus == .denied {
          status.code = notificationsOff
        } else {
          FileHandle.standardError.write(
            Data("notifications not allowed: \(error?.localizedDescription ?? "no answer yet")\n".utf8))
        }
        finished.signal()
      }
      return
    }
    let content = UNMutableNotificationContent()
    content.title = title
    content.body = body
    content.threadIdentifier = "tidysum"
    content.userInfo = ["open": page ?? pageURL().absoluteString]
    let request = UNNotificationRequest(
      identifier: UUID().uuidString, content: content, trigger: nil)
    center.add(request) { error in
      if let error = error {
        FileHandle.standardError.write(Data("notification failed: \(error.localizedDescription)\n".utf8))
      } else {
        status.code = 0
      }
      finished.signal()
    }
  }
  // macOS waits for the owner's answer the first time; Tidysum doesn't wait that long.
  if finished.wait(timeout: .now() + 8) == .timedOut {
    FileHandle.standardError.write(Data("notifications: no answer from macOS yet\n".utf8))
  }
  exit(status.code)
}

/// Whether the page's address is Tidysum's, by its web app manifest (or, behind a password, the
/// realm it asks for): not some other program on the same port.
func tidysumAnswers(_ done: @escaping (Bool) -> Void) {
  localSession.dataTask(with: pageURL().appendingPathComponent("manifest.webmanifest")) {
    data, response, _ in
    let http = response as? HTTPURLResponse
    let body = data.map { String(decoding: $0, as: UTF8.self) } ?? ""
    let realm = http?.value(forHTTPHeaderField: "WWW-Authenticate") ?? ""
    let ok =
      (http?.statusCode == 200 && body.contains("\"Tidysum\""))
      || (http?.statusCode == 401 && realm.contains("Tidysum"))
    DispatchQueue.main.async { done(ok) }
  }.resume()
}

/// The menu bar picture: the logo's sun on the horizon, as a template image.
func menuBarImage() -> NSImage {
  let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
    NSColor.black.set()
    let sun = NSBezierPath()
    sun.appendArc(
      withCenter: NSPoint(x: 9, y: 9), radius: 4.5, startAngle: 180, endAngle: 0, clockwise: false)
    sun.close()
    sun.fill()
    for (y, inset, alpha) in [(9.75, 1.5, 1.0), (12.75, 4.5, 0.75), (15.75, 7.0, 0.5)] {
      NSColor.black.withAlphaComponent(alpha).set()
      let line = NSBezierPath()
      line.lineWidth = 1.5
      line.lineCapStyle = .round
      line.move(to: NSPoint(x: inset, y: y))
      line.line(to: NSPoint(x: 18 - inset, y: y))
      line.stroke()
    }
    return true
  }
  image.isTemplate = true
  return image
}

final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
  var statusItem: NSStatusItem!
  let statusLine = NSMenuItem(title: "Checking Tidysum…", action: nil, keyEquivalent: "")
  let startStop = NSMenuItem(title: "Stop Tidysum", action: nil, keyEquivalent: "")
  var running = false
  var busy = false
  var timer: Timer?
  let launchedAt = Date()
  /// Not installed by this app, what the launch does a moment later, unless a click on a
  /// notification that launched the app arrives first.
  var pendingLaunch: DispatchWorkItem?

  // The first launch's window.
  var setupWindow: NSWindow?
  let setupStep = NSTextField(labelWithString: "Getting ready…")
  let spinner = NSProgressIndicator()

  let quitItem = NSMenuItem(
    title: "Quit (Tidysum keeps running)", action: #selector(NSApplication.terminate(_:)),
    keyEquivalent: "q")

  /// Set up all the way: the command, a version, settings. An install cut off midway (or whose
  /// database setup failed) runs the installer again.
  var installed: Bool {
    let files = FileManager.default
    return files.isExecutableFile(atPath: launcher)
      && files.fileExists(atPath: tidysumHome + "/app/current/.commit")
      && files.fileExists(atPath: tidysumHome + "/.env")
  }

  func applicationWillFinishLaunching(_ notification: Notification) {
    // Before launch ends, so a click that launched the app reaches it.
    UNUserNotificationCenter.current().delegate = self
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    statusItem.button?.image = menuBarImage()
    statusItem.button?.toolTip = "Tidysum"
    let menu = NSMenu()
    menu.autoenablesItems = false
    menu.addItem(withTitle: "Open Tidysum", action: #selector(openTidysum), keyEquivalent: "o")
    menu.addItem(.separator())
    statusLine.isEnabled = false
    menu.addItem(statusLine)
    startStop.action = #selector(toggleRunning)
    menu.addItem(startStop)
    menu.addItem(.separator())
    menu.addItem(withTitle: "Uninstall Tidysum…", action: #selector(uninstall), keyEquivalent: "")
    for item in menu.items { item.target = item.target ?? self }
    quitItem.target = NSApp
    menu.addItem(quitItem)
    statusItem.menu = menu

    askToNotify()
    if installed {
      startAndOpen()
    } else {
      // A click on a notification can launch the app: never a reason to install. Its page opens
      // once the click arrives (or, if it never does, the page this app would use).
      let byClick = notification.userInfo?[NSApplication.launchUserNotificationUserInfoKey] != nil
      let work = DispatchWorkItem { [weak self] in
        guard let self = self else { return }
        self.pendingLaunch = nil
        if byClick {
          NSWorkspace.shared.open(pageURL())
          NSApp.terminate(nil)
        } else {
          self.installOrOpen()
        }
      }
      pendingLaunch = work
      DispatchQueue.main.asyncAfter(deadline: .now() + (byClick ? 5 : 1.5), execute: work)
    }
    timer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
      self?.refresh()
    }
  }

  /// Asks once, while the owner is here, whether Tidysum may notify them (it tells them when an
  /// action comes due), so a notification later doesn't wait for the answer.
  func askToNotify() {
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
  }

  /// Shown even while the app is in front.
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    done([.banner, .list])
  }

  /// A click on a notification opens the page it is about.
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler done: @escaping () -> Void
  ) {
    let page = (response.notification.request.content.userInfo["open"] as? String)
      .flatMap { URL(string: $0) }
    DispatchQueue.main.async {
      defer { done() }
      if !self.installed {
        // This app didn't install the Tidysum that sent it (one run from its source, say): open
        // its page, set nothing up.
        if self.setupWindow != nil || self.busy && self.pendingLaunch == nil { return }
        self.pendingLaunch?.cancel()
        self.pendingLaunch = nil
        NSWorkspace.shared.open(page ?? pageURL())
        NSApp.terminate(nil)
        return
      }
      // A launch for the click opens the page already.
      guard Date().timeIntervalSince(self.launchedAt) > 3, self.setupWindow == nil, !self.busy
      else { return }
      self.openTidysum()
    }
  }

  /// Opening the app again (a double-click while it runs) opens Tidysum again.
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
    if setupWindow == nil { openTidysum() }
    return true
  }

  func refresh() {
    guard !busy else { return }
    guard installed else {
      show("Tidysum isn't installed", running: false)
      return
    }
    checkPage { [weak self] ok in
      guard let self = self, !self.busy else { return }
      let updating = FileManager.default.fileExists(atPath: tidysumHome + "/update/lock")
      self.show(
        ok ? "Tidysum is running" : updating ? "Tidysum is updating…" : "Tidysum is stopped",
        running: ok || updating)
    }
  }

  func show(_ text: String, running: Bool) {
    statusLine.title = text
    self.running = running
    startStop.title = running ? "Stop Tidysum" : "Start Tidysum"
    startStop.isEnabled = installed && !busy
  }

  @objc func openTidysum() {
    guard !busy else { return }
    if installed { startAndOpen() } else { installOrOpen() }
  }

  /// Not installed by this app: a Tidysum that already runs here another way (from its source,
  /// say, when its notification launched the app) is only opened, and the app has nothing more to
  /// do; otherwise the installer runs.
  func installOrOpen() {
    busy = true
    tidysumAnswers { [weak self] ok in
      guard let self = self else { return }
      self.busy = false
      if ok {
        NSWorkspace.shared.open(pageURL())
        NSApp.terminate(nil)
      } else {
        self.install()
      }
    }
  }

  /// Opens the page, starting Tidysum first if it isn't answering; then `then`.
  func startAndOpen(then: @escaping () -> Void = {}) {
    busy = true
    checkPage { [weak self] ok in
      guard let self = self else { return }
      if ok {
        NSWorkspace.shared.open(pageURL())
        self.busy = false
        self.refresh()
        then()
        return
      }
      self.show("Starting Tidysum…", running: false)
      self.startStop.isEnabled = false
      run(launcher, ["start", "--open"]) { status, output in
        self.busy = false
        self.refresh()
        then()
        if status != 0 {
          self.fail(
            "Tidysum didn't start.", output: output, log: tidysumHome + "/logs/serve.log",
            retry: { self.startAndOpen() })
        }
      }
    }
  }

  @objc func toggleRunning() {
    guard installed, !busy else { return }
    if running {
      busy = true
      show("Stopping Tidysum…", running: true)
      run(launcher, ["stop"]) { [weak self] status, output in
        self?.busy = false
        self?.refresh()
        if status != 0 { self?.fail("Tidysum didn't stop.", output: output, log: nil) }
      }
    } else {
      startAndOpen()
    }
  }

  // MARK: First launch

  func install() {
    guard let script = Bundle.main.path(forResource: "install", ofType: "sh") else {
      fail("This copy of Tidysum.app is incomplete (no installer inside).", output: "", log: nil)
      return
    }
    busy = true
    show("Setting up Tidysum…", running: false)
    // Quitting now would cut the installer off halfway.
    quitItem.isEnabled = false
    showSetupWindow()
    let logDir = tidysumHome + "/logs"
    try? FileManager.default.createDirectory(atPath: logDir, withIntermediateDirectories: true)
    // The app is already in Applications (or wherever it was opened from): the installer doesn't
    // add another, and starts nothing; this app starts Tidysum and opens it.
    run(
      "/bin/sh", [script], extraEnv: ["TIDYSUM_NO_START": "1", "TIDYSUM_NO_APP": "1"],
      done: { [weak self] status, output in
        guard let self = self else { return }
        try? output.write(toFile: logDir + "/app-install.log", atomically: true, encoding: .utf8)
        self.busy = false
        self.quitItem.isEnabled = true
        if status == 0 {
          self.setupStep.stringValue = "Starting Tidysum…"
          self.startAndOpen { self.closeSetupWindow() }
        } else {
          self.closeSetupWindow()
          self.refresh()
          self.fail(
            "Tidysum couldn't be set up.", output: output, log: logDir + "/app-install.log",
            retry: { self.install() })
        }
      },
      line: { [weak self] line in
        // The installer's steps: "<time> ==> Downloading Node.js 24..." without a terminal.
        if let range = line.range(of: "==> ") {
          self?.setupStep.stringValue = String(line[range.upperBound...])
        }
      })
  }

  func showSetupWindow() {
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 420, height: 150), styleMask: [.titled],
      backing: .buffered, defer: false)
    window.title = "Tidysum"
    window.isReleasedWhenClosed = false
    let title = NSTextField(labelWithString: "Setting up Tidysum")
    title.font = .boldSystemFont(ofSize: 15)
    let note = NSTextField(
      wrappingLabelWithString:
        "This takes a few minutes the first time and needs the internet. Tidysum opens in your browser when it's ready."
    )
    note.textColor = .secondaryLabelColor
    note.preferredMaxLayoutWidth = 372
    spinner.style = .spinning
    spinner.controlSize = .small
    spinner.startAnimation(nil)
    setupStep.textColor = .secondaryLabelColor
    setupStep.lineBreakMode = .byTruncatingTail
    let stepRow = NSStackView(views: [spinner, setupStep])
    stepRow.spacing = 8
    let stack = NSStackView(views: [title, note, stepRow])
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 10
    stack.edgeInsets = NSEdgeInsets(top: 20, left: 24, bottom: 20, right: 24)
    stack.translatesAutoresizingMaskIntoConstraints = false
    let content = NSView()
    content.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: content.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
      stack.topAnchor.constraint(equalTo: content.topAnchor),
      stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
      content.widthAnchor.constraint(equalToConstant: 420),
    ])
    window.contentView = content
    window.center()
    setupWindow = window
    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
  }

  func closeSetupWindow() {
    spinner.stopAnimation(nil)
    setupWindow?.close()
    setupWindow = nil
  }

  // MARK: Uninstall

  @objc func uninstall() {
    guard !busy else { return }
    NSApp.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.messageText = "Uninstall Tidysum?"
    alert.informativeText =
      "Tidysum stops and is removed from this Mac, along with this app. Your data stays in \(tidysumHome) until you delete that folder."
    alert.addButton(withTitle: "Uninstall")
    alert.addButton(withTitle: "Cancel")
    guard alert.runModal() == .alertFirstButtonReturn else { return }
    busy = true
    show("Uninstalling Tidysum…", running: running)
    let finish = {
      // `tidysum uninstall` removes the app from Applications; a copy anywhere else (opened from
      // the disk image's folder, say) goes to the Trash. Then it quits.
      let app = Bundle.main.bundleURL
      if FileManager.default.fileExists(atPath: app.path) {
        NSWorkspace.shared.recycle([app]) { _, _ in
          DispatchQueue.main.async { NSApp.terminate(nil) }
        }
      } else {
        NSApp.terminate(nil)
      }
    }
    guard installed else {
      finish()
      return
    }
    run(launcher, ["uninstall"]) { [weak self] status, output in
      if status == 0 {
        finish()
      } else {
        self?.busy = false
        self?.refresh()
        self?.fail("Tidysum couldn't be uninstalled.", output: output, log: nil)
      }
    }
  }

  // MARK: Problems

  func fail(_ message: String, output: String, log: String?, retry: (() -> Void)? = nil) {
    NSApp.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = message
    let tail = output.split(separator: "\n").suffix(8).joined(separator: "\n")
    alert.informativeText = tail.isEmpty ? "" : tail
    if retry != nil { alert.addButton(withTitle: "Try Again") }
    alert.addButton(withTitle: "OK")
    if let log = log, FileManager.default.fileExists(atPath: log) {
      alert.addButton(withTitle: "Show Log")
    }
    let answer = alert.runModal()
    let title = alert.buttons[answer.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue].title
    if title == "Try Again", let retry = retry {
      retry()
    } else if title == "Show Log", let log = log {
      NSWorkspace.shared.open(URL(fileURLWithPath: log))
    }
  }
}

let arguments = CommandLine.arguments
if arguments.count >= 2, arguments[1] == "--notify" {
  guard arguments.count >= 4 else {
    FileHandle.standardError.write(Data("usage: Tidysum --notify <title> <body> [<page>]\n".utf8))
    exit(2)
  }
  notifyAndExit(
    title: arguments[2], body: arguments[3], page: arguments.count >= 5 ? arguments[4] : nil)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
