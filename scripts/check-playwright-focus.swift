// Run from a checkout on macOS. Only observe application activations; no Accessibility or screen capture access.
import AppKit
import Foundation

let workspace = NSWorkspace.shared
var lastPID = workspace.frontmostApplication?.processIdentifier
var switches = 0
var browserActivations = 0
func observe(_ app: NSRunningApplication?) {
    guard let app, app.processIdentifier != lastPID else { return }
    lastPID = app.processIdentifier
    switches += 1
    let id = app.bundleIdentifier?.lowercased()
    if id == "com.google.chrome" || id == "com.microsoft.edgemac" {
        browserActivations += 1
    }
}

let center = workspace.notificationCenter
let observer = center.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                  object: nil, queue: .main) { notification in
    observe(notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)
}
let smoke = Process()
smoke.executableURL = URL(fileURLWithPath: "/usr/bin/env")
var arguments = Array(CommandLine.arguments.dropFirst())
let native = arguments.first == "--native"
if native { arguments.removeFirst() }
smoke.arguments = ["node", "--no-addons", native ? "scripts/smoke-native.mjs" : "scripts/smoke-playwright.mjs"] + arguments
var env = ProcessInfo.processInfo.environment
env.removeValue(forKey: "BROWSER_USE_HEADLESS") // Verify the actual default.
env.removeValue(forKey: "BROWSER_USE_WINDOW_MODE")
smoke.environment = env
try smoke.run()
func sample() {
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.01))
    observe(workspace.frontmostApplication)
}
while smoke.isRunning { sample() }
let grace = Date(timeIntervalSinceNow: 0.3)
while Date() < grace { sample() }
center.removeObserver(observer)
print("macOS foreground application changes: \(switches), Chrome/Edge activations: \(browserActivations)")
if smoke.terminationStatus != 0 { exit(smoke.terminationStatus) }
exit(browserActivations == 0 ? 0 : 1)
