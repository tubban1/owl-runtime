import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"owl-workspace-nas-")));
const local=path.join(root,"local"), nested=path.join(local,"nested");
const alias=path.join(root,"alias"), nas=path.join(root,"offline-nas");
const original=fs.realpath;
let nasProbes=0;
try{
  await fs.mkdir(nested,{recursive:true});
  await fs.symlink(local,alias,process.platform==="win32"?"junction":"dir");
  process.env.ALLOWED_DIRECTORIES=[nas,local,nested].join(",");
  fs.realpath=(async (...args:Parameters<typeof fs.realpath>)=>{
    if(path.resolve(String(args[0]))===nas){
      nasProbes++;
      throw Object.assign(new Error("offline NAS"),{code:"ETIMEDOUT"});
    }
    return original(...args);
  }) as typeof fs.realpath;
  const {resolveWorkspace,resolveActionWorkspaces}=await import("../src/runtime/workspaceResolver.js");
  assert.equal(await resolveWorkspace(path.join(local,"new.txt")),local);
  assert.equal(await resolveWorkspace(path.join(nested,"new.txt")),nested);
  assert.equal((await resolveActionWorkspaces("fs.write",{path:path.join(nested,"new.txt")}))[0]?.workspace,nested);
  assert.equal((await resolveActionWorkspaces("shell.exec",{cwd:local,workspace_mode:"read"}))[0]?.workspace,local);
  assert.equal(nasProbes,0,"local paths must never probe an unrelated offline NAS");
  process.env.ALLOWED_DIRECTORIES=[alias,nas].join(",");
  assert.equal(await resolveWorkspace(path.join(local,"new.txt")),local);
  assert.equal(nasProbes,1,"alias-only fallback resolves otherwise unmatched roots");
  console.log(JSON.stringify({ok:true,localOperations:4,localNasProbes:0,aliasFallback:true,nestedRoot:true}));
}finally{
  fs.realpath=original;
  await fs.rm(root,{recursive:true,force:true});
}
