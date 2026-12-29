import CoreGraphics
import Foundation
let target = Int(CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "0") ?? 0
guard let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] else { exit(1) }
for w in list {
    let pid = w[kCGWindowOwnerPID as String] as? Int ?? 0
    if target != 0 && pid != target { continue }
    let num = w[kCGWindowNumber as String] as? Int ?? 0
    let owner = w[kCGWindowOwnerName as String] as? String ?? ""
    let name = w[kCGWindowName as String] as? String ?? ""
    let layer = w[kCGWindowLayer as String] as? Int ?? 0
    let onscreen = w[kCGWindowIsOnscreen as String] as? Bool ?? false
    let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
    let bw = b["Width"] ?? "?", bh = b["Height"] ?? "?", bx = b["X"] ?? "?", by = b["Y"] ?? "?"
    print("pid=\(pid) win=\(num) layer=\(layer) onscreen=\(onscreen) owner=\(owner) name=\(name) bounds=\(bx),\(by) \(bw)x\(bh)")
}
