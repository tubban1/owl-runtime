# Native desktop ISA extension (v1 additive, helper protocol 2)

Runtime remains the only execution and authorization authority. The catalog adds
one canonical primitive, pointer.gesture, and app.lifecycle(windows); no MCP tools
are added and ABI 1 remains compatible for existing basic coordinate calls.
The old semantic click fallback to coordinates is deliberately removed on Mac:
a protocol-2 helper, explicit application and unique exact AXPress match are required.
No new aliases.

## Discovery and execution
Inspect primitive_catalog.operationContracts and get_capabilities/provider.status
desktop.operations. Static implemented/platformSupported describes code, not actual
machine consent or successful input. Conditional readiness is not a verification.
On Windows helper component verification and local inspect/semantic/foreground
permission remain separate. A UIA provider can activate a background window.
Without foreground permission, semantic input is restricted to the foreground
window tree; other targets fail closed. No guarantee is made that arbitrary UIA
providers are nonactivating. Unsupported window screenshot/OCR and clipboard
transactions are not advertised as available on Windows.

Call app.lifecycle(windows) for a current visible-window reference, retaining its
execution-owner-scoped observation_id, PID, window_id, process_start and bounds
unchanged. References expire after 60 seconds and Runtime restart. The helper
rechecks foreground identity, process start, geometry and hit window before
dispatch. Coordinates use global CoreGraphics points on Mac or physical pixels on
Windows (per-monitor DPI context required); bitmap pixels are not input coordinates.
Window refs do not yet cover minimized/offscreen windows or background AX actions.

pointer.click(coordinate) accepts target, coordinate_space=desktop, button,
click_count (1..3), modifiers; extended input requires a fresh reference.
pointer.gesture has move, scroll, drag and hold. Scroll uses delta_x/delta_y and
unit=line/pixel (Windows line only, max 100 detents per axis); drag accepts a path
of 2..32 points and step_ms 10..40; hold accepts 20..1000ms. Buttons and modifiers
are validated. Physical gestures require foreground permission, do not span calls,
and pair down/up on normal completion. A crash or connection timeout is uncertain;
do not replay automatically. Reobserve the exact window and verify application
state. Focus and input resources are exclusive. This is not a guarantee of
cross-process lock recovery after a helper crash or application changes between
OS hit testing and event delivery.

## Image and workflow boundary
vision.capture still returns the authorized local path in Runtime; Desktop MCP
may project a separately authorized native image block, with explicit image
delivery status. Large images require a smaller region or read_image. Never
infer a failed capture from an image transport error. OCR retains existing
Mac normalized Vision boxes; no new pixel mapping or multilingual accuracy claim.
Use existing UI query and semantic input first, then authorized vision/coordinate
operations. Use fs.stat and authorized file reads to verify saved assets. Do
not switch to shell or another MCP to defeat native access policy.
Mac Runtime no longer falls back to AppleScript/JXA or direct screencapture
when a native helper fails or is disabled. The installed helper remains the
permission identity. Mac accessibility records now include hierarchy, state
and action hints; Windows semantic action requires an explicit app and a
unique exact control. Neither has durable semantic element handles yet.
The read-only desktop.find_window and desktop.find_element Skills compose
existing Primitives, reject ambiguity, and never focus or click.

Mac clipboard snapshots store at most four owner-bound, single-use snapshots
(4 MiB each) in volatile Runtime memory for ten minutes. Restore requires
expected_change_count and byte-verifies enumerated formats after writing.
NSPasteboard has no atomic CAS: concurrent OS writers may still race between
the check and commit. This does not guarantee file-promise semantics.
Default copy_selection reads AX selected text without changing the clipboard;
if AX does not expose the selection, it does not silently press Cmd+C.
Explicit restore=false permits a clipboard mutation with unverified source
attribution. Default keyboard.type uses bounded targeted Unicode events,
without a clipboard overwrite; positive application input verification is
still required. Windows clipboard transactions and OCR remain unsupported.
File dialogs, mixed-DPI image mapping, durable element handles, and generic
save/import workflows remain follow-up work.

## Validation
Run typecheck, verify:isa, verify:skill-abi, verify:observation-abi,
verify:desktop-postconditions, verify:verifier-abi, verify:verification-coverage,
scripts/verify-native-desktop-contract.ts. Use isolated test state.
Mac: compile/typecheck ComputerMCPHelper.swift; helper protocol 2 / bundle 1.1.0.
The --clipboard-selftest uses a uniquely named private pasteboard, checks
100 stale-generation rejections and multi-format byte restores; never touches
the system general pasteboard.
Windows: scripts/windows/build-gui-helper.ps1 builds x64 executable and source/
binary SHA256 receipt. --selftest creates only its own nonactivating form;
100 pairs of semantic target guard checks must reject the background fixture
without changing its counter or text or activating it. This is a negative
safety regression only. The prior direct UIA Invoke test activated the fixture;
positive input testing requires an explicitly authorized foreground test session.
Neither test is a production MCP acceptance.
Installing/re-signing the Mac app may require local TCC consent; never change TCC
database or bypass Windows local consent. Keep live Helper until safe release.

## Verified capture artifact (2026-12-13 regression)
Capture and OCR require a new authorized .png path. Capture into a unique
empty private staging directory on the destination filesystem. Refuse existing
output rather than overwrite it. Validate PNG signature, chunk CRCs, bounded
dimensions and decompressed scanline length, then publish via exclusive hard
link (filesystems without this capability fail closed). Observation reopens the
published file, verifies its digest/size/dimensions and only then emits ready
with screenshot evidence. Runtime reports captureVerified only when its
independent Verifier receipt is verified. An artifact may be valid at observation
time and subsequently change: clients compare digest again before delivery.
Capture provenance here means a newly produced file from the invoked native
helper, not a cryptographic attestation of the visible application content.
Interlaced PNG and layouts outside the bounded parser are rejected. A requested
region is in platform desktop units; verified pixel dimensions are actual image
dimensions, not a guarantee of mixed-DPI coordinate mapping.
The catalog projects the execution Zod schema as JSON Schema for desktop ops
(pointer gesture discriminant is supplied by its op), and exposes contract and
capture result/error details. Refined constraints still apply at Runtime.
Foreground activation is independently verified with exact app/bundle identity
and observed window. Mac nested helpers may be associated using enclosing
canonical app bundle paths; if there is no matching visible foreground window,
return unverified. Windows must verify the foreground HWND; title-only aliases
are not sufficient for verified activation.
Run scripts/verify-desktop-capture-artifact.ts in isolated test state: 100 generated
PNG artifact transactions with distinct digests and injected missing, corrupt,
stale, mismatched and replaced artifacts. These are NOT 100 OS screenshots.
