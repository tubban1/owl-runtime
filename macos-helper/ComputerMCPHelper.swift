import Foundation
import AppKit
import ApplicationServices
import CoreGraphics
import Vision
import Darwin

struct HelperError: Error, CustomStringConvertible {
    let message: String
    var description: String { message }
}

func writeJSON(_ object: Any) {
    let data = try! JSONSerialization.data(withJSONObject: object, options: [])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
}

func fail(_ message: String) -> Never {
    writeJSON(["ok": false, "error": message])
    exit(1)
}

func asDict(_ any: Any?) -> [String: Any] {
    any as? [String: Any] ?? [:]
}

func getString(_ dict: [String: Any], _ key: String) -> String? {
    dict[key] as? String
}

func getDouble(_ dict: [String: Any], _ key: String) -> Double? {
    if let n = dict[key] as? NSNumber { return n.doubleValue }
    return nil
}

func getInt(_ dict: [String: Any], _ key: String) -> Int? {
    if let n = dict[key] as? NSNumber { return n.intValue }
    return nil
}

func accessibilityTrusted(prompt: Bool) -> Bool {
    if prompt {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        return AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    }
    return AXIsProcessTrusted()
}

func screenCaptureAllowed(request: Bool) -> Bool {
    if #available(macOS 10.15, *) {
        return request ? CGRequestScreenCaptureAccess() : CGPreflightScreenCaptureAccess()
    }
    return true
}

func helperStatus(prompt: Bool = false) -> [String: Any] {
    return [
        "ok": true,
        "bundleIdentifier": Bundle.main.bundleIdentifier ?? "fan.fde.owl.helper",
        "executable": CommandLine.arguments.first ?? "",
        "pid": ProcessInfo.processInfo.processIdentifier,
        "accessibilityTrusted": accessibilityTrusted(prompt: prompt),
        "nativeDesktopProtocol": 2,
        "screenCaptureAllowed": screenCaptureAllowed(request: false),
        "version": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
    ]
}

func runningApp(named name: String?) -> NSRunningApplication? {
    if let name = name, !name.isEmpty {
        let matches=NSWorkspace.shared.runningApplications.filter {
            ($0.localizedName ?? "").caseInsensitiveCompare(name) == .orderedSame ||
            ($0.bundleIdentifier ?? "").caseInsensitiveCompare(name) == .orderedSame
        }
        return matches.count==1 ? matches[0] : nil
    }
    return NSWorkspace.shared.frontmostApplication
}

func applicationElement(named name: String?) throws -> (NSRunningApplication, AXUIElement) {
    guard accessibilityTrusted(prompt: false) else {
        throw HelperError(message: "OWL LAB Helper does not have macOS Accessibility permission.")
    }
    guard let app = runningApp(named: name) else {
        throw HelperError(message: "Application not found.")
    }
    return (app, AXUIElementCreateApplication(app.processIdentifier))
}

func copyAX(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    return err == .success ? value : nil
}

func axString(_ value: CFTypeRef?) -> String {
    guard let value else { return "" }
    if CFGetTypeID(value) == CFStringGetTypeID() {
        return value as! String
    }
    if CFGetTypeID(value) == CFNumberGetTypeID() {
        return String(describing: value)
    }
    if CFGetTypeID(value) == CFBooleanGetTypeID() {
        return CFBooleanGetValue((value as! CFBoolean)) ? "true" : "false"
    }
    return ""
}

func axPoint(_ value: CFTypeRef?) -> CGPoint? {
    guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    let ax = unsafeBitCast(value, to: AXValue.self)
    guard AXValueGetType(ax) == .cgPoint else { return nil }
    var point = CGPoint.zero
    return AXValueGetValue(ax, .cgPoint, &point) ? point : nil
}

func axSize(_ value: CFTypeRef?) -> CGSize? {
    guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    let ax = unsafeBitCast(value, to: AXValue.self)
    guard AXValueGetType(ax) == .cgSize else { return nil }
    var size = CGSize.zero
    return AXValueGetValue(ax, .cgSize, &size) ? size : nil
}

func focusedWindow(_ appElement: AXUIElement) -> AXUIElement? {
    if let focused = copyAX(appElement,kAXFocusedWindowAttribute as String),CFGetTypeID(focused)==AXUIElementGetTypeID() {
        return unsafeBitCast(focused,to:AXUIElement.self)
    }
    if let windows=copyAX(appElement,kAXWindowsAttribute as String) as? [AXUIElement],windows.count==1 {
        return windows[0]
    }
    return nil
}
func elementRecord(_ element: AXUIElement, index: Int, parent:Int?, depth:Int) -> [String: Any] {
    let position=axPoint(copyAX(element,kAXPositionAttribute as String))
    let size=axSize(copyAX(element,kAXSizeAttribute as String))
    let role=axString(copyAX(element,kAXRoleAttribute as String))
    let subrole=axString(copyAX(element,kAXSubroleAttribute as String))
    let sensitive=subrole==(kAXSecureTextFieldSubrole as String)
    var rawActions:CFArray?
    let actions=AXUIElementCopyActionNames(element,&rawActions) == .success ?
        Array((rawActions as? [String] ?? []).prefix(32)) : []
    var editable:DarwinBoolean=false
    let writable=AXUIElementIsAttributeSettable(element,kAXValueAttribute as CFString,&editable) == .success && editable.boolValue
    return [
        "index":index,"parentIndex":parent as Any,"depth":depth,
        "role":role,"subrole":subrole,
        "name":axString(copyAX(element,kAXTitleAttribute as String)),
        "description":sensitive ? "" : axString(copyAX(element,kAXDescriptionAttribute as String)),
        "value":sensitive ? "" : axString(copyAX(element,kAXValueAttribute as String)),
        "sensitive":sensitive,"enabled":axString(copyAX(element,kAXEnabledAttribute as String)),
        "selected":axString(copyAX(element,kAXSelectedAttribute as String)),
        "actions":actions,"editable":writable && !sensitive,
        "x":position?.x as Any,"y":position?.y as Any,"width":size?.width as Any,"height":size?.height as Any
    ]
}
func uiTree(appName: String?,maxElements:Int,maxDepth:Int) throws -> [String:Any] {
    let (app,appElement)=try applicationElement(named:appName)
    guard let root=focusedWindow(appElement) else {throw HelperError(message:"DESKTOP_TARGET_NOT_FOUND_OR_AMBIGUOUS")}
    var records=[[String:Any]]()
    var queue:[(AXUIElement,Int,Int?)]=[(root,0,nil)]
    var cursor=0,truncated=false
    while cursor<queue.count && records.count<maxElements {
        let (element,depth,parent)=queue[cursor];cursor+=1
        let index=records.count+1
        records.append(elementRecord(element,index:index,parent:parent,depth:depth))
        if let children=copyAX(element,kAXChildrenAttribute as String) as? [AXUIElement],!children.isEmpty {
            if depth>=maxDepth {truncated=true;continue}
            for child in children {
                if queue.count>=maxElements*3 {truncated=true;break}
                queue.append((child,depth+1,index))
            }
        }
    }
    guard let current=focusedWindow(appElement),CFEqual(root,current),
          let actual=NSRunningApplication(processIdentifier:app.processIdentifier),
          processStart(actual)==processStart(app) else {throw HelperError(message:"DESKTOP_UI_TARGET_CHANGED")}
    return ["app":app.localizedName ?? "","bundleIdentifier":app.bundleIdentifier ?? "",
        "pid":app.processIdentifier,"elements":records,"truncated":truncated || cursor<queue.count,
        "elementReferenceScope":"observation-only; indices are not durable"]
}

// Semantic action is performed on the re-resolved accessibility element, never
// on its center coordinate. Ambiguous or incomplete search fails closed.
func pressAccessibleElement(_ args: [String: Any]) throws -> [String: Any] {
    guard let query = getString(args,"query"), !query.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty,
          let name = getString(args,"app_name"), !name.isEmpty else {
        throw HelperError(message:"DESKTOP_EXPLICIT_APP_REQUIRED")
    }
    let (app, root) = try applicationElement(named:name)
    guard app.localizedName?.caseInsensitiveCompare(name) == .orderedSame ||
          app.bundleIdentifier?.caseInsensitiveCompare(name) == .orderedSame,
          let window = focusedWindow(root) else { throw HelperError(message:"DESKTOP_TARGET_NOT_FOUND") }
    var queue: [AXUIElement] = [window]
    var matches: [AXUIElement] = []
    var cursor = 0
    let needle = query.lowercased()
    while cursor < queue.count && cursor < 1000 {
        let item = queue[cursor]; cursor += 1
        let labels = [kAXTitleAttribute,kAXDescriptionAttribute,kAXRoleAttribute].map { axString(copyAX(item,$0 as String)).lowercased() }
        var actions: CFArray?
        if labels.contains(needle), AXUIElementCopyActionNames(item,&actions) == .success,
           (actions as? [String])?.contains(kAXPressAction as String) == true { matches.append(item) }
        if let children = copyAX(item,kAXChildrenAttribute as String) as? [AXUIElement] {
            if queue.count + children.count > 1000 { throw HelperError(message:"DESKTOP_UI_QUERY_INCOMPLETE") }
            queue.append(contentsOf:children)
        }
    }
    guard cursor == queue.count, matches.count == 1, (getInt(args,"match_index") ?? 0) == 0 else {
        throw HelperError(message:"DESKTOP_ELEMENT_MISSING_OR_AMBIGUOUS")
    }
    let item = matches[0]
    guard let enabled = copyAX(item,kAXEnabledAttribute as String), axString(enabled) == "true",
          let currentWindow = focusedWindow(root), CFEqual(window,currentWindow) else {
        throw HelperError(message:"DESKTOP_ELEMENT_STALE_OR_DISABLED")
    }
    let status = AXUIElementPerformAction(item,kAXPressAction as CFString)
    guard status == .success else { throw HelperError(message:"DESKTOP_SEMANTIC_OUTCOME_UNCERTAIN") }
    return ["app":app.localizedName ?? name,"pid":app.processIdentifier,"method":"accessibility-press","dispatched":true,"businessOutcomeVerified":false]
}

func launchApp(_ name: String) throws {
    if let app = runningApp(named: name) {
        app.activate(options: [])
        return
    }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = ["-a", name]
    try process.run()
    process.waitUntilExit()
    if process.terminationStatus != 0 {
        throw HelperError(message: "Could not open application: \(name)")
    }
}

func sendMouseClick(x: Double, y: Double) throws {
    guard accessibilityTrusted(prompt: false) else {
        throw HelperError(message: "Accessibility permission is required for mouse input.")
    }
    let point = CGPoint(x: x, y: y)
    guard
        let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
        let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)
    else {
        throw HelperError(message: "Could not create mouse events.")
    }
    down.post(tap: .cghidEventTap)
    usleep(30_000)
    up.post(tap: .cghidEventTap)
}


 // Window references use OS identity, not title matching. Geometry is in
 // CoreGraphics desktop points (not screenshot pixels).
func nativeWindowRows(onScreenOnly: Bool) throws -> [[String: Any]] {
    guard screenCaptureAllowed(request: false) else {
        throw HelperError(message: "DESKTOP_SCREEN_PERMISSION_REQUIRED")
    }
    let options: CGWindowListOption = onScreenOnly ? [.optionOnScreenOnly, .excludeDesktopElements] : [.optionAll, .excludeDesktopElements]
    guard let rows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        throw HelperError(message: "DESKTOP_WINDOW_ENUMERATION_FAILED")
    }
    return rows
}
func windowRect(_ row: [String: Any]) -> CGRect? {
    guard let bounds = row[kCGWindowBounds as String] as? NSDictionary else { return nil }
    return CGRect(dictionaryRepresentation: bounds)
}
func windowPID(_ row: [String: Any]) -> pid_t? {
    return (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
}
func windowNumber(_ row: [String: Any]) -> UInt32? {
    return (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value
}
func processStart(_ app: NSRunningApplication) -> String? {
    guard let date = app.launchDate else { return nil }
    return String(Int64(date.timeIntervalSince1970 * 1000))
}
func nativeWindowReferences(_ name: String?) throws -> [String: Any] {
    let foreground = NSWorkspace.shared.frontmostApplication?.processIdentifier
    var windows: [[String: Any]] = []
    for row in try nativeWindowRows(onScreenOnly: true) {
        guard let pid = windowPID(row), let id = windowNumber(row),
              let rect = windowRect(row), rect.width > 0, rect.height > 0,
              let app = NSRunningApplication(processIdentifier: pid), let start = processStart(app),
              ((row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) > 0 else { continue }
        if let name, !name.isEmpty,
           app.localizedName?.caseInsensitiveCompare(name) != .orderedSame,
           app.bundleIdentifier?.caseInsensitiveCompare(name) != .orderedSame { continue }
        let bounds: [String: Any] = ["x": rect.origin.x, "y": rect.origin.y, "width": rect.width, "height": rect.height]
        let target: [String: Any] = ["pid": pid, "window_id": String(id), "process_start": start, "bounds": bounds]
        windows.append(["app": app.localizedName ?? "", "title": row[kCGWindowName as String] as? String ?? "",
                        "bundleIdentifier": app.bundleIdentifier ?? "", "target": target,
                        "frontmost": foreground == pid, "visible": true,
                        "layer": (row[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0])
        if windows.count >= 200 { break }
    }
    return ["windows": windows, "coordinateSpace": "desktop", "coordinateUnit": "coregraphics-point", "visibleWindowsOnly": true, "truncated": windows.count >= 200]
}
func pointerPoint(_ raw: Any?) throws -> CGPoint {
    let data = asDict(raw)
    guard let x = getDouble(data, "x"), let y = getDouble(data, "y"),
          x.isFinite, y.isFinite, abs(x) <= 1_000_000, abs(y) <= 1_000_000 else {
        throw HelperError(message: "DESKTOP_INVALID_COORDINATE")
    }
    return CGPoint(x: x, y: y)
}
func validatePointerTarget(_ target: [String: Any], point: CGPoint) throws {
    guard let pid = getInt(target, "pid"), pid > 0, pid <= Int(Int32.max),
          let idString = getString(target, "window_id"), let id = UInt32(idString),
          let start = getString(target, "process_start"),
          let app = NSRunningApplication(processIdentifier: pid_t(pid)),
          processStart(app) == start,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(pid) else {
        throw HelperError(message: "DESKTOP_TARGET_STALE_OR_NOT_FOREGROUND")
    }
    let b = asDict(target["bounds"])
    guard let x = getDouble(b,"x"), let y = getDouble(b,"y"),
          let w = getDouble(b,"width"), let h = getDouble(b,"height"),
          [x,y,w,h].allSatisfy({ $0.isFinite }), w > 0, h > 0 else {
        throw HelperError(message: "DESKTOP_TARGET_INVALID")
    }
    let rows = try nativeWindowRows(onScreenOnly: true)
    guard let row = rows.first(where: { windowNumber($0) == id && windowPID($0) == pid_t(pid) }),
          let rect = windowRect(row),
          abs(rect.origin.x-x) <= 0.5, abs(rect.origin.y-y) <= 0.5,
          abs(rect.width-w) <= 0.5, abs(rect.height-h) <= 0.5,
          rect.contains(point) else { throw HelperError(message: "DESKTOP_TARGET_GEOMETRY_CHANGED") }
    // CGWindow list is front-to-back. Do not click through another window or
    // a newly opened menu/dialog. A new observation is required.
    guard let hit = rows.first(where: {
        ((($0[kCGWindowAlpha as String] as? NSNumber)?.doubleValue) ?? 1) > 0 &&
        windowRect($0)?.contains(point) == true
    }), windowNumber(hit) == id, windowPID(hit) == pid_t(pid) else {
        throw HelperError(message: "DESKTOP_TARGET_OCCLUDED_OR_CHANGED")
    }
}
func pointerFlags(_ raw: Any?) throws -> CGEventFlags {
    let mods = raw as? [String] ?? []
    guard mods.count <= 4, Set(mods).count == mods.count else { throw HelperError(message:"DESKTOP_INVALID_MODIFIER") }
    var flags: CGEventFlags = []
    for m in mods {
        switch m {
        case "command": flags.insert(.maskCommand)
        case "option": flags.insert(.maskAlternate)
        case "control": flags.insert(.maskControl)
        case "shift": flags.insert(.maskShift)
        default: throw HelperError(message:"DESKTOP_INVALID_MODIFIER")
        }
    }
    return flags
}
func pointerGesture(_ args: [String: Any]) throws -> [String: Any] {
    guard accessibilityTrusted(prompt: false) else { throw HelperError(message: "DESKTOP_ACCESSIBILITY_PERMISSION_REQUIRED") }
    guard getString(args,"coordinate_space") == "desktop",
          let kind = getString(args,"kind"),
          ["click","move","scroll","drag","hold"].contains(kind) else {
        throw HelperError(message:"DESKTOP_INVALID_POINTER_GESTURE")
    }
    let target = asDict(args["target"])
    let flags = try pointerFlags(args["modifiers"])
    let buttonName = getString(args,"button") ?? "left"
    let button: CGMouseButton
    let downType, upType, dragType: CGEventType
    switch buttonName {
    case "left": button = .left; downType = .leftMouseDown; upType = .leftMouseUp; dragType = .leftMouseDragged
    case "right": button = .right; downType = .rightMouseDown; upType = .rightMouseUp; dragType = .rightMouseDragged
    case "middle": button = .center; downType = .otherMouseDown; upType = .otherMouseUp; dragType = .otherMouseDragged
    default: throw HelperError(message:"DESKTOP_INVALID_POINTER_BUTTON")
    }
    let heldFlags=CGEventSource.flagsState(.combinedSessionState)
    guard heldFlags.intersection([.maskCommand,.maskAlternate,.maskControl,.maskShift]).isEmpty else {
        throw HelperError(message:"DESKTOP_USER_MODIFIER_HELD")
    }
    if [CGMouseButton.left,.right,.center].contains(where: { CGEventSource.buttonState(.combinedSessionState, button: $0) }) {
        throw HelperError(message:"DESKTOP_POINTER_ALREADY_HELD")
    }
    let path = kind == "drag" ? try (args["path"] as? [Any] ?? []).map(pointerPoint) : [try pointerPoint(args["point"])]
    guard !path.isEmpty, path.count <= 32, kind != "drag" || path.count >= 2 else { throw HelperError(message:"DESKTOP_INVALID_POINTER_PATH") }
    for point in path { try validatePointerTarget(target, point: point) }
    func event(_ type: CGEventType, _ point: CGPoint, count: Int = 1) throws -> CGEvent {
        guard let event = CGEvent(mouseEventSource:nil,mouseType:type,mouseCursorPosition:point,mouseButton:button) else {
            throw HelperError(message:"DESKTOP_POINTER_EVENT_CREATION_FAILED")
        }
        event.flags = flags
        event.setIntegerValueField(.mouseEventClickState,value:Int64(count))
        return event
    }
    var dispatched = false
    var last = path[0]
    do {
        if kind == "move" {
            let ms = getInt(args,"dwell_ms") ?? 0
            guard ms >= 0 && ms <= 1000 else { throw HelperError(message:"DESKTOP_POINTER_DURATION_INVALID") }
            try validatePointerTarget(target,point:last)
            try event(.mouseMoved,last).post(tap:.cghidEventTap); dispatched = true
            usleep(useconds_t(ms*1000))
        } else if kind == "scroll" {
            let dx = getInt(args,"delta_x") ?? 0, dy = getInt(args,"delta_y") ?? 0
            let unit = getString(args,"unit") ?? ""
            guard dx >= -1200 && dx <= 1200 && dy >= -1200 && dy <= 1200, dx != 0 || dy != 0, ["line","pixel"].contains(unit),
                  let scroll = CGEvent(scrollWheelEvent2Source:nil,units:unit == "pixel" ? .pixel : .line,
                    wheelCount:2,wheel1:Int32(dy),wheel2:Int32(dx),wheel3:0) else {
                throw HelperError(message:"DESKTOP_INVALID_SCROLL")
            }
            scroll.flags = flags; scroll.location = last
            try validatePointerTarget(target,point:last)
            try event(.mouseMoved,last).post(tap:.cghidEventTap); dispatched = true
            try validatePointerTarget(target,point:last)
            scroll.post(tap:.cghidEventTap)
        } else if kind == "click" {
            let count = getInt(args,"click_count") ?? 1
            guard count >= 1 && count <= 3 else { throw HelperError(message:"DESKTOP_INVALID_CLICK_COUNT") }
            for index in 1...count {
                let down = try event(downType,last,count:index), up = try event(upType,last,count:index)
                try validatePointerTarget(target,point:last)
                down.post(tap:.cghidEventTap); dispatched = true
                usleep(20_000); up.post(tap:.cghidEventTap)
                if index < count { usleep(70_000) }
            }
        } else {
            let ms = kind == "hold" ? (getInt(args,"hold_ms") ?? 0) : (getInt(args,"step_ms") ?? 20)
            guard kind == "hold" ? (ms >= 20 && ms <= 1000) : (ms >= 10 && ms <= 40) else {
                throw HelperError(message:"DESKTOP_POINTER_DURATION_INVALID")
            }
            let down = try event(downType,last)
            let release = try event(upType,last)
            try validatePointerTarget(target,point:last)
            down.post(tap:.cghidEventTap); dispatched = true
            // Every locally dispatched down has a preconstructed release.
            defer { release.location = last; release.post(tap:.cghidEventTap) }
            if kind == "hold" { usleep(useconds_t(ms*1000)); try validatePointerTarget(target,point:last) }
            else {
                for point in path.dropFirst() {
                    try validatePointerTarget(target,point:point)
                    try event(dragType,point).post(tap:.cghidEventTap)
                    last = point; usleep(useconds_t(ms*1000))
                }
            }
        }
    } catch {
        if dispatched { throw HelperError(message:"DESKTOP_POINTER_OUTCOME_UNCERTAIN") }
        throw error
    }
    return ["dispatched":true,"kind":kind,"method":"coregraphics","target":target,"coordinateUnit":"coregraphics-point","businessOutcomeVerified":false]
}

func keyCode(_ key: String) -> CGKeyCode? {
    let map: [String: CGKeyCode] = [
        "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51,
        "backspace": 51, "escape": 53, "left": 123, "right": 124,
        "down": 125, "up": 126, "pageup": 116, "pagedown": 121,
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7,
        "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
        "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22,
        "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
        "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37,
        "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
        "n": 45, "m": 46, ".": 47
    ]
    return map[key.lowercased()]
}

func sendKey(_ key: String, modifiers: [String]) throws {
    guard accessibilityTrusted(prompt: false) else {
        throw HelperError(message: "Accessibility permission is required for keyboard input.")
    }
    guard let code = keyCode(key) else {
        throw HelperError(message: "Unsupported key: \(key)")
    }

    var flags: CGEventFlags = []
    for modifier in modifiers {
        switch modifier.lowercased() {
        case "command": flags.insert(.maskCommand)
        case "option": flags.insert(.maskAlternate)
        case "control": flags.insert(.maskControl)
        case "shift": flags.insert(.maskShift)
        default: break
        }
    }

    guard
        let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
        let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
    else {
        throw HelperError(message: "Could not create keyboard events.")
    }
    down.flags = flags
    up.flags = flags
    down.post(tap: .cghidEventTap)
    usleep(20_000)
    up.post(tap: .cghidEventTap)
}

func runScreenshot(path: String, region: CGRect?) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    guard screenCaptureAllowed(request:false) else {throw HelperError(message:"DESKTOP_SCREEN_PERMISSION_REQUIRED")}
    var args = ["-x","-t","png"]
    if let region {
        args.append("-R\(Int(region.origin.x)),\(Int(region.origin.y)),\(Int(region.size.width)),\(Int(region.size.height))")
    }
    args.append(path)
    process.arguments = args
    let pipe = Pipe()
    process.standardError = pipe
    try process.run()
    process.waitUntilExit()
    if process.terminationStatus != 0 {
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        let message = String(data: data, encoding: .utf8) ?? "screencapture failed"
        throw HelperError(message: message.trimmingCharacters(in: .whitespacesAndNewlines))
    }
    guard let size=(try FileManager.default.attributesOfItem(atPath:path)[.size]) as? NSNumber,size.int64Value>0 else {
        throw HelperError(message:"DESKTOP_CAPTURE_ARTIFACT_MISSING")
    }
}

// Resolve the raw foreground process to an enclosing running main app by
// canonical bundle containment, not helper-name heuristics. A separate window
// observation must also establish that an associated window is frontmost.
func mainApplication(_ app:NSRunningApplication) -> NSRunningApplication {
    guard let child=app.bundleURL?.resolvingSymlinksInPath().standardizedFileURL.path else {return app}
    let ancestors=NSWorkspace.shared.runningApplications.filter{candidate in
        guard candidate.processIdentifier != app.processIdentifier,
              candidate.activationPolicy == .regular,
              let root=candidate.bundleURL?.resolvingSymlinksInPath().standardizedFileURL.path else {return false}
        return child.hasPrefix(root+"/")
    }.sorted{($0.bundleURL?.path.count ?? 0)>($1.bundleURL?.path.count ?? 0)}
    return ancestors.first ?? app
}
func frontmostIdentity() throws -> [String:Any] {
    guard let raw=NSWorkspace.shared.frontmostApplication else {throw HelperError(message:"DESKTOP_FOREGROUND_UNAVAILABLE")}
    let app=mainApplication(raw)
    var result:[String:Any]=["app":app.localizedName ?? "","bundleIdentifier":app.bundleIdentifier ?? "",
        "pid":app.processIdentifier,"process_start":processStart(app) ?? "",
        "rawForegroundApp":raw.localizedName ?? "","rawForegroundPid":raw.processIdentifier,
        "rawForegroundBundleIdentifier":raw.bundleIdentifier ?? "",
        "association":app.processIdentifier==raw.processIdentifier ? "same-process":"nested-app-bundle",
        "foregroundWindowVerified":false]
    guard screenCaptureAllowed(request:false),
          let rows=CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]],
          let first=rows.first(where:{row in
              (row[kCGWindowLayer as String] as? NSNumber)?.intValue==0 &&
              ((row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1)>0 &&
              (windowRect(row)?.width ?? 0)>1 && (windowRect(row)?.height ?? 0)>1
          }),let pid=windowPID(first),let owner=NSRunningApplication(processIdentifier:pid),
          mainApplication(owner).processIdentifier==app.processIdentifier else{return result}
    result["foregroundWindowVerified"]=true
    result["foregroundWindowId"]=String(windowNumber(first) ?? 0)
    result["foregroundWindowPid"]=pid
    return result
}
func primaryWindowInfo(appName: String?) throws -> (CGWindowID, CGRect, String) {
    guard let app = runningApp(named: appName) else {
        throw HelperError(message: "Application not found.")
    }
    guard let raw = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID)
        as? [[String: Any]]
    else {
        throw HelperError(message: "Could not enumerate macOS windows.")
    }

    let pid = app.processIdentifier
    let candidates: [(CGWindowID, CGRect, String)] = raw.compactMap { info in
        guard
            let ownerPid = info[kCGWindowOwnerPID as String] as? NSNumber,
            ownerPid.int32Value == pid,
            let number = info[kCGWindowNumber as String] as? NSNumber,
            let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
            let bounds = CGRect(dictionaryRepresentation: boundsDict)
        else {
            return nil
        }

        let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
        guard layer == 0, alpha > 0, bounds.width > 100, bounds.height > 100 else {
            return nil
        }
        let name = info[kCGWindowName as String] as? String ?? ""
        return (CGWindowID(number.uint32Value), bounds, name)
    }

    guard candidates.count==1,let only=candidates.first else {
        throw HelperError(message:candidates.isEmpty ? "DESKTOP_CAPTURE_WINDOW_NOT_FOUND":"DESKTOP_CAPTURE_WINDOW_AMBIGUOUS")
    }
    return only
}

func runWindowScreenshot(path: String, appName: String?) throws -> [String: Any] {
    guard screenCaptureAllowed(request:false) else {throw HelperError(message:"DESKTOP_SCREEN_PERMISSION_REQUIRED")}
    let (windowID, bounds, windowName) = try primaryWindowInfo(appName: appName)
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    process.arguments = ["-x", "-t", "png", "-l", String(windowID), path]
    let pipe = Pipe()
    process.standardError = pipe
    try process.run()
    process.waitUntilExit()
    if process.terminationStatus != 0 {
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        let message = String(data: data, encoding: .utf8) ?? "screencapture failed"
        throw HelperError(message: message.trimmingCharacters(in: .whitespacesAndNewlines))
    }
    guard let size=(try FileManager.default.attributesOfItem(atPath:path)[.size]) as? NSNumber,size.int64Value>0 else {
        throw HelperError(message:"DESKTOP_CAPTURE_ARTIFACT_MISSING")
    }
    return [
        "path": path,
        "windowId": windowID,
        "windowName": windowName,
        "x": bounds.origin.x,
        "y": bounds.origin.y,
        "width": bounds.size.width,
        "height": bounds.size.height
    ]
}

func recognizeText(path: String, languages: [String]) throws -> [[String: Any]] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    if !languages.isEmpty {
        request.recognitionLanguages = languages
    }

    let handler = VNImageRequestHandler(url: URL(fileURLWithPath: path), options: [:])
    try handler.perform([request])

    return (request.results ?? []).compactMap { observation in
        guard let candidate = observation.topCandidates(1).first else {
            return nil
        }
        let box = observation.boundingBox
        return [
            "text": candidate.string,
            "confidence": candidate.confidence,
            "x": box.origin.x,
            "y": box.origin.y,
            "width": box.size.width,
            "height": box.size.height
        ]
    }
}

func requestPermissions() {
    _ = accessibilityTrusted(prompt: true)
    _ = screenCaptureAllowed(request: true)
    writeJSON(helperStatus(prompt: false))
}


func argumentValue(_ name: String, in args: [String]) -> String? {
    for (index, value) in args.enumerated() {
        if value == name, index + 1 < args.count {
            return args[index + 1]
        }
        let prefix = name + "="
        if value.hasPrefix(prefix) {
            return String(value.dropFirst(prefix.count))
        }
    }
    return nil
}

func defaultSocketPath() -> String {
    let environment = ProcessInfo.processInfo.environment
    let home = FileManager.default.homeDirectoryForCurrentUser.path

    if let socket = environment["OWL_HELPER_SOCKET"], !socket.isEmpty {
        return socket
    }
    if let socket = environment["COMPUTER_MCP_HELPER_SOCKET"], !socket.isEmpty {
        return socket
    }
    if let stateRoot = environment["OWL_STATE_ROOT"], !stateRoot.isEmpty {
        return URL(fileURLWithPath: stateRoot)
            .appendingPathComponent("helper.sock").path
    }

    // Keep the historical fallback for standalone/legacy installs. OWL Runtime
    // passes an explicit --socket path, so current Runtime instances do not
    // depend on this fallback.
    return home + "/.computer-mcp/helper.sock"
}

func ensureSocketDirectory(_ socketPath: String) throws {
    let directory = URL(fileURLWithPath: socketPath).deletingLastPathComponent()
    try FileManager.default.createDirectory(
        at: directory,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
    )
}

func makeUnixListener(path: String) throws -> Int32 {
    try ensureSocketDirectory(path)
    unlink(path)

    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    if fd < 0 {
        throw HelperError(message: "Could not create helper Unix socket.")
    }

    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)

    let pathBytes = path.utf8CString
    if pathBytes.count > MemoryLayout.size(ofValue: address.sun_path) {
        close(fd)
        throw HelperError(message: "Helper Unix socket path is too long.")
    }

    let sunPathCapacity = MemoryLayout.size(ofValue: address.sun_path)
    withUnsafeMutablePointer(to: &address.sun_path) { pointer in
        pointer.withMemoryRebound(
            to: CChar.self,
            capacity: sunPathCapacity
        ) { destination in
            for index in 0..<pathBytes.count {
                destination[index] = pathBytes[index]
            }
        }
    }

    let bindResult = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }

    if bindResult != 0 {
        let message = String(cString: strerror(errno))
        close(fd)
        throw HelperError(message: "Could not bind helper Unix socket: " + message)
    }

    chmod(path, mode_t(0o600))

    if listen(fd, 16) != 0 {
        let message = String(cString: strerror(errno))
        close(fd)
        throw HelperError(message: "Could not listen on helper Unix socket: " + message)
    }

    return fd
}

func readRequestLine(fd: Int32, maxBytes: Int = 8 * 1024 * 1024) throws -> Data {
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)

    while data.count < maxBytes {
        let count = Darwin.read(fd, &buffer, buffer.count)
        if count < 0 {
            if errno == EINTR { continue }
            throw HelperError(message: "Helper socket read failed.")
        }
        if count == 0 { break }

        if let newlineIndex = buffer.prefix(count).firstIndex(of: 0x0A) {
            data.append(buffer, count: newlineIndex)
            return data
        }
        data.append(buffer, count: count)
    }

    if data.count >= maxBytes {
        throw HelperError(message: "Helper request exceeded size limit.")
    }
    return data
}

func writeResponse(fd: Int32, object: Any) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else {
        return
    }
    var output = data
    output.append(0x0A)
    output.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return }
        var sent = 0
        while sent < raw.count {
            let count = Darwin.write(fd, base.advanced(by: sent), raw.count - sent)
            if count <= 0 { break }
            sent += count
        }
    }
}

func serve(socketPath: String) throws -> Never {
    // Take an OS-level, nonblocking lock BEFORE unlinking the Unix socket.
    // Previously simultaneous --serve processes could all unlink/rebind the
    // same path, orphaning the original listener and spawning helper storms.
    // Keep this separate lock file: removing it would split the lock inode.
    try ensureSocketDirectory(socketPath)
    let lockFd = open(socketPath + ".lock", O_CREAT | O_RDWR | O_NOFOLLOW, mode_t(0o600))
    if lockFd < 0 {
        throw HelperError(message: "Could not open helper single-instance lock.")
    }
    if flock(lockFd, LOCK_EX | LOCK_NB) != 0 {
        close(lockFd)
        throw HelperError(message: "Helper already serves this socket path.")
    }
    let listener: Int32
    do {
        listener = try makeUnixListener(path: socketPath)
    } catch {
        close(lockFd)
        throw error
    }
    defer {
        close(listener)
        unlink(socketPath)
        close(lockFd)
    }

    signal(SIGPIPE, SIG_IGN)

    while true {
        let client = accept(listener, nil, nil)
        if client < 0 {
            if errno == EINTR { continue }
            throw HelperError(message: "Helper Unix socket accept failed.")
        }

        autoreleasepool {
            do {
                let data = try readRequestLine(fd: client)
                let object = try JSONSerialization.jsonObject(with: data, options: [])
                guard let request = object as? [String: Any] else {
                    throw HelperError(message: "Request must be a JSON object.")
                }
                let result = try handle(request)
                writeResponse(fd: client, object: ["ok": true, "result": result])
            } catch {
                writeResponse(
                    fd: client,
                    object: ["ok": false, "error": String(describing: error)]
                )
            }
            close(client)
        }
    }
}

// Pasteboard state is observed in one native request. The general pasteboard
// has no OS-level compare-and-swap; recheck immediately before mutation and
// report uncertain outcomes instead of silently overwriting newer content.
let clipboardLimit = 4 * 1024 * 1024
func clipboardSnapshot(_ pb: NSPasteboard) throws -> [String: Any] {
    let count = pb.changeCount
    var total = 0
    var fields = 0
    var types = Set<String>()
    var rows = [[[String: Any]]]()
    for item in pb.pasteboardItems ?? [] {
        guard rows.count < 64 else { throw HelperError(message:"DESKTOP_CLIPBOARD_SNAPSHOT_LIMIT") }
        var row = [[String: Any]]()
        for type in item.types {
            fields += 1
            guard fields <= 256, type.rawValue.utf8.count <= 512,
                  let data = item.data(forType:type) else {
                throw HelperError(message:"DESKTOP_CLIPBOARD_SNAPSHOT_INCOMPLETE")
            }
            guard data.count <= clipboardLimit - total else { throw HelperError(message:"DESKTOP_CLIPBOARD_SNAPSHOT_LIMIT") }
            total += data.count; types.insert(type.rawValue)
            row.append(["type":type.rawValue,"data":data.base64EncodedString(),"bytes":data.count])
        }
        guard !row.isEmpty else { throw HelperError(message:"DESKTOP_CLIPBOARD_SNAPSHOT_INCOMPLETE") }
        rows.append(row)
    }
    let text = pb.string(forType:.string) ?? ""
    guard text.utf8.count <= clipboardLimit else { throw HelperError(message:"DESKTOP_CLIPBOARD_SNAPSHOT_LIMIT") }
    guard pb.changeCount == count else { throw HelperError(message:"DESKTOP_CLIPBOARD_CHANGED") }
    return ["changeCount":count,"items":rows,"types":types.sorted(),"totalBytes":total,"text":text]
}
func replaceClipboard(_ pb:NSPasteboard, _ args:[String:Any]) throws -> [String:Any] {
    guard let expected=getInt(args,"expected_change_count"), expected>=0,
          let rows=args["items"] as? [[[String:Any]]], rows.count<=64 else {
        throw HelperError(message:"DESKTOP_CLIPBOARD_INVALID_RESTORE")
    }
    var items=[NSPasteboardItem](); var total=0; var fields=0
    for row in rows {
        let item=NSPasteboardItem(); var seen=Set<String>()
        guard !row.isEmpty else { throw HelperError(message:"DESKTOP_CLIPBOARD_INVALID_RESTORE") }
        for f in row {
            fields += 1
            guard fields<=256, let type=getString(f,"type"), !type.isEmpty, type.utf8.count<=512, seen.insert(type).inserted,
                  let encoded=getString(f,"data"), encoded.utf8.count<=clipboardLimit*2,
                  let data=Data(base64Encoded:encoded), data.count<=clipboardLimit-total,
                  getInt(f,"bytes")==data.count, item.setData(data,forType:NSPasteboard.PasteboardType(type)) else {
                throw HelperError(message:"DESKTOP_CLIPBOARD_INVALID_RESTORE")
            }
            total += data.count
        }
        items.append(item)
    }
    guard pb.changeCount==expected else { throw HelperError(message:"DESKTOP_CLIPBOARD_CHANGED") }
    pb.clearContents()
    if !items.isEmpty && !pb.writeObjects(items) { throw HelperError(message:"DESKTOP_CLIPBOARD_OUTCOME_UNCERTAIN") }
    let written=pb.changeCount
    let check=try clipboardSnapshot(pb)
    guard getInt(check,"changeCount")==written,
          let actual=check["items"] as? [[[String:Any]]],
          actual.count==rows.count,
          zip(actual,rows).allSatisfy({ a,b in
            let map: ([ [String:Any] ]) -> [String:String] = { row in
              Dictionary(uniqueKeysWithValues:row.compactMap{ f in
                guard let type=getString(f,"type"),let data=getString(f,"data") else{return nil}
                return (type,data)
              })
            }
            return map(a)==map(b)
          }) else { throw HelperError(message:"DESKTOP_CLIPBOARD_OUTCOME_UNCERTAIN") }
    return ["changeCount":written,"itemCount":items.count,"verified":true,"atomicCAS":false]
}
// Default text insertion does not use the global pasteboard at all.
// Scope each dispatch to the same foreground process and focused AX object.
func typeUnicode(_ text:String) throws -> [String:Any] {
    guard accessibilityTrusted(prompt:false),
          text.utf16.count<=2048,
          let app=NSWorkspace.shared.frontmostApplication else {
        throw HelperError(message:"DESKTOP_UNICODE_INPUT_UNAVAILABLE")
    }
    let root=AXUIElementCreateApplication(app.processIdentifier)
    guard let raw=copyAX(root,kAXFocusedUIElementAttribute as String),CFGetTypeID(raw)==AXUIElementGetTypeID() else {
        throw HelperError(message:"DESKTOP_TARGET_NOT_FOUND")
    }
    let element=unsafeBitCast(raw,to:AXUIElement.self)
    var pid:pid_t=0
    guard AXUIElementGetPid(element,&pid) == .success,pid==app.processIdentifier,
          axString(copyAX(element,kAXSubroleAttribute as String)) != (kAXSecureTextFieldSubrole as String),
          axString(copyAX(element,kAXEnabledAttribute as String))=="true" else {
        throw HelperError(message:"DESKTOP_SENSITIVE_OR_DISABLED_CONTROL")
    }
    let deadline=ProcessInfo.processInfo.systemUptime+2
    var chunks=[[UniChar]](); var chunk=[UniChar]()
    for scalar in text.unicodeScalars {
        let units=Array(String(scalar).utf16)
        if chunk.count+units.count>16 { chunks.append(chunk);chunk=[] }
        chunk.append(contentsOf:units)
    }
    if !chunk.isEmpty { chunks.append(chunk) }
    var dispatched=0
    for units in chunks {
        let modifiers=CGEventSource.flagsState(.combinedSessionState).intersection([.maskCommand,.maskAlternate,.maskControl,.maskShift])
        guard modifiers.isEmpty,ProcessInfo.processInfo.systemUptime<deadline,
              NSWorkspace.shared.frontmostApplication?.processIdentifier==pid,
              let current=copyAX(root,kAXFocusedUIElementAttribute as String),CFEqual(raw,current),
              let down=CGEvent(keyboardEventSource:nil,virtualKey:0,keyDown:true),
              let up=CGEvent(keyboardEventSource:nil,virtualKey:0,keyDown:false) else {
            throw HelperError(message:dispatched>0 ? "DESKTOP_TEXT_OUTCOME_UNCERTAIN":"DESKTOP_TEXT_TARGET_CHANGED")
        }
        units.withUnsafeBufferPointer { ptr in
            down.keyboardSetUnicodeString(stringLength:ptr.count,unicodeString:ptr.baseAddress)
            up.keyboardSetUnicodeString(stringLength:ptr.count,unicodeString:ptr.baseAddress)
        }
        down.flags=[];up.flags=[]
        down.postToPid(pid);up.postToPid(pid)
        dispatched += units.count
        usleep(2000)
    }
    return ["dispatched":true,"typedCharacters":text.utf16.count,"method":"targeted-unicode-events",
            "clipboardPreserved":true,"clipboardRestored":false,"businessOutcomeVerified":false]
}

func clipboardSelftest() throws -> [String:Any] {
    let pb=NSPasteboard(name:NSPasteboard.Name("owl.clipboard.selftest."+UUID().uuidString))
    defer { pb.releaseGlobally() }
    let text="OWL 中文 français Deutsch"
    let fixture=NSPasteboardItem()
    guard fixture.setString(text,forType:.string),
          fixture.setData(Data([1,2,3,4]),forType:NSPasteboard.PasteboardType("org.owl.fixture.binary")) else {
        throw HelperError(message:"DESKTOP_CLIPBOARD_SELFTEST_FAILED")
    }
    pb.clearContents(); guard pb.writeObjects([fixture]) else { throw HelperError(message:"DESKTOP_CLIPBOARD_SELFTEST_FAILED") }
    let saved=try clipboardSnapshot(pb)
    var denied=0
    for i in 0..<100 {
        pb.clearContents(); guard pb.setString("new-"+String(i),forType:.string) else { throw HelperError(message:"DESKTOP_CLIPBOARD_SELFTEST_FAILED") }
        let before=pb.changeCount
        do {
            _=try replaceClipboard(pb,["expected_change_count":before-1,"items":saved["items"]!])
            throw HelperError(message:"DESKTOP_CLIPBOARD_SELFTEST_FAILED")
        } catch let err as HelperError {
            guard err.message=="DESKTOP_CLIPBOARD_CHANGED" else { throw err }
            denied += 1
        }
        guard pb.string(forType:.string)=="new-"+String(i),pb.changeCount==before else { throw HelperError(message:"DESKTOP_CLIPBOARD_SELFTEST_FAILED") }
        _=try replaceClipboard(pb,["expected_change_count":before,"items":saved["items"]!])
        guard pb.string(forType:.string)==text,
              pb.data(forType:NSPasteboard.PasteboardType("org.owl.fixture.binary"))==Data([1,2,3,4]) else {
            throw HelperError(message:"DESKTOP_CLIPBOARD_SELFTEST_FAILED")
        }
    }
    return ["ok":true,"iterations":100,"staleRestoresRejected":denied,"multiformatRestored":true,"generalClipboardTouched":false]
}

func handle(_ request: [String: Any]) throws -> Any {
    guard let action = request["action"] as? String else {
        throw HelperError(message: "Missing action.")
    }
    let args = asDict(request["args"])

    switch action {
    case "status":
        return helperStatus()

    case "request_permissions":
        _ = accessibilityTrusted(prompt: true)
        _ = screenCaptureAllowed(request: true)
        return helperStatus()

    case "frontmost_app":
        return try frontmostIdentity()
    case "open_app":
        guard let name=getString(args,"app_name"),!name.isEmpty else {throw HelperError(message:"DESKTOP_INVALID_APP_NAME")}
        try launchApp(name)
        for _ in 0..<20 {
            let observed=try frontmostIdentity()
            let matches=[getString(observed,"app"),getString(observed,"bundleIdentifier")].compactMap{$0}.contains{ $0.caseInsensitiveCompare(name) == .orderedSame }
            if matches && (observed["foregroundWindowVerified"] as? Bool)==true {
                return ["app":name,"activated":true,"dispatched":true,"observed":observed]
            }
            usleep(50_000)
        }
        return ["app":name,"activated":false,"dispatched":true,"outcome":"activation-unverified"]
    case "window_refs":
        return try nativeWindowReferences(getString(args,"app_name"))

    case "pointer_gesture":
        return try pointerGesture(args)

    case "window_bounds":
        let name = getString(args, "app_name")
        let (app, appElement) = try applicationElement(named: name)
        guard let window = focusedWindow(appElement) else {
            throw HelperError(message: "No accessible window found.")
        }
        guard
            let position = axPoint(copyAX(window, kAXPositionAttribute as String)),
            let size = axSize(copyAX(window, kAXSizeAttribute as String))
        else {
            throw HelperError(message: "Window geometry unavailable.")
        }
        return [
            "app": app.localizedName ?? name ?? "",
            "x": position.x,
            "y": position.y,
            "width": size.width,
            "height": size.height
        ]

    case "ui_tree":
        let name=getString(args,"app_name")
        return try uiTree(appName:name,maxElements:max(1,min(getInt(args,"max_elements") ?? 300,1000)),
            maxDepth:max(1,min(getInt(args,"max_depth") ?? 12,30)))
    case "ui_find":
        guard let query=getString(args,"query"),!query.isEmpty else {throw HelperError(message:"DESKTOP_INVALID_QUERY")}
        var tree=try uiTree(appName:getString(args,"app_name"),maxElements:max(1,min(getInt(args,"max_elements") ?? 500,1000)),maxDepth:16)
        let records=tree.removeValue(forKey:"elements") as? [[String:Any]] ?? []
        let matches=records.filter{record in
            ["role","name","description","value"].contains{key in
                (record[key] as? String ?? "").localizedCaseInsensitiveContains(query)
            }
        }
        let maxResults=max(1,min(getInt(args,"max_results") ?? 20,100))
        tree["query"]=query;tree["matches"]=Array(matches.prefix(maxResults));tree["scanned"]=records.count
        tree["truncated"]=(tree["truncated"] as? Bool ?? true)||matches.count>maxResults
        return tree

    case "type_text":
        guard let text=getString(args,"text") else { throw HelperError(message:"DESKTOP_INVALID_TEXT") }
        return try typeUnicode(text)
    case "clipboard_info":
        let pb=NSPasteboard.general
        let count=pb.changeCount
        let items=pb.pasteboardItems ?? []
        let types=Set(items.flatMap{$0.types.map{$0.rawValue}}).sorted()
        guard count==pb.changeCount else { throw HelperError(message:"DESKTOP_CLIPBOARD_CHANGED") }
        return ["changeCount":count,"types":types,"itemCount":items.count,"sizeMeasured":false]
    case "clipboard_read":
        let pb=NSPasteboard.general
        let count=pb.changeCount
        let text=pb.string(forType:.string) ?? ""
        guard text.utf8.count<=clipboardLimit else { throw HelperError(message:"DESKTOP_CLIPBOARD_SNAPSHOT_LIMIT") }
        guard count==pb.changeCount else { throw HelperError(message:"DESKTOP_CLIPBOARD_CHANGED") }
        return ["changeCount":count,"text":text]
    case "selected_text":
        guard accessibilityTrusted(prompt:false),
              let foreground=NSWorkspace.shared.frontmostApplication,
              let raw=copyAX(AXUIElementCreateApplication(foreground.processIdentifier),kAXFocusedUIElementAttribute as String),
              CFGetTypeID(raw)==AXUIElementGetTypeID() else {
            throw HelperError(message:"DESKTOP_SELECTED_TEXT_UNAVAILABLE")
        }
        let element=unsafeBitCast(raw,to:AXUIElement.self)
        let subrole=axString(copyAX(element,kAXSubroleAttribute as String))
        guard subrole != (kAXSecureTextFieldSubrole as String) else {
            throw HelperError(message:"DESKTOP_SENSITIVE_CONTROL_BLOCKED")
        }
        let text=axString(copyAX(element,kAXSelectedTextAttribute as String))
        var pid:pid_t=0
        guard AXUIElementGetPid(element,&pid) == .success,
              pid==foreground.processIdentifier,
              NSWorkspace.shared.frontmostApplication?.processIdentifier==pid,
              let current=copyAX(AXUIElementCreateApplication(pid),kAXFocusedUIElementAttribute as String),CFEqual(raw,current),
              text.utf8.count<=clipboardLimit else {
            throw HelperError(message:"DESKTOP_SELECTED_TEXT_UNAVAILABLE")
        }
        return ["text":text,"copied":!text.isEmpty,"clipboardChanged":false,"clipboardPreserved":true,"method":"accessibility-selected-text"]
    case "clipboard_snapshot":
        return try clipboardSnapshot(NSPasteboard.general)
    case "clipboard_restore":
        return try replaceClipboard(NSPasteboard.general,args)
    case "clipboard_write":
        guard let text=getString(args,"text"),text.utf8.count<=clipboardLimit else { throw HelperError(message:"DESKTOP_CLIPBOARD_INVALID_TEXT") }
        let pb=NSPasteboard.general
        let data=Data(text.utf8)
        return try replaceClipboard(pb,["expected_change_count":getInt(args,"expected_change_count") ?? pb.changeCount,
            "items":[[["type":NSPasteboard.PasteboardType.string.rawValue,"data":data.base64EncodedString(),"bytes":data.count]]]])
    case "click_element":
        return try pressAccessibleElement(args)

    case "click":
        guard let x = getDouble(args, "x"), let y = getDouble(args, "y") else {
            throw HelperError(message: "Missing x/y.")
        }
        try sendMouseClick(x: x, y: y)
        return ["x": x, "y": y, "clicked": true]

    case "key":
        guard let key = getString(args, "key") else {
            throw HelperError(message: "Missing key.")
        }
        let modifiers = args["modifiers"] as? [String] ?? []
        try sendKey(key, modifiers: modifiers)
        return ["key": key, "modifiers": modifiers]

    case "screenshot":
        guard let output = getString(args, "path") else {
            throw HelperError(message: "Missing path.")
        }
        try runScreenshot(path: output, region: nil)
        return ["path": output]

    case "screenshot_region":
        guard
            let output = getString(args, "path"),
            let x = getDouble(args, "x"),
            let y = getDouble(args, "y"),
            let width = getDouble(args, "width"),
            let height = getDouble(args, "height")
        else {
            throw HelperError(message: "Missing screenshot region.")
        }
        try runScreenshot(path: output, region: CGRect(x: x, y: y, width: width, height: height))
        return ["path": output, "x": x, "y": y, "width": width, "height": height]

    case "screenshot_window":
        guard let output = getString(args, "path") else {
            throw HelperError(message: "Missing path.")
        }
        let name = getString(args, "app_name")
        return try runWindowScreenshot(path: output, appName: name)

    case "ocr_window":
        guard let output = getString(args, "path") else {
            throw HelperError(message: "Missing path.")
        }
        let name = getString(args, "app_name")
        let languages = args["languages"] as? [String] ?? []
        var captured = try runWindowScreenshot(path: output, appName: name)
        let observations = try recognizeText(path: output, languages: languages)
        captured["observations"] = observations
        captured["text"] = observations.compactMap { $0["text"] as? String }.joined(separator: "\n")
        return captured

    default:
        throw HelperError(message: "Unsupported action: \(action)")
    }
}

let args = Array(CommandLine.arguments.dropFirst())
let configuredSocketPath = argumentValue("--socket", in: args) ?? defaultSocketPath()

if args.contains("--request-permissions") {
    requestPermissions()
    exit(0)
}

if args.contains("--clipboard-selftest") {
    do { writeJSON(try clipboardSelftest()); exit(0) }
    catch { fail(String(describing:error)) }
}
if args.contains("--status") {
    writeJSON(helperStatus())
    exit(0)
}

if args.contains("--serve") || args.isEmpty {
    do {
        try serve(socketPath: configuredSocketPath)
    } catch {
        fail(String(describing: error))
    }
}

do {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard !input.isEmpty else {
        requestPermissions()
        exit(0)
    }
    let object = try JSONSerialization.jsonObject(with: input, options: [])
    guard let request = object as? [String: Any] else {
        throw HelperError(message: "Request must be a JSON object.")
    }
    let result = try handle(request)
    writeJSON(["ok": true, "result": result])
} catch {
    fail(String(describing: error))
}