import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import {commitText,commitBytes,commitFileCopy,withFileCommitLocks,fsFailure,errno,classifyFilesystemError,digest} from "./filesystemCommit.js";
import {
  assertAllowedExistingPath,
  assertAllowedTargetPath,
} from "../security/pathGuard.js";
import { requireCapability } from "../security/capabilities.js";

const DEFAULT_MAX_RESULTS = 200;

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export async function getFileInfo(inputPath: string) {
  const safePath = await assertAllowedExistingPath(inputPath);
  const stat = await fs.stat(safePath);
  return {
    path: safePath,
    type: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    createdAt: stat.birthtime.toISOString(),
    mode: (stat.mode & 0o777).toString(8),
  };
}

export async function searchFiles(
  rootPath: string,
  query: string,
  maxResults = DEFAULT_MAX_RESULTS,
) {
  const root = await assertAllowedExistingPath(rootPath);
  const needle = query.toLowerCase();
  const results: Array<{ path: string; type: "file" | "directory" }> = [];

  async function walk(dir: string) {
    if (results.length >= maxResults) return;
    await assertAllowedExistingPath(dir);
    const entries = await fs.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      if (results.length >= maxResults) return;
      if (entry.isSymbolicLink()||entry.name.startsWith(".owl-fs-lock-")) continue;

      const fullPath = path.join(dir, entry.name);
      const relative = path.relative(root, fullPath);

      if (relative.toLowerCase().includes(needle)) {
        results.push({
          path: fullPath,
          type: entry.isDirectory() ? "directory" : "file",
        });
      }

      if (entry.isDirectory()) {
        await walk(fullPath);
      }
    }
  }

  await walk(root);
  return results;
}

export async function createDirectory(inputPath: string, recursive = true) {
  requireCapability("ALLOW_WRITE", true);
  const safePath = await assertAllowedTargetPath(inputPath);
  await fs.mkdir(safePath, { recursive });
  return { path: safePath, created: true };
}

export async function writeFile(
  inputPath: string,
  content: string,
  overwrite = true,
  createParents = true,
  allowNonAtomicCreate = false,
) {
  requireCapability("ALLOW_WRITE", true);
  const safePath = await assertAllowedTargetPath(inputPath);

  if (createParents) {
    await fs.mkdir(path.dirname(safePath), { recursive: true });
  }

  const commit=await withFileCommitLocks([safePath],()=>commitText(safePath,content,{mustNotExist:!overwrite,allowNonAtomicCreate}));
  return {
    path: safePath,
    bytes: Buffer.byteLength(content, "utf8"),
    contentSha256: sha256Text(content),
    commit,
  };
}

export async function appendFile(inputPath: string, content: string,allowNonAtomicCreate=false) {
  requireCapability("ALLOW_WRITE", true);
  const safePath = await assertAllowedTargetPath(inputPath);
  await fs.mkdir(path.dirname(safePath), { recursive: true });
  return withFileCommitLocks([safePath],async()=>{
    let original=Buffer.alloc(0);
    let exists=true;
    try{original=await fs.readFile(safePath);}
    catch(e){if(errno(e)!=="ENOENT")throw e;exists=false;}
    const expected=Buffer.concat([original,Buffer.from(content,"utf8")]);
    const commit=await commitBytes(safePath,expected,exists?{expectedSha256:digest(original)}:{mustNotExist:true,allowNonAtomicCreate});
    return {path:safePath,bytesAppended:Buffer.byteLength(content,"utf8"),contentSha256:digest(expected),commit};
  });
}

export async function editFile(
  inputPath: string,
  oldText: string,
  newText: string,
  replaceAll = false,
) {
  requireCapability("ALLOW_WRITE", true);
  const safePath = await assertAllowedExistingPath(inputPath);
  return withFileCommitLocks([safePath],async()=>{
  const original = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(await fs.readFile(safePath));

  if (!original.includes(oldText)) {
    throw new Error("old_text was not found; no changes were made.");
  }

  let updated: string;
  let replacements: number;

  if (replaceAll) {
    replacements = original.split(oldText).length - 1;
    updated = original.split(oldText).join(newText);
  } else {
    replacements = 1;
    updated = original.replace(oldText, newText);
  }

  const commit=await commitText(safePath,updated,{expectedSha256:sha256Text(original)});
  return {
    path: safePath,
    replacements,
    contentSha256: sha256Text(updated),commit,
  };
  });
}

export async function movePath(sourcePath: string, destinationPath: string) {
  requireCapability("ALLOW_WRITE", true);
  const source = await assertAllowedExistingPath(sourcePath);
  const destination = await assertAllowedTargetPath(destinationPath);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await withFileCommitLocks([source,destination],()=>fs.rename(source,destination));
  return { source, destination };
}

export async function copyPath(sourcePath: string, destinationPath: string, recursive = true) {
  requireCapability("ALLOW_WRITE", true);
  const source = await assertAllowedExistingPath(sourcePath);
  const destination = await assertAllowedTargetPath(destinationPath);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const info=await fs.stat(source);
  if(info.isFile()){
    if(source===destination)throw fsFailure("FS_LOCK_CONFLICT","Source and destination are the same path.","copy");
    const commit=await withFileCommitLocks([destination],()=>commitFileCopy(source,destination));
    return {source,destination,commit,contentSha256:commit.sourceSha256};
  }
  try{await fs.cp(source,destination,{recursive,force:true,filter:async src=>{
    if(path.basename(src).startsWith(".owl-fs-lock-"))throw fsFailure("FS_LOCK_CONFLICT","Source tree has active or unresolved OWL file lock.","copy");
    await assertAllowedExistingPath(src);return true;
  }});}catch(e){throw fsFailure("FS_PARTIAL_COMMIT","Recursive copy failed; destination may contain partial changes. Inspect before retry.","copy",true);}
  return {source,destination,consistency:"non_atomic_recursive_copy"};
}

export async function deletePath(inputPath: string, recursive = false) {
  requireCapability("ALLOW_DELETE", false);
  const safePath = await assertAllowedExistingPath(inputPath);
  await withFileCommitLocks([safePath],async()=>{try{await fs.rm(safePath,{recursive,force:false});}catch(e){if(recursive)throw fsFailure("FS_PARTIAL_COMMIT","Recursive delete failed; inspect remaining paths before retry.","delete",true);throw e;}});
  return { path: safePath, deleted: true };
}


const MAX_MULTI_FILE_BYTES = 512 * 1024;

export async function readMultipleFiles(paths: string[]) {
  if (paths.length === 0) throw new Error("At least one path is required.");
  if (paths.length > 50) throw new Error("read_multiple_files accepts at most 50 paths.");

  return await Promise.all(
    paths.map(async (inputPath) => {
      try {
        const safePath = await assertAllowedExistingPath(inputPath);
        const stat = await fs.stat(safePath);
        if (!stat.isFile()) throw new Error("Path is not a file.");
        if (stat.size > MAX_MULTI_FILE_BYTES) {
          throw new Error(`File is too large (max ${MAX_MULTI_FILE_BYTES} bytes).`);
        }

        return {
          path: safePath,
          ok: true as const,
          content: await fs.readFile(safePath, "utf8"),
        };
      } catch (error) {
        return {
          path: inputPath,
          ok: false as const,
          error: error instanceof Error ? error.message : String(error),
          code:classifyFilesystemError(error),
        };
      }
    }),
  );
}

export type DirectoryTreeNode = {
  name: string;
  path: string;
  type: "directory" | "file" | "other";
  children?: DirectoryTreeNode[];
  truncated?: number;
};

export async function listDirectoryTree(
  inputPath: string,
  depth = 2,
  maxEntriesPerDirectory = 100,
) {
  const root = await assertAllowedExistingPath(inputPath);
  const maxDepth = Math.min(Math.max(depth, 1), 8);
  const perDirectory = Math.min(Math.max(maxEntriesPerDirectory, 1), 500);

  async function walk(
    dir: string,
    currentDepth: number,
  ): Promise<DirectoryTreeNode[]> {
    await assertAllowedExistingPath(dir);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const visible = entries.slice(0, perDirectory);
    const nodes: DirectoryTreeNode[] = [];

    for (const entry of visible) {
      if (entry.isSymbolicLink()||entry.name.startsWith(".owl-fs-lock-")) continue;
      const fullPath = path.join(dir, entry.name);
      const type: DirectoryTreeNode["type"] = entry.isDirectory()
        ? "directory"
        : entry.isFile()
          ? "file"
          : "other";
      const node: DirectoryTreeNode = { name: entry.name, path: fullPath, type };

      if (entry.isDirectory() && currentDepth < maxDepth) {
        node.children = await walk(fullPath, currentDepth + 1);
      }
      nodes.push(node);
    }

    if (entries.length > visible.length) {
      nodes.push({
        name: "[truncated]",
        path: dir,
        type: "other",
        truncated: entries.length - visible.length,
      });
    }

    return nodes;
  }

  return {
    root,
    depth: maxDepth,
    maxEntriesPerDirectory: perDirectory,
    children: await walk(root, 1),
  };
}

export async function batchEditFiles(
  edits: Array<{
    path: string;
    oldText: string;
    newText: string;
    replaceAll?: boolean;
  }>,
) {
  requireCapability("ALLOW_WRITE", true);
  if (edits.length === 0) throw new Error("At least one edit is required.");
  if (edits.length > 100) {
    throw new Error("batch_edit_files accepts at most 100 edits.");
  }

  // Multiple edits targeting the same file must compose in the order supplied.
  // Validate the complete batch in memory first; only write after every edit
  // has succeeded so a late mismatch cannot leave earlier files half-applied.
  const resolved=await Promise.all(edits.map(async edit=>({...edit,path:await assertAllowedExistingPath(edit.path)})));
  return withFileCommitLocks(resolved.map(edit=>edit.path),async()=>{
  const files = new Map<
    string,
    { original: string; updated: string }
  >();
  const results: Array<{
    path: string;
    replacements: number;
    contentSha256?: string;
  }> = [];

  for (const edit of resolved) {
    if (!edit.oldText) throw new Error("old_text must not be empty.");
    const safePath = edit.path;
    let state = files.get(safePath);
    if (!state) {
      const original = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(await fs.readFile(safePath));
      state = { original, updated: original };
      files.set(safePath, state);
    }

    if (!state.updated.includes(edit.oldText)) {
      throw new Error(
        `old_text was not found in ${safePath}; no files were changed.`,
      );
    }

    const replacements = edit.replaceAll
      ? state.updated.split(edit.oldText).length - 1
      : 1;
    state.updated = edit.replaceAll
      ? state.updated.split(edit.oldText).join(edit.newText)
      : state.updated.replace(edit.oldText, edit.newText);

    results.push({ path: safePath, replacements });
  }

  let committed=0;
  try{
    for (const [filePath, state] of files) {
      if (state.updated !== state.original) {
        await commitText(filePath,state.updated,{expectedSha256:sha256Text(state.original)});
        committed++;
      }
    }
  }catch(e){
    if(committed)throw fsFailure("FS_PARTIAL_COMMIT",`Batch committed ${committed} file(s) before failure; no automatic replay or rollback.`,"batch",true);
    throw e;
  }

  const digests = new Map(
    [...files.entries()].map(([filePath, state]) => [
      filePath,
      sha256Text(state.updated),
    ]),
  );
  return results.map((result) => ({
    ...result,
    contentSha256: digests.get(result.path),
  }));
  });
}
