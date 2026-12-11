import Foundation

// Signed launchd runner for ssh-tunnel-companion (Layer 2).
//
// WHY: System Settings > General > Login Items & Extensions labels each background row by the
// executable launchd starts. libexec/ssh-tunnel-companion-runner is a bash script, so the row read as
// an unsigned script (or as "bash"). This compiled Mach-O carries its own ad-hoc signing identifier
// (com.cc-skills.ssh-tunnel-companion-runner), so the row names the tunnel.
//
// WHAT IT RUNS: argv[1], the bash script libexec/ssh-tunnel-companion-runner (the plist passes its
// path), exec'd as itself so its shebang picks bash exactly as before; the rest of argv is passed on.
// The script keeps the tunnel host, the forwards and the ssh options, and execs ssh in turn, so
// launchd's pid stays the ssh pid and KeepAlive still supervises the tunnel itself.
//
// DRY CHECK: `<runner> --runner-dry-run <script> [args]` prints the command it would exec as one JSON
// line and exits 0 when <script> is an executable file, 1 when not. Nothing runs.
//
// BUILT BY scripts/install.sh into "~/Library/Application Support/ssh-tunnel-companion/" (swiftc, then
// codesign -s - -i com.cc-skills.ssh-tunnel-companion-runner), as a new file renamed into place.

let runnerName = URL(fileURLWithPath: CommandLine.arguments[0]).lastPathComponent
var forwarded = Array(CommandLine.arguments.dropFirst())
let dryRun = forwarded.first == "--runner-dry-run"
if dryRun { forwarded.removeFirst() }
let script = forwarded.first ?? ""
let ok = !script.isEmpty && FileManager.default.isExecutableFile(atPath: script)

if dryRun {
    let json = try! JSONSerialization.data(withJSONObject: ["runner": runnerName, "exec": forwarded, "ok": ok], options: [.sortedKeys, .withoutEscapingSlashes])
    print(String(decoding: json, as: UTF8.self))
    exit(ok ? 0 : 1)
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("[\(runnerName)] FATAL: \(message)\n".utf8))
    exit(1)
}
guard ok else { fail(script.isEmpty ? "no script given (the plist passes libexec/ssh-tunnel-companion-runner)" : "not an executable file: \(script)") }
execv(script, forwarded.map { strdup($0) } + [nil])
fail("execv failed: \(String(cString: strerror(errno)))")
