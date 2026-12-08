import {resolveShareAuthorization,assertBinding,type ResolvedAuthorization} from "./shareBinding.js";
import { storageLayout } from "../storage/storageFoundation.js";
import path from "node:path";
import fs from "node:fs/promises";
import { runtimeStatePath } from "../runtime/runtimePaths.js";

export function configuredRoots(): string[] {
  return (process.env.ALLOWED_DIRECTORIES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => path.resolve(value));
}

export function runtimeOwnedRoots(): string[] {
  const exposeStaging =
    (process.env.TASK_STAGING_EXPOSE_TO_FS ?? "true").trim().toLowerCase() !==
    "false";
  if (!exposeStaging) return [];

  return [
    path.resolve(
      process.env.TASK_STAGING_DIR?.trim() ||
        storageLayout().staging,
    ),
  ];
}

export function effectiveRoots(): string[] {
  return [...new Set([...configuredRoots(), ...runtimeOwnedRoots()])];
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// The Runtime's encrypted process records, raw stdout/stderr and key must
// never become general filesystem-tool data simply because the operator's
// workspace also contains a Runtime state directory. This does not claim
// to sandbox explicit shell commands, which have their own permission gate.
function assertNotRuntimeProcessState(candidate: string): void {
  if(candidate.split(path.sep).some(part=>part.startsWith(".owl-fs-lock-")))throw new Error("Access denied: internal filesystem recovery lock.");
  const processRoot = path.resolve(
    process.env.PROCESS_STATE_DIR?.trim() || runtimeStatePath("processes"),
  );
  const logRoot = path.resolve(
    process.env.PROCESS_LOG_DIR?.trim() || path.join(processRoot, "logs"),
  );
  const keyPath = path.resolve(
    process.env.PROCESS_STATE_KEY_PATH?.trim() || runtimeStatePath("process.key"),
  );
  if (isWithin(processRoot, candidate) ||
      isWithin(logRoot, candidate) ||
      candidate === keyPath) {
    throw new Error("Access denied: runtime process state is private.");
  }
}

// Resolve only roots relevant to the requested path first. An unreachable NAS
// root must never stall an unrelated local file operation. For symlinks whose
// real destination is authorized through a different configured root, retain
// the original semantics by falling back to the remaining roots.
async function realRoots(roots: string[],strict=false): Promise<string[]> {
  const resolved: string[] = [];
  for (const root of roots) {
    try {
      resolved.push(await fs.realpath(root));
    } catch(error) {
      if(strict&&(error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
      // Missing roots must not authorize access; other roots may be valid.
    }
  }
  return resolved;
}

function pathRoots(requested: string,roots=effectiveRoots()): { near: string[]; other: string[] } {
  if (roots.length === 0) {
    throw new Error(
      "No ALLOWED_DIRECTORIES or runtime-owned staging roots are configured. Refusing filesystem access.",
    );
  }
  return {
    near: roots.filter((root) => isWithin(root, requested)),
    other: roots.filter((root) => !isWithin(root, requested)),
  };
}

export async function assertAllowedExistingPath(inputPath: string): Promise<string> {
  return assertExisting(await resolveShareAuthorization(inputPath,effectiveRoots()));
}
async function assertExisting(auth:ResolvedAuthorization):Promise<string>{
  const requested=auth.requested;
  let realRequested: string;
  try {
    realRequested = await fs.realpath(requested);
  } catch (error) {
    if((error as NodeJS.ErrnoException).code==="ENOENT")throw Object.assign(new Error("Path does not exist."),{code:"ENOENT"});
    throw error;
  }
  const { near, other } = pathRoots(requested,auth.roots);
  const matching = await realRoots(near,true);
  if (matching.some((root) => isWithin(root, realRequested))) {
    assertBinding(auth,realRequested);
    assertNotRuntimeProcessState(realRequested);
    return realRequested;
  }

  // Only an unusual symlink/alias or unauthorized path needs this slow path.
  const remaining = await realRoots(other);
  if (remaining.some((root) => isWithin(root, realRequested))) {
    assertBinding(auth,realRequested);
    assertNotRuntimeProcessState(realRequested);
    return realRequested;
  }
  if (matching.length === 0 && remaining.length === 0) {
    throw new Error("None of the configured ALLOWED_DIRECTORIES exist.");
  }
  throw new Error("Access denied: path is outside ALLOWED_DIRECTORIES.");
}

export async function assertAllowedTargetPath(inputPath: string): Promise<string> {
  const auth=await resolveShareAuthorization(inputPath,effectiveRoots());
  const requested=auth.requested;
  let exists = false;
  try {
    await fs.lstat(requested);
    exists = true;
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
    exists = false;
  }

  // Existing targets must resolve inside an allowed root, including symlinks.
  if (exists) return await assertExisting(auth);

  const { near, other } = pathRoots(requested,auth.roots);
  const matching = await realRoots(near,true);
  let remaining: string[] | null = null;

  // For a new path, validate the nearest existing ancestor after resolving symlinks.
  let ancestor = path.dirname(requested);
  while (true) {
    try {
      const realAncestor = await fs.realpath(ancestor);
      let authorized = matching.some((root) => isWithin(root, realAncestor));
      if (!authorized) {
        remaining ??= await realRoots(other);
        authorized = remaining.some((root) => isWithin(root, realAncestor));
      }
      if (!authorized) {
        throw new Error("Access denied: target parent is outside ALLOWED_DIRECTORIES.");
      }

      const relativeTail = path.relative(ancestor, requested);
      if (relativeTail.startsWith("..") || path.isAbsolute(relativeTail)) {
        throw new Error("Access denied: invalid target path.");
      }

      const target = path.resolve(realAncestor, relativeTail);
      assertBinding(auth,target);
      assertNotRuntimeProcessState(target);
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }

  throw new Error("Access denied: could not resolve an allowed parent directory.");
}

// Backward-compatible alias used by the original read-only tools.
export const assertAllowedPath = assertAllowedExistingPath;
