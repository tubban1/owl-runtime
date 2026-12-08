import { runtimeStatePath } from "./runtime/runtimePaths.js";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { envFlag } from "./security/capabilities.js";

export type AuditStatus = "started" | "success" | "error";

export interface AuditEntry {
  timestamp: string;
  tool: string;
  status: AuditStatus;
  durationMs: number;
  args: unknown;
  error?: string;
  execution?: {
    operationId:string; requestIdHash:string; ownerIdHash:string; origin:string;
    phase:string; errorCode?:string; outcomeUncertain?:boolean; recovery?:string;
    verification?:string; strategy?:string; atomicVisibility?:boolean; failedItems?:number;
  };
}

function auditPath(): string {
  return process.env.AUDIT_LOG_PATH?.trim() || runtimeStatePath("audit.jsonl");
}

function summarizeSecretLike(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return {
    redacted: true,
    bytes: Buffer.byteLength(text ?? "", "utf8"),
    sha256: createHash("sha256").update(text ?? "").digest("hex"),
  };
}

const sensitiveKeys = new Set([
  "content",
  "old_text",
  "new_text",
  "patch",
  "input",
  "command",
  "text",
  "url",
  "result",
  "manual_result",
  "control_token",
  "token",
  "handoff_token",
  "steps",
  "args",
]);

export function sanitizeAuditArgs(value: unknown, key?: string): unknown {
  if (key && sensitiveKeys.has(key)) return summarizeSecretLike(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditArgs(item));
  }

  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      result[childKey] = sanitizeAuditArgs(childValue, childKey);
    }
    return result;
  }

  return value;
}

export async function appendAudit(entry: AuditEntry): Promise<void> {
  if (!envFlag("AUDIT_LOG_ENABLED", true)) return;

  const filePath = auditPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  if(entry.execution){
    const fd=await fs.open(filePath,"a",0o600);
    try{await fd.writeFile(JSON.stringify(entry)+"\n","utf8");await fd.sync();}finally{await fd.close();}
  }else await fs.appendFile(filePath,JSON.stringify(entry)+"\n",{encoding:"utf8",mode:0o600});
}

const filesystemAliases:Record<string,string>={
  list_directory:"fs.list",read_file:"fs.read",write_file:"fs.write",append_file:"fs.append",
  edit_file:"fs.edit",batch_edit_files:"fs.batch_edit",copy_path:"fs.copy",move_path:"fs.move",
  delete_path:"fs.delete",create_directory:"fs.mkdir",file_info:"fs.info",search_files:"fs.search",
  list_directory_tree:"fs.tree",read_multiple_files:"fs.read_many",
};
export function canonicalAuditTool(tool:string){return Object.hasOwn(filesystemAliases,tool)?filesystemAliases[tool]!:tool;}
export async function readAuditLog(limit = 50, tool?: string): Promise<AuditEntry[]> {
  const filePath = auditPath();

  let text: string;
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    throw error;
  }

  const parsed: AuditEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as AuditEntry;
      if (!tool || canonicalAuditTool(entry.tool) === canonicalAuditTool(tool)) parsed.push(entry);
    } catch {
      // Ignore malformed historical lines rather than failing the tool.
    }
  }

  return parsed.slice(-Math.min(Math.max(limit, 1), 500)).reverse();
}

export function getAuditLogPath(): string {
  return auditPath();
}
