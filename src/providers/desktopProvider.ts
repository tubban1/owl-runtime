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

async function run(command: string, args: string[]) {
  return await new Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }>((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ stdout, stderr, exitCode: code ?? 1 }),
    );
  });
}


async function runWithInput(command: string, args: string[], input: string) {
  return await new Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }>((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ stdout, stderr, exitCode: code ?? 1 }),
    );
    child.stdin.end(input);
  });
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

async function helperOrFallback<T>(
  action: string,
  args: Record<string, unknown>,
  fallback: () => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  const mode = helperMode();
  if (mode !== "disabled" && (await helperInstalled())) {
    try {
      return (await helperRequest(action, args, { timeoutMs })) as T;
    } catch (error) {
      if (mode === "required") throw error;
      // A timeout or reset does not prove a GUI action failed to execute.
      // Falling back to JXA can duplicate clicks, typing, or other effects.
      const code = error && typeof error === "object" && "code" in error
        ? String((error as NodeJS.ErrnoException).code ?? "") : "";
      const message = error instanceof Error ? error.message : String(error);
      const definitelyUnavailable = ["ENOENT", "ECONNREFUSED"].includes(code) ||
        message.includes("Helper is not installed") ||
        message.includes("Helper did not create its Unix socket");
      if (!definitelyUnavailable) throw error;
    }
  }
  return await fallback();
}

async function jxa(script: string) {
  const result = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", script]);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || "JXA osascript failed.");
  }
  return result.stdout.trim();
}

type ClipboardFlavor = {
  type: string;
  data: string;
  bytes: number;
};

type ClipboardSnapshotEntry = {
  token: string;
  text: string;
  types: string[];
  items: ClipboardFlavor[][];
  totalBytes: number;
  changeCount: number;
  createdAt: number;
  sha256: string;
  safeTextRestore: boolean;
  fullFidelityRestore: boolean;
};

const clipboardSnapshots = new Map<string, ClipboardSnapshotEntry>();
const CLIPBOARD_SNAPSHOT_TTL_MS = 10 * 60_000;
const CLIPBOARD_SNAPSHOT_LIMIT = 100;
const CLIPBOARD_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;
const SAFE_TEXT_CLIPBOARD_TYPES = new Set([
  "public.utf8-plain-text",
  "public.utf16-plain-text",
  "public.text",
  "NSStringPboardType",
  "com.apple.traditional-mac-plain-text",
]);

function pruneClipboardSnapshots() {
  const cutoff = Date.now() - CLIPBOARD_SNAPSHOT_TTL_MS;
  for (const [token, entry] of clipboardSnapshots) {
    if (entry.createdAt < cutoff) clipboardSnapshots.delete(token);
  }
  while (clipboardSnapshots.size > CLIPBOARD_SNAPSHOT_LIMIT) {
    const first = clipboardSnapshots.keys().next().value as string | undefined;
    if (!first) break;
    clipboardSnapshots.delete(first);
  }
}

function appleScriptEscape(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

async function osascript(script: string) {
  const result = await run("/usr/bin/osascript", ["-e", script]);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || "osascript failed.");
  }
  return result.stdout.trim();
}

function parseNumber(value: string): number | null {
  const normalized = Number(value);
  return Number.isFinite(normalized) && normalized >= 0 ? normalized : null;
}

function cleanField(value: string): string {
  return value.replaceAll("\\n", " ").replaceAll("\\r", " ").trim();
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
      available: process.platform === "darwin",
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

    // NSWorkspace can report the foreground app without Accessibility/TCC.
    // Prefer it so helperMode=required does not depend on AX focused-app behavior.
    try {
      const raw = await jxa(
        'ObjC.import("AppKit"); var app=$.NSWorkspace.sharedWorkspace.frontmostApplication; JSON.stringify({app:ObjC.unwrap(app.localizedName),bundleIdentifier:ObjC.unwrap(app.bundleIdentifier)})',
      );
      const parsed = JSON.parse(raw) as {
        app?: string;
        bundleIdentifier?: string;
      };
      if (parsed.app) {
        return {
          app: parsed.app,
          bundleIdentifier: parsed.bundleIdentifier ?? "",
        };
      }
    } catch {
      // Fall through to the native helper / legacy compatibility path.
    }

    return await helperOrFallback(
      "frontmost_app",
      {},
      async () => {
        const name = await osascript(
          'tell application "System Events" to get name of first application process whose frontmost is true',
        );
        return { app: name };
      },
    );
  }

  async openApp(appName: string) {
    requireDesktopEnabled();
    return await helperOrFallback(
      "open_app",
      { app_name: appName },
      async () => {
        const safe = appleScriptEscape(appName);
        await osascript(`tell application "${safe}" to activate`);
        return { app: appName, activated: true };
      },
    );
  }

  async windowBounds(appName?: string) {
    requireDesktopEnabled();
    if (helperMode() !== "disabled" && (await helperInstalled())) {
      try {
        return await helperRequest("window_bounds", {
          app_name: appName,
        });
      } catch (error) {
        if (helperMode() === "required") throw error;
      }
    }
    const target =
      appName?.trim() || (await this.frontmostApp()).app;
    const safe = appleScriptEscape(target);

    const output = await osascript(`
      tell application "System Events"
        tell process "${safe}"
          if (count of windows) is 0 then return "NOT_FOUND"
          set p to position of front window
          set s to size of front window
          return (item 1 of p as text) & tab & (item 2 of p as text) & tab & (item 1 of s as text) & tab & (item 2 of s as text)
        end tell
      end tell
    `);

    if (output === "NOT_FOUND") {
      throw new Error(`No window found for application "${target}".`);
    }

    const [x, y, width, height] = output.split("\t").map(Number);
    if (![x, y, width, height].every(Number.isFinite)) {
      throw new Error(`Could not parse window bounds for "${target}".`);
    }

    return { app: target, x, y, width, height };
  }

  async uiTree(appName?: string, maxElements = 300): Promise<{
    app: string;
    elements: DesktopUiElement[];
    truncated: boolean;
  }> {
    requireDesktopEnabled();
    if (helperMode() !== "disabled" && (await helperInstalled())) {
      try {
        return await helperRequest(
          "ui_tree",
          {
            app_name: appName,
            max_elements: maxElements,
            max_depth: 16,
          },
          { timeoutMs: 30_000 },
        );
      } catch (error) {
        if (helperMode() === "required") throw error;
      }
    }
    const target =
      appName?.trim() || (await this.frontmostApp()).app;
    const safe = appleScriptEscape(target);
    const limit = Math.min(Math.max(Math.trunc(maxElements), 1), 1000);

    const output = await osascript(`
      tell application "System Events"
        tell process "${safe}"
          if (count of windows) is 0 then return ""
          set allItems to entire contents of front window
          set itemCount to count of allItems
          set maxCount to ${limit}
          if itemCount < maxCount then set maxCount to itemCount
          set outText to ""
          repeat with i from 1 to maxCount
            set e to item i of allItems
            set roleText to ""
            set nameText to ""
            set descText to ""
            set valueText to ""
            set px to "-1"
            set py to "-1"
            set sw to "-1"
            set sh to "-1"
            try
              set roleText to role of e as text
            end try
            try
              set nameText to name of e as text
            end try
            try
              set descText to description of e as text
            end try
            try
              set valueText to value of e as text
            end try
            try
              set p to position of e
              set px to item 1 of p as text
              set py to item 2 of p as text
            end try
            try
              set s to size of e
              set sw to item 1 of s as text
              set sh to item 2 of s as text
            end try
            set outText to outText & i & tab & roleText & tab & nameText & tab & descText & tab & valueText & tab & px & tab & py & tab & sw & tab & sh & linefeed
          end repeat
          return outText
        end tell
      end tell
    `);

    const elements = output
      .split("\n")
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .map((line): DesktopUiElement | null => {
        const fields = line.split("\t");
        if (fields.length < 9) return null;
        return {
          index: Number(fields[0]) || 0,
          role: cleanField(fields[1] ?? ""),
          name: cleanField(fields[2] ?? ""),
          description: cleanField(fields[3] ?? ""),
          value: cleanField(fields[4] ?? ""),
          x: parseNumber(fields[5] ?? ""),
          y: parseNumber(fields[6] ?? ""),
          width: parseNumber(fields[7] ?? ""),
          height: parseNumber(fields[8] ?? ""),
        };
      })
      .filter((item): item is DesktopUiElement => Boolean(item));

    return {
      app: target,
      elements,
      truncated: elements.length >= limit,
    };
  }

  async uiFind(
    query: string,
    appName?: string,
    maxResults = 20,
    maxElements = 500,
  ) {
    requireDesktopEnabled();
    if (helperMode() !== "disabled" && (await helperInstalled())) {
      try {
        return await helperRequest(
          "ui_find",
          {
            query,
            app_name: appName,
            max_results: maxResults,
            max_elements: maxElements,
          },
          { timeoutMs: 30_000 },
        );
      } catch (error) {
        if (helperMode() === "required") throw error;
      }
    }
    const normalized = query.trim().toLowerCase();
    if (!normalized) throw new Error("UI query cannot be empty.");

    const tree = await this.uiTree(appName, maxElements);
    const matches = tree.elements
      .filter((element) =>
        [element.name, element.description, element.value, element.role]
          .join("\n")
          .toLowerCase()
          .includes(normalized),
      )
      .slice(0, Math.min(Math.max(Math.trunc(maxResults), 1), 100));

    return {
      app: tree.app,
      query,
      matches,
      scanned: tree.elements.length,
      truncated: tree.truncated,
    };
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
    return await helperOrFallback(
      "click",
      { x: Math.round(x), y: Math.round(y) },
      async () => {
        await osascript(
          `tell application "System Events" to click at {${Math.round(x)}, ${Math.round(y)}}`,
        );
        return { x: Math.round(x), y: Math.round(y), clicked: true };
      },
    );
  }

  async clipboardInfo() {
    requireDesktopEnabled();
    const raw = await jxa(
      'ObjC.import("AppKit"); var pb=$.NSPasteboard.generalPasteboard; var its=pb.pasteboardItems.js; var types=[]; var total=0; var items=its.map(function(i){ return i.types.js.map(function(t){ var d=i.dataForType(t); var n=d ? Number(d.length) : 0; total+=n; var ty=ObjC.unwrap(t); types.push(ty); return {type:ty,bytes:n}; }); }); JSON.stringify({changeCount:Number(pb.changeCount),types:Array.from(new Set(types)),items:items,totalBytes:total})',
    );
    const parsed = JSON.parse(
      raw || '{"changeCount":0,"types":[],"items":[],"totalBytes":0}',
    ) as {
      changeCount: number;
      types: string[];
      items: Array<Array<{ type: string; bytes: number }>>;
      totalBytes: number;
    };
    const safeTextRestore =
      parsed.types.length === 0 ||
      parsed.types.every((type) => SAFE_TEXT_CLIPBOARD_TYPES.has(type));
    return {
      changeCount: parsed.changeCount,
      types: parsed.types,
      itemCount: parsed.items.length,
      totalBytes: parsed.totalBytes,
      safeTextRestore,
      fullFidelitySnapshotAvailable:
        parsed.totalBytes <= CLIPBOARD_SNAPSHOT_MAX_BYTES,
      maxSnapshotBytes: CLIPBOARD_SNAPSHOT_MAX_BYTES,
    };
  }

  async clipboardRead() {
    requireDesktopEnabled();
    const result = await run("/usr/bin/pbpaste", []);
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || "pbpaste failed.");
    }
    return { text: result.stdout };
  }

  async clipboardWrite(text: string) {
    requireDesktopEnabled();
    const result = await runWithInput("/usr/bin/pbcopy", [], text);
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || "pbcopy failed.");
    }
    return { writtenCharacters: text.length };
  }

  async clipboardSnapshot() {
    requireDesktopEnabled();
    pruneClipboardSnapshots();
    const info = await this.clipboardInfo();
    const { text } = await this.clipboardRead();
    const token =
      "clip_" +
      Date.now().toString(36) +
      "_" +
      randomUUID().replaceAll("-", "").slice(0, 12);
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");

    if (!info.fullFidelitySnapshotAvailable) {
      return {
        token: null,
        changeCount: info.changeCount,
        types: info.types,
        itemCount: info.itemCount,
        characters: text.length,
        bytes: Buffer.byteLength(text, "utf8"),
        totalClipboardBytes: info.totalBytes,
        sha256,
        safeTextRestore: info.safeTextRestore,
        fullFidelityRestore: false,
        reason:
          "Clipboard exceeds the full-fidelity snapshot size limit; automatic overwrite/restore is disabled.",
        maxSnapshotBytes: CLIPBOARD_SNAPSHOT_MAX_BYTES,
        expiresInMs: CLIPBOARD_SNAPSHOT_TTL_MS,
      };
    }

    const raw = await jxa(
      'ObjC.import("AppKit"); var pb=$.NSPasteboard.generalPasteboard; var its=pb.pasteboardItems.js; var items=its.map(function(i){ return i.types.js.map(function(t){ var d=i.dataForType(t); if(!d){return null;} return {type:ObjC.unwrap(t),data:ObjC.unwrap(d.base64EncodedStringWithOptions(0)),bytes:Number(d.length)}; }).filter(function(x){return x!==null;}); }); JSON.stringify({changeCount:Number(pb.changeCount),items:items})',
    );
    const serialized = JSON.parse(raw || '{"changeCount":0,"items":[]}') as {
      changeCount: number;
      items: ClipboardFlavor[][];
    };
    const fullSha256 = createHash("sha256")
      .update(JSON.stringify(serialized.items), "utf8")
      .digest("hex");

    clipboardSnapshots.set(token, {
      token,
      text,
      types: info.types,
      items: serialized.items,
      totalBytes: info.totalBytes,
      changeCount: serialized.changeCount,
      createdAt: Date.now(),
      sha256,
      safeTextRestore: info.safeTextRestore,
      fullFidelityRestore: true,
    });
    return {
      token,
      changeCount: serialized.changeCount,
      types: info.types,
      itemCount: serialized.items.length,
      characters: text.length,
      bytes: Buffer.byteLength(text, "utf8"),
      totalClipboardBytes: info.totalBytes,
      sha256,
      fullSha256,
      safeTextRestore: info.safeTextRestore,
      fullFidelityRestore: true,
      maxSnapshotBytes: CLIPBOARD_SNAPSHOT_MAX_BYTES,
      expiresInMs: CLIPBOARD_SNAPSHOT_TTL_MS,
    };
  }

  async clipboardRestore(token: string) {
    requireDesktopEnabled();
    pruneClipboardSnapshots();
    const entry = clipboardSnapshots.get(token);
    if (!entry) {
      throw new Error("Clipboard snapshot token is missing or expired.");
    }
    if (!entry.fullFidelityRestore) {
      throw new Error("Clipboard snapshot is not fully restorable.");
    }

    const tempPath = path.join(
      os.tmpdir(),
      "computer-mcp-clipboard-" + randomUUID() + ".json",
    );
    await fs.writeFile(
      tempPath,
      JSON.stringify({ items: entry.items }),
      { encoding: "utf8", mode: 0o600 },
    );

    try {
      const fileLiteral = JSON.stringify(tempPath);
      const script =
        'ObjC.import("AppKit"); ObjC.import("Foundation"); var file=' +
        fileLiteral +
        '; var ns=$.NSString.stringWithContentsOfFileEncodingError($(file),$.NSUTF8StringEncoding,null); var payload=JSON.parse(ObjC.unwrap(ns)); var pb=$.NSPasteboard.generalPasteboard; pb.clearContents; var arr=$.NSMutableArray.alloc.init; payload.items.forEach(function(fields){ var item=$.NSPasteboardItem.alloc.init; fields.forEach(function(f){ var data=$.NSData.alloc.initWithBase64EncodedStringOptions($(f.data),0); item.setDataForType(data,$(f.type)); }); arr.addObject(item); }); if(payload.items.length>0){pb.writeObjects(arr);} JSON.stringify({changeCount:Number(pb.changeCount),items:payload.items.length})';
      const restored = JSON.parse(await jxa(script)) as {
        changeCount: number;
        items: number;
      };
      return {
        token,
        restored: true,
        fullFidelity: true,
        itemCount: restored.items,
        changeCount: restored.changeCount,
        characters: entry.text.length,
        sha256: entry.sha256,
      };
    } finally {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
    }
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
        const { text } = await this.clipboardRead();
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
    const snapshot = await this.clipboardSnapshot();
    if (restore && !snapshot.fullFidelityRestore) {
      return {
        copied: false,
        restored: false,
        reason:
          snapshot.reason ||
          "Existing clipboard could not be snapshotted safely; copy was skipped.",
        snapshot: {
          types: snapshot.types,
          totalClipboardBytes: snapshot.totalClipboardBytes,
          fullFidelityRestore: snapshot.fullFidelityRestore,
        },
      };
    }

    await this.key("c", ["command"]);
    const changed = await this.clipboardWaitChange(
      snapshot.changeCount,
      timeoutMs,
      50,
    );

    let restored = false;
    if (changed.changed && restore) {
      await this.clipboardRestore(snapshot.token!);
      restored = true;
    }

    const copiedText =
      changed.changed &&
      typeof changed.text === "string" &&
      changed.text.length > 0;

    return {
      copied: copiedText,
      clipboardChanged: changed.changed,
      restored,
      text: copiedText ? changed.text : null,
      characters: copiedText ? changed.characters : 0,
      elapsedMs: changed.elapsedMs,
      clipboardTypes: changed.types,
      reason: !changed.changed
        ? "Clipboard did not change after Cmd+C."
        : copiedText
          ? null
          : "Clipboard changed after Cmd+C but contained no text.",
    };
  }

  async type(text: string, preserveClipboard = true) {
    requireDesktopEnabled();
    const snapshot = preserveClipboard ? await this.clipboardSnapshot() : null;
    if (snapshot && !snapshot.fullFidelityRestore) {
      throw new Error(
        "Refusing to overwrite the clipboard because a full-fidelity snapshot could not be created. Use preserve_clipboard=false only when replacing the current clipboard is acceptable.",
      );
    }

    await this.clipboardWrite(text);
    try {
      await this.key("v", ["command"]);
    } finally {
      if (snapshot) await this.clipboardRestore(snapshot.token!);
    }
    return {
      typedCharacters: text.length,
      method: "clipboard-paste",
      clipboardRestored: Boolean(snapshot),
    };
  }

  async key(
    key: string,
    modifiers: Array<"command" | "option" | "control" | "shift"> = [],
  ) {
    requireDesktopEnabled();
    if (helperMode() !== "disabled" && (await helperInstalled())) {
      // An uncertain native dispatch is never permission to replay a key.
      return await helperRequest("key", { key, modifiers });
    }

    const keyCodes: Record<string, number> = {
      enter: 36,
      return: 36,
      tab: 48,
      space: 49,
      escape: 53,
      left: 123,
      right: 124,
      down: 125,
      up: 126,
      delete: 51,
      backspace: 51,
      pageup: 116,
      pagedown: 121,
    };

    const modifierMap: Record<string, string> = {
      command: "command down",
      option: "option down",
      control: "control down",
      shift: "shift down",
    };

    const using = modifiers.length
      ? ` using {${modifiers.map((m) => modifierMap[m]).join(", ")}}`
      : "";

    const normalized = key.toLowerCase().replaceAll(" ", "");
    if (keyCodes[normalized] != null) {
      await osascript(
        `tell application "System Events" to key code ${keyCodes[normalized]}${using}`,
      );
    } else if (key.length === 1) {
      await osascript(
        `tell application "System Events" to keystroke "${appleScriptEscape(key)}"${using}`,
      );
    } else {
      throw new Error("Unsupported key name.");
    }

    return { key, modifiers };
  }

  async screenshot(outputPath: string) {
    requireDesktopEnabled();
    const safePath = await assertAllowedTargetPath(outputPath);
    await fs.mkdir(path.dirname(safePath), { recursive: true });
    return await helperOrFallback(
      "screenshot",
      { path: safePath },
      async () => {
        const result = await run("/usr/sbin/screencapture", ["-x", safePath]);
        if (result.exitCode !== 0) {
          throw new Error(result.stderr.trim() || "screencapture failed.");
        }
        return { path: safePath };
      },
      30_000,
    );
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
    if (helperMode() !== "disabled" && (await helperInstalled())) {
      try {
        return await helperRequest(
          "screenshot_region",
          {
            path: safePath,
            x: values[0],
            y: values[1],
            width: values[2],
            height: values[3],
          },
          { timeoutMs: 30_000 },
        );
      } catch (error) {
        if (helperMode() === "required") throw error;
      }
    }
    const region = values.join(",");
    const result = await run("/usr/sbin/screencapture", [
      "-x",
      "-R",
      region,
      safePath,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || "regional screencapture failed.");
    }
    return { path: safePath, x: values[0], y: values[1], width: values[2], height: values[3] };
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
          ? "Background UI Automation semantic actions are enabled. Foreground mouse/keyboard takeover remains disabled."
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
    const matches = tree.elements.filter((e: DesktopUiElement) =>
      [e.name, e.role, e.description].join(" ")
        .toLowerCase().includes(query.trim().toLowerCase()),
    ).slice(0, Math.min(100, maxResults));
    return { app: tree.app, query, matches,
      scanned: tree.elements.length, truncated: tree.truncated };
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
  override async clipboardWrite(text: string) {
    return windowsGuiAction("clipboard_write", { text });
  }
  override async clipboardSnapshot(): Promise<any> {
    throw Error("WINDOWS_GUI_CLIPBOARD_TRANSACTION_NOT_AVAILABLE");
  }
  override async clipboardRestore(_token: string): Promise<any> {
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
