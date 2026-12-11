import { runtimeStatePath } from "../runtime/runtimePaths.js";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { envFlag } from "../security/capabilities.js";
import { windowsGuiAction, windowsGuiModeStatus } from "./windowsGuiHelper.js";
import { assertAllowedTargetPath } from "../security/pathGuard.js";
import type { ComputerProvider, ProviderStatus } from "./types.js";
import type {DesktopClickOptions,DesktopGesture} from "./desktopGestureContract.js";
import {issueNativeWindowReferences,validateNativeWindowReference} from "./nativeWindowReferences.js";
import {storeClipboardSnapshot,consumeClipboardSnapshot,CLIPBOARD_SNAPSHOT_MAX_BYTES,CLIPBOARD_SNAPSHOT_TTL_MS,type NativeClipboardSnapshot} from "./clipboardSnapshotStore.js";

export type DesktopUiElement = {
  index: number;
  role: string;
  name: string;
  description: string;
  value: string;
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
};

function requireDesktopEnabled(): void {
  if (!envFlag("ALLOW_GUI", false)) {
    throw new Error(
      "Desktop provider is disabled. Set ALLOW_GUI=true and restart OWL Runtime.",
    );
  }
  if (process.platform !== "darwin") {
    throw new Error("Desktop provider currently supports macOS only.");
  }
}

function helperAppPath(): string {
  const configured =
    process.env.OWL_HELPER_APP?.trim() ||
    process.env.COMPUTER_MCP_HELPER_APP?.trim();
  if (configured) return configured;

  const preferred = path.join(
    os.homedir(),
    "Applications",
    "OWL LAB Helper.app",
  );
  if (fsSync.existsSync(preferred)) return preferred;

  const legacy = path.join(
    os.homedir(),
    "Applications",
    "Computer MCP Helper.app",
  );
  return fsSync.existsSync(legacy) ? legacy : preferred;
}

function helperSocketPath(): string {
  return (
    process.env.OWL_HELPER_SOCKET?.trim() ||
    process.env.COMPUTER_MCP_HELPER_SOCKET?.trim() ||
    runtimeStatePath("helper.sock")
  );
}

function helperMode(): "auto" | "required" | "disabled" {
  const value = (process.env.MACOS_HELPER_MODE ?? "auto").trim().toLowerCase();
  if (value === "required" || value === "disabled") return value;
  return "auto";
}

function helperExecutablePath(): string {
  return path.join(
    helperAppPath(),
    "Contents",
    "MacOS",
    "ComputerMCPHelper",
  );
}

async function helperInstalled(): Promise<boolean> {
  try {
    await fs.access(helperExecutablePath());
    return true;
  } catch {
    return false;
  }
}

async function socketExists(): Promise<boolean> {
  try {
    const stat = await fs.stat(helperSocketPath());
    return stat.isSocket();
  } catch {
    return false;
  }
}

async function launchHelper(): Promise<void> {
  if (!(await helperInstalled())) {
    throw new Error(
      `OWL LAB Helper is not installed at ${helperAppPath()}. Run scripts/install-macos-helper.sh.`,
    );
  }

  await fs.mkdir(path.dirname(helperSocketPath()), {
    recursive: true,
    mode: 0o700,
  });

  const socketPath = helperSocketPath();
  // macOS TCC binds ad-hoc signed Helper permission to the executable CDHash.
  // For already-authorized legacy Helpers, replacing the app binary revokes
  // Accessibility. Lock the *launcher* with macOS lockf instead, preserving
  // the original signed executable while preventing duplicate --serve
  // processes across separate OWL Runtime instances.
  // -k keeps the lock inode stable. -t 0 fails if a competing launch
  // already owns the lock. Do NOT use -n: on macOS it means "do not
  // create file", not "nonblocking".
  const helperCommand = helperExecutablePath();
  const command = process.platform === "darwin" ? "/usr/bin/lockf" : helperCommand;
  const args = process.platform === "darwin"
    ? ["-k", "-t", "0", socketPath + ".launch.lock", helperCommand, "--serve", "--socket", socketPath]
    : ["--serve", "--socket", socketPath];
  const child = spawn(
    command,
    args,
    {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        OWL_HELPER_SOCKET: socketPath,
        COMPUTER_MCP_HELPER_SOCKET: socketPath,
      },
    },
  );
  child.unref();

  let launchError: Error | null = null;
  child.once("error", (error) => {
    launchError = error;
  });

  const startedAt = Date.now();
  while (Date.now() - startedAt < 5000) {
    if (launchError) throw launchError;
    // A stale socket inode is not readiness: require an actual handshake.
    if (await socketExists()) {
      try {
        await sendHelperRequestOnce("status", {}, 500);
        return;
      } catch { /* retry while helper is still starting */ }
    }
    if (child.exitCode != null && child.exitCode !== 75) {
      throw new Error(
        `OWL LAB Helper exited before creating its Unix socket (code ${child.exitCode}).`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `OWL LAB Helper did not create its Unix socket at ${socketPath}.`,
  );
}

async function sendHelperRequestOnce(
  action: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<any> {
  const socketPath = helperSocketPath();

  return await new Promise<any>((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = "";
    let settled = false;

    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error);
    };

    const timer = setTimeout(() => {
      finishError(
        Object.assign(new Error(`OWL LAB Helper timed out during ${action}; outcome may be uncertain.`),{code:"DESKTOP_HELPER_TIMEOUT_UNCERTAIN"}),
      );
    }, timeoutMs);

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(JSON.stringify({ action, args }) + "\n");
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (Buffer.byteLength(buffer,"utf8") > 16*1024*1024) {
        clearTimeout(timer);
        finishError(Object.assign(Error("Native helper response exceeds 16 MiB."),{code:"DESKTOP_HELPER_RESPONSE_TOO_LARGE"}));
        return;
      }
      if (newline < 0) return;

      clearTimeout(timer);
      if (settled) return;
      settled = true;
      socket.end();

      try {
        const payload = JSON.parse(buffer.slice(0, newline));
        if (!payload?.ok) {
          reject(
            Object.assign(new Error(payload?.error || `OWL LAB Helper failed during ${action}.`),{
              code:typeof payload?.error==="string"&&/^DESKTOP_[A-Z_]+$/.test(payload.error)?payload.error:"DESKTOP_HELPER_ACTION_FAILED",
            }),
          );
          return;
        }
        resolve(payload.result);
      } catch (error) {
        reject(
          error instanceof Error
            ? error
            : new Error("Could not parse OWL LAB Helper response."),
        );
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      finishError(error);
    });
  });
}

// Coalesce parallel status, screen and UI requests when the Helper is cold.
let helperLaunchInFlight: Promise<void> | null = null;

async function ensureHelperLaunch(): Promise<void> {
  if (helperLaunchInFlight) return await helperLaunchInFlight;
  const task = (async () => {
    if (await socketExists()) {
      // A slow handshake means busy, not dead: never unlink a live listener.
      await sendHelperRequestOnce("status", {}, 1_500);
      return;
    }
    await launchHelper();
  })();
  helperLaunchInFlight = task;
  try {
    await task;
  } finally {
    if (helperLaunchInFlight === task) helperLaunchInFlight = null;
  }
}

async function helperRequest(
  action: string,
  args: Record<string, unknown> = {},
  options?: { autoLaunch?: boolean; timeoutMs?: number },
): Promise<any> {
  requireDesktopEnabled();
  if (helperMode() === "disabled") {
    throw new Error("OWL LAB Helper is disabled by MACOS_HELPER_MODE.");
  }

  const autoLaunch = options?.autoLaunch !== false;
  const timeoutMs = options?.timeoutMs ?? 15_000;

  if (!(await socketExists())) {
    if (!autoLaunch) {
      throw new Error("OWL LAB Helper is not running.");
    }
    await ensureHelperLaunch();
  }

  try {
    return await sendHelperRequestOnce(action, args, timeoutMs);
  } catch (error) {
    if (!autoLaunch) throw error;

    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as NodeJS.ErrnoException).code ?? "")
        : "";
    // Only connection refusal or a missing socket proves that this request
    // did NOT execute. ECONNRESET, EPIPE and timeouts may occur AFTER a
    // consequential click or keystroke; retrying would duplicate effects.
    if (!["ECONNREFUSED", "ENOENT"].includes(code)) throw error;

    // Re-check the listener before replacing a demonstrably stale socket.
    try {
      await sendHelperRequestOnce("status", {}, 1_500);
      return await sendHelperRequestOnce(action, args, timeoutMs);
    } catch (probeError) {
      const probeCode = probeError && typeof probeError === "object" && "code" in probeError
        ? String((probeError as NodeJS.ErrnoException).code ?? "")
        : "";
      if (!["ECONNREFUSED", "ENOENT"].includes(probeCode)) {
        throw error;
      }
    }
    // Only a refused/missing socket is demonstrably stale. Coalesce
    // recovery across concurrent calls; Swift also enforces one server.
    await fs.rm(helperSocketPath(), { force: true }).catch(() => undefined);
    await ensureHelperLaunch();
    return await sendHelperRequestOnce(action, args, timeoutMs);
  }
}

let lastHelperHealthRecoveryFailure = 0;
const HELPER_HEALTH_RETRY_MS = 30_000;

class DesktopProvider implements ComputerProvider {
  readonly id = "desktop";
  readonly label = "Desktop";

  async status(): Promise<ProviderStatus> {
    const installed =
      process.platform === "darwin" && (await helperInstalled());
    let helper: unknown = null;

    if (installed && helperMode() !== "disabled" && envFlag("ALLOW_GUI", false)) {
      const retryAllowed =
        Date.now() - lastHelperHealthRecoveryFailure >= HELPER_HEALTH_RETRY_MS;
      try {
        helper = await helperRequest("status", {}, {
          autoLaunch: helperMode() === "auto" && retryAllowed,
          timeoutMs: 3000,
        });
        lastHelperHealthRecoveryFailure = 0;
      } catch (error) {
        // Read-only cooldown probes must not postpone the next recovery attempt.
        if (helperMode() === "auto" && retryAllowed) {
          lastHelperHealthRecoveryFailure = Date.now();
        }
        helper = { error: error instanceof Error ? error.message : String(error) };
      }
    }

    return {
      id: this.id,
      label: this.label,
      enabled: envFlag("ALLOW_GUI", false),
      available: process.platform === "darwin" && installed && helperMode()!=="disabled",
      capabilities: [
        "desktop",
        "accessibility",
        "ui-tree",
        "region-screenshot",
        "clipboard",
        "clipboard-transaction",
        "native-helper",
      ],
      executionTargets: ["host"],
      details: {
        platform: process.platform,
        helperMode: helperMode(),
        helperInstalled: installed,
        helperAppPath: helperAppPath(),
        helperSocketPath: helperSocketPath(),
        helper,
        note:
          "OWL Runtime prefers the standalone OWL LAB Helper.app, so Accessibility and Screen Recording permissions belong to the helper rather than the IDE/Terminal that launched Runtime.",
      },
    };
  }

  async helperStatus() {
    requireDesktopEnabled();
    return await helperRequest("status", {}, { timeoutMs: 3000 });
  }

  async helperRequestPermissions() {
    requireDesktopEnabled();
    return await helperRequest(
      "request_permissions",
      {},
      { timeoutMs: 60_000 },
    );
  }

  async frontmostApp() {
    requireDesktopEnabled();
    return helperRequest("frontmost_app",{});
  }
  async openApp(appName:string) {
    requireDesktopEnabled();
    return helperRequest("open_app",{app_name:appName});
  }
  async windowBounds(appName?:string) {
    requireDesktopEnabled();
    return helperRequest("window_bounds",{app_name:appName});
  }
  async uiTree(appName?:string,maxElements=300):Promise<{app:string;elements:DesktopUiElement[];truncated:boolean}> {
    requireDesktopEnabled();
    return helperRequest("ui_tree",{app_name:appName,max_elements:maxElements,max_depth:16},{timeoutMs:30_000});
  }
  async uiFind(query:string,appName?:string,maxResults=20,maxElements=500) {
    requireDesktopEnabled();
    return helperRequest("ui_find",{query,app_name:appName,max_results:maxResults,max_elements:maxElements},{timeoutMs:30_000});
  }

  async clickElement(query: string, appName?: string, matchIndex = 0) {
    requireDesktopEnabled();
    await this.requireNativeDesktopProtocol();
    return helperRequest("click_element",{query,app_name:appName,match_index:matchIndex});
  }

  async requireNativeDesktopProtocol() {
    const status=await this.helperStatus();
    if(status?.nativeDesktopProtocol!==2)
      throw Object.assign(Error("DESKTOP_NATIVE_HELPER_VERSION_MISMATCH: install the matching native helper through OWL release management."),{code:"DESKTOP_NATIVE_HELPER_VERSION_MISMATCH"});
  }

  async windows(appName?:string) {
    await this.requireNativeDesktopProtocol();
    return issueNativeWindowReferences(await helperRequest("window_refs",{app_name:appName}));
  }

  async pointerGesture(args:DesktopGesture) {
    validateNativeWindowReference(args.target);
    await this.requireNativeDesktopProtocol();
    return helperRequest("pointer_gesture",args,{timeoutMs:5000});
  }

  async click(x: number, y: number, options:DesktopClickOptions={}) {
    requireDesktopEnabled();
    if(options.target){
      validateNativeWindowReference(options.target);
      await this.requireNativeDesktopProtocol();
      return helperRequest("pointer_gesture",{...options,kind:"click",point:{x,y}},{timeoutMs:5000});
    }
    return helperRequest("click",{x:Math.round(x),y:Math.round(y)});
  }

  async clipboardInfo() {
    requireDesktopEnabled();
    await this.requireNativeDesktopProtocol();
    return helperRequest("clipboard_info",{});
  }

  async clipboardRead() {
    requireDesktopEnabled();
    await this.requireNativeDesktopProtocol();
    return helperRequest("clipboard_read",{});
  }

  async clipboardWrite(text: string,expectedChangeCount?:number) {
    requireDesktopEnabled();
    await this.requireNativeDesktopProtocol();
    const result=await helperRequest("clipboard_write",{text,expected_change_count:expectedChangeCount});
    return {...result,writtenCharacters:text.length};
  }

  async clipboardSnapshot() {
    requireDesktopEnabled();
    await this.requireNativeDesktopProtocol();
    const snapshot=await helperRequest("clipboard_snapshot",{}) as NativeClipboardSnapshot;
    const token=storeClipboardSnapshot(snapshot);
    return {token,changeCount:snapshot.changeCount,types:snapshot.types,itemCount:snapshot.items.length,
      characters:snapshot.text.length,bytes:Buffer.byteLength(snapshot.text),totalClipboardBytes:snapshot.totalBytes,
      sha256:createHash("sha256").update(snapshot.text).digest("hex"),
      fullFidelityRestore:true,maxSnapshotBytes:CLIPBOARD_SNAPSHOT_MAX_BYTES,expiresInMs:CLIPBOARD_SNAPSHOT_TTL_MS,
      referenceScope:"execution-owner; single-use; in-memory"};
  }

  async clipboardRestore(token: string, expectedChangeCount:number) {
    requireDesktopEnabled();
    if(!Number.isSafeInteger(expectedChangeCount)||expectedChangeCount<0)throw Error("DESKTOP_CLIPBOARD_EXPECTED_CHANGE_COUNT_REQUIRED");
    await this.requireNativeDesktopProtocol();
    const entry=consumeClipboardSnapshot(token);
    const result=await helperRequest("clipboard_restore",{items:entry.items,expected_change_count:expectedChangeCount});
    return {...result,restored:result.verified===true,fullFidelity:result.verified===true};
  }

  async clipboardWaitChange(
    previousChangeCount: number,
    timeoutMs = 2000,
    pollMs = 50,
  ) {
    requireDesktopEnabled();
    const timeout = Math.min(Math.max(Math.trunc(timeoutMs), 100), 30_000);
    const poll = Math.min(Math.max(Math.trunc(pollMs), 20), 1000);
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeout) {
      const info = await this.clipboardInfo();
      if (info.changeCount !== previousChangeCount) {
        const { text,changeCount } = await this.clipboardRead();
        if(changeCount!==info.changeCount)continue;
        return {
          changed: true,
          previousChangeCount,
          changeCount: info.changeCount,
          elapsedMs: Date.now() - startedAt,
          text,
          characters: text.length,
          types: info.types,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, poll));
    }

    const info = await this.clipboardInfo();
    return {
      changed: false,
      previousChangeCount,
      changeCount: info.changeCount,
      elapsedMs: Date.now() - startedAt,
      text: null,
      characters: 0,
      types: info.types,
    };
  }

  async clipboardCopySelection(timeoutMs = 2000, restore = true) {
    requireDesktopEnabled();
    await this.requireNativeDesktopProtocol();
    // A global clipboard counter does not identify the writer. When the
    // user asks to preserve the clipboard, read accessible selected text
    // without posting Cmd+C. Never overwrite an unrelated user copy.
    if(restore){
      const selected=await helperRequest("selected_text",{});
      return {...selected,restored:false,characters:selected.text?.length??0,
        reason:selected.copied?null:"Selected text is not exposed through Accessibility; clipboard was left untouched."};
    }
    const info=await this.clipboardInfo();
    await this.key("c",["command"]);
    const changed=await this.clipboardWaitChange(info.changeCount,timeoutMs,50);
    return {...changed,copied:changed.changed&&Boolean(changed.text),restored:false,
      clipboardChanged:changed.changed,clipboardPreserved:false,
      sourceAttribution:"unverified-global-clipboard",reason:"Clipboard mutation was explicitly requested; verify the selected source."};
  }

  async type(text: string, preserveClipboard = true) {
    requireDesktopEnabled();
    await this.requireNativeDesktopProtocol();
    if(preserveClipboard)return helperRequest("type_text",{text},{timeoutMs:5000});
    // Explicit opt-out permits replacing the user's clipboard, not retrying
    // paste or silently restoring a snapshot after an uncertain dispatch.
    const before=(await this.clipboardInfo()).changeCount;
    const written=await this.clipboardWrite(text,before);
    if((await this.clipboardInfo()).changeCount!==written.changeCount)
      throw Error("DESKTOP_CLIPBOARD_CHANGED_BEFORE_PASTE");
    await this.key("v", ["command"]);
    return {typedCharacters:text.length,method:"clipboard-paste",clipboardRestored:false,
      clipboardPreserved:false,dispatched:true,businessOutcomeVerified:false,clipboardAtomicCAS:false};
  }

  async key(key:string,modifiers:Array<"command"|"option"|"control"|"shift">=[]) {
    requireDesktopEnabled();
    return helperRequest("key",{key,modifiers});
  }

  async screenshot(outputPath:string) {
    requireDesktopEnabled();
    const safePath=await assertAllowedTargetPath(outputPath);
    await fs.mkdir(path.dirname(safePath),{recursive:true});
    return helperRequest("screenshot",{path:safePath},{timeoutMs:30_000});
  }

  async screenshotWindow(outputPath: string, appName?: string) {
    requireDesktopEnabled();
    const safePath = await assertAllowedTargetPath(outputPath);
    await fs.mkdir(path.dirname(safePath), { recursive: true });

    if (helperMode() === "disabled" || !(await helperInstalled())) {
      throw new Error(
        "Background window capture requires OWL LAB Helper. Install/update it with scripts/install-macos-helper.sh.",
      );
    }

    return await helperRequest(
      "screenshot_window",
      {
        path: safePath,
        ...(appName?.trim() ? { app_name: appName.trim() } : {}),
      },
      { timeoutMs: 30_000 },
    );
  }

  async ocrWindow(
    outputPath: string,
    appName?: string,
    languages: string[] = [],
  ) {
    requireDesktopEnabled();
    const safePath = await assertAllowedTargetPath(outputPath);
    await fs.mkdir(path.dirname(safePath), { recursive: true });

    if (helperMode() === "disabled" || !(await helperInstalled())) {
      throw new Error(
        "Background window OCR requires OWL LAB Helper. Install/update it with scripts/install-macos-helper.sh.",
      );
    }

    return await helperRequest(
      "ocr_window",
      {
        path: safePath,
        ...(appName?.trim() ? { app_name: appName.trim() } : {}),
        languages: languages.slice(0, 8),
      },
      { timeoutMs: 45_000 },
    );
  }

  async screenshotRegion(
    outputPath: string,
    x: number,
    y: number,
    width: number,
    height: number,
  ) {
    requireDesktopEnabled();
    const values = [x, y, width, height].map((value) => Math.round(value));
    if (values.some((value) => !Number.isFinite(value)) || width <= 0 || height <= 0) {
      throw new Error("Invalid screenshot region.");
    }

    const safePath = await assertAllowedTargetPath(outputPath);
    await fs.mkdir(path.dirname(safePath), { recursive: true });
    return helperRequest("screenshot_region",{path:safePath,x:values[0],y:values[1],width:values[2],height:values[3]},{timeoutMs:30_000});
  }
}


// Windows uses the same authorized Runtime action router as macOS, but does
// not reuse macOS Helper, AppleScript, or physical pointer semantics.
// Background UIA Invoke / ValuePattern are preferred over foreground takeover.
class WindowsDesktopProvider extends DesktopProvider {
  override async status(): Promise<ProviderStatus> {
    const info = windowsGuiModeStatus();
    const caps: ProviderStatus["capabilities"] = ["desktop", "accessibility", "ui-tree"];
    if (info.available) caps.push("region-screenshot");
    if (info.enabled) caps.push("native-helper");
    if (info.semanticInput) caps.push("clipboard");
    return {
      id: "desktop", label: "Desktop",
      enabled: info.enabled,
      available: info.available,
      capabilities: caps,
      executionTargets: ["host"],
      details: {
        platform: "win32",
        helperMode: info.helperMode,
        helperInstalled: info.helperInstalled,
        componentVerified: info.componentVerified,
        nativeDesktopProtocol:info.nativeDesktopProtocol,
        configuredRead: info.configuredRead,
        configuredSemanticInput: info.configuredSemanticInput,
        configuredForegroundInput: info.configuredForegroundInput,
        nativeInput: info.semanticInput,
        foregroundInput: info.foregroundInput,
        clipboard: info.semanticInput,
        readOnly: info.readOnly,
        note: info.reason ?? (info.foregroundInput
          ? "Foreground takeover is explicitly enabled: native mouse/keyboard may move the real cursor or change the focused application. UAC/secure desktop is blocked."
          : info.semanticInput
          ? "Semantic input is enabled on the foreground window tree only; background targets require foreground permission. Physical takeover remains disabled."
          : "Windows GUI is inspection-only. Native input requires explicit local user consent."),
      },
    };
  }

  override async helperStatus() {
    return { ...windowsGuiModeStatus(),
      ...(windowsGuiModeStatus().enabled
        ? await windowsGuiAction("status") : {}) };
  }
  override async helperRequestPermissions() {
    throw Error("WINDOWS_GUI_CONSENT_MUST_BE_GRANTED_LOCALLY_IN_DESKTOP");
  }
  override async frontmostApp() {
    return windowsGuiAction("frontmost_app");
  }
  override async openApp(appName: string) {
    return windowsGuiAction("open_app", { appName });
  }
  override async windowBounds(appName?: string) {
    return windowsGuiAction("window_bounds", { appName });
  }
  override async uiTree(appName?: string, maxElements = 300): Promise<{
    app: string; elements: DesktopUiElement[]; truncated: boolean;
  }> {
    return windowsGuiAction("ui_tree", {
      appName,
      maxElements: Math.max(1, Math.min(300, Math.trunc(maxElements))),
    });
  }
  override async uiFind(query: string, appName?: string,
    maxResults = 20, maxElements = 500) {
    if (!query.trim()) throw Error("WINDOWS_GUI_INVALID_QUERY");
    const tree = await this.uiTree(appName, Math.min(300, maxElements));
    const all=tree.elements.filter((e:DesktopUiElement)=>[e.name,e.role,e.description].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
    const limit=Math.min(100,maxResults);
    return {app:tree.app,query,matches:all.slice(0,limit),scanned:tree.elements.length,truncated:tree.truncated||all.length>limit};
  }
  override async clickElement(query: string, appName?: string, matchIndex = 0) {
    if (typeof query !== "string" || !query.trim()) throw Error("WINDOWS_GUI_INVALID_QUERY");
    // Direct UIA Invoke/Toggle/Select avoids the Mac implementation's
    // center-coordinate fallback and does not steal the user's mouse.
    return windowsGuiAction("click_element", { query, appName, matchIndex });
  }
  override async windows(appName?:string) {
    return issueNativeWindowReferences(await windowsGuiAction("window_refs",{appName}));
  }
  override async pointerGesture(args:DesktopGesture) {
    validateNativeWindowReference(args.target);
    return windowsGuiAction("pointer_gesture",args);
  }
  override async click(x: number, y: number, options:DesktopClickOptions={}) {
    if(options.target){validateNativeWindowReference(options.target);return windowsGuiAction("pointer_gesture",{...options,kind:"click",point:{x,y}});}
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw Error("WINDOWS_GUI_INVALID_COORDINATE");
    // Native helper tries UIA semantic invocation first. Only a separately
    // authorized foreground input mode may move the physical cursor.
    return windowsGuiAction("click", { x: Math.round(x), y: Math.round(y) });
  }
  override async type(text: string, _preserveClipboard = true) {
    if (typeof text !== "string" || text.length > 8192)
      throw Error("WINDOWS_GUI_TEXT_TOO_LONG");
    // ValuePattern.SetValue replaces the focused edit control's content.
    // For controls lacking ValuePattern, the helper allows SendInput Unicode
    // only after a second, explicit foreground-takeover opt-in.
    return windowsGuiAction("type", { text });
  }
  override async key(
    key: string,
    modifiers: Array<"command" | "option" | "control" | "shift"> = [],
  ) {
    return windowsGuiAction("key", { key, modifiers });
  }
  override async screenshot(outputPath: string) {
    const safePath = await assertAllowedTargetPath(outputPath);
    await fs.mkdir(path.dirname(safePath), { recursive: true });
    return windowsGuiAction("screenshot", { path: safePath });
  }
  override async screenshotRegion(
    outputPath: string, x: number, y: number, width: number, height: number,
  ) {
    const region = [x, y, width, height].map(Math.round);
    if (!region.every(Number.isFinite) || region[2] <= 0 || region[3] <= 0)
      throw Error("WINDOWS_GUI_INVALID_REGION");
    const safePath = await assertAllowedTargetPath(outputPath);
    await fs.mkdir(path.dirname(safePath), { recursive: true });
    return windowsGuiAction("screenshot_region", {
      path: safePath, x: region[0], y: region[1],
      width: region[2], height: region[3],
    });
  }
  override async screenshotWindow(_outputPath: string, _appName?: string) {
    throw Error("WINDOWS_GUI_BACKGROUND_WINDOW_CAPTURE_NOT_AVAILABLE");
  }
  override async ocrWindow(_outputPath: string, _appName?: string, _languages: string[] = []) {
    throw Error("WINDOWS_GUI_NATIVE_OCR_NOT_AVAILABLE");
  }
  override async clipboardInfo() { return windowsGuiAction("clipboard_info"); }
  override async clipboardRead() { return windowsGuiAction("clipboard_read"); }
  override async clipboardWrite(text: string,expectedChangeCount?:number) {
    if(expectedChangeCount!==undefined)throw Error("WINDOWS_GUI_CLIPBOARD_COMPARE_NOT_AVAILABLE");
    return windowsGuiAction("clipboard_write", { text });
  }
  override async clipboardSnapshot(): Promise<any> {
    throw Error("WINDOWS_GUI_CLIPBOARD_TRANSACTION_NOT_AVAILABLE");
  }
  override async clipboardRestore(_token: string,_expectedChangeCount:number): Promise<any> {
    throw Error("WINDOWS_GUI_CLIPBOARD_TRANSACTION_NOT_AVAILABLE");
  }
  override async clipboardCopySelection(
    _timeoutMs = 2000, _restore = true,
  ): Promise<any> {
    throw Error("WINDOWS_GUI_CLIPBOARD_TRANSACTION_NOT_AVAILABLE");
  }
}

export const desktopProvider = process.platform === "win32"
  ? new WindowsDesktopProvider() : new DesktopProvider();
