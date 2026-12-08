import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
const scratch = await fs.mkdtemp(path.join(os.tmpdir(),"owl-service-gate-"));
process.env.OWL_RUNTIME_MODE="test";
process.env.OWL_STATE_ROOT=scratch;
process.env.PROCESS_STATE_DIR=path.join(scratch,"processes");
process.env.OWL_RESOURCE_TEST_PARALLELISM="8";
process.env.OWL_RESOURCE_TEST_PRESSURE_MODE="normal";
process.env.OWL_SHELL_MAX_CONCURRENCY="4";
process.env.OWL_SHELL_MAX_CONCURRENCY_PER_WORKSPACE="2";
const {acquireShellConcurrencyPermit:acquire,shellConcurrencyStatus:status}=await import("../src/runtime/shellConcurrencyGate.js");
const {isLoopbackStaticService}=await import("../src/runtime/resourceAdmission.js");
const permits: Awaited<ReturnType<typeof acquire>>[]=[];
const workspace=path.join(scratch,"project");
const get=async(id:string,command:string,kind:"managed"|"exec"="managed")=>{
  const permit=await acquire({id,command,kind,workspace,waitMs:0});
  permits.push(permit);return permit;
};
try {
  assert.ok(isLoopbackStaticService("python -m http.server 8766 --bind 127.0.0.1"));
  for(const command of ["python -m http.server 8766","python -m http.server 8766 --bind 0.0.0.0","python -m http.server 8766 --bind 127.0.0.1; npm test","npm run dev"])assert.equal(isLoopbackStaticService(command),false);
  const a=await get("service-a","python -m http.server 8766 --bind 127.0.0.1");
  const b=await get("service-b","python3 -m http.server 8767 --bind 127.0.0.1");
  assert.equal(a.lane,"service");assert.equal(b.computeCredits,1);
  await assert.rejects(()=>get("service-c","python -m http.server 8768 --bind 127.0.0.1"),/SHELL_CAPACITY_BUSY/);
  const test=await get("work-a","npm test","exec");
  assert.equal(test.computeCredits,4);
  // Heavy work still consumes all workspace compute credits; ordinary
  // lightweight work resumes when that work completes.
  await assert.rejects(()=>get("heavy-pressure","git status","exec"),/SHELL_CAPACITY_BUSY/);
  test.release();
  const medium=await get("medium","node check.mjs","exec");
  const cmd=await get("work-b","git status","exec");
  assert.equal(cmd.lane,"work");
  assert.equal((await status()).active.length,4);
  await assert.rejects(()=>get("work-c","git status","exec"),/SHELL_CAPACITY_BUSY/);
  cmd.release();medium.release();a.release();b.release();
  process.env.OWL_RESOURCE_TEST_PRESSURE_MODE="protective";
  await assert.rejects(()=>get("protected","python -m http.server 8766 --bind 127.0.0.1"),/SHELL_CAPACITY_BUSY/);
  const light=await get("recover","git status","exec");light.release();
  assert.equal((await status()).active.length,0);
  console.log(JSON.stringify({ok:true,serviceSlots:2,foregroundSlots:2,globalSlots:4,ordinaryWorkWhileServicesActive:true,pressureProtection:true,releaseRecovery:true}));
}finally{for(const p of permits)p.release();await fs.rm(scratch,{recursive:true,force:true});}
