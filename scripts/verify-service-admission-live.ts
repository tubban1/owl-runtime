import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
const scratch=await fs.mkdtemp(path.join(os.tmpdir(),"owl-service-live-"));
Object.assign(process.env,{OWL_RUNTIME_MODE:"test",OWL_STATE_ROOT:path.join(scratch,"state"),PROCESS_STATE_DIR:path.join(scratch,"processes"),PROCESS_STATE_KEY_PATH:path.join(scratch,"process.key"),PROCESS_LOG_DIR:path.join(scratch,"logs"),ALLOWED_DIRECTORIES:scratch,ALLOW_SHELL:"true",OWL_RESOURCE_TEST_PARALLELISM:"8",OWL_RESOURCE_TEST_PRESSURE_MODE:"normal",OWL_SHELL_MAX_CONCURRENCY:"4",OWL_SHELL_MAX_CONCURRENCY_PER_WORKSPACE:"2"});
const {withExecutionContext}=await import("../src/runtime/executionContext.js");
const {startProcess,getProcessOutput,executeCommand,killProcess}=await import("../src/tools/shellOps.js");
const {shellConcurrencyStatus}=await import("../src/runtime/shellConcurrencyGate.js");
const workspace=path.join(scratch,"project");
await fs.mkdir(workspace);
await fs.writeFile(path.join(workspace,"index.html"),"<h1>OWL QA version 1</h1>");
const a={sessionId:"test:owner-a",requestId:"a",origin:"mcp" as const};
const b={sessionId:"test:owner-b",requestId:"b",origin:"mcp" as const};
const owned:Awaited<ReturnType<typeof startProcess>>[]=[];
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const port=()=>new Promise<number>((resolve,reject)=>{const server=net.createServer();server.once("error",reject);server.listen(0,"127.0.0.1",()=>{const addr=server.address();if(!addr||typeof addr==="string")return reject(Error("No port"));server.close(()=>resolve(addr.port));});});
const fetchReady=async(p:number)=>{for(let i=0;i<80;i++){try{const res=await fetch("http://127.0.0.1:"+p+"/",{signal:AbortSignal.timeout(1000)});if(res.ok)return await res.text();}catch{}await pause(100);}throw Error("HTTP service not ready");};
try{
  const ports=[await port(),await port()];
  assert.notEqual(ports[0],ports[1]);
  const python=process.platform==="win32"?"python":"python3";
  for(const p of ports){const record=await withExecutionContext(a,()=>startProcess(python+" -m http.server "+p+" --bind 127.0.0.1",workspace,"read"));owned.push(record);assert.equal(record.resourceLane,"service");try{assert.match(await fetchReady(p),/version 1/);}catch(error){const output=await withExecutionContext(a,()=>getProcessOutput(record.processId,2000));throw new Error("Service readiness failed: "+JSON.stringify({status:output.status,exitCode:output.exitCode,stderr:output.stderr}),{cause:error});}}
  const started=Date.now();
  const short=await withExecutionContext(a,()=>executeCommand("node --version",workspace,5000));
  assert.equal(short.exitCode,0);
  const shortMs=Date.now()-started;
  await fs.writeFile(path.join(workspace,"index.html"),"<h1>OWL QA version 2</h1>");
  for(const p of ports)assert.match(await fetchReady(p),/version 2/);
  await assert.rejects(()=>withExecutionContext(b,()=>getProcessOutput(owned[0]!.processId,1024)),/PROCESS_OWNED/);
  const output=await withExecutionContext(b,()=>getProcessOutput(owned[0]!.processId,1024,owned[0]!.controlToken));
  assert.equal(output.running,true);
  assert.equal((await shellConcurrencyStatus()).active.filter(x=>x.lane==="service").length,2);
  for(const record of owned)await withExecutionContext(a,()=>killProcess(record.processId,"SIGTERM",record.controlToken));
  for(let i=0;i<50&&(await shellConcurrencyStatus()).active.length;i++)await pause(100);
  assert.equal((await shellConcurrencyStatus()).active.length,0);
  console.log(JSON.stringify({ok:true,platform:process.platform,architecture:process.arch,realHttpServers:2,shortCommandMs:shortMs,sourceUpdateVerified:true,crossOwnerDenied:true,controlCapabilityRead:true,releaseVerified:true}));
}finally{
 for(const record of owned)try{await withExecutionContext(a,()=>killProcess(record.processId,"SIGKILL",record.controlToken));}catch{}
 await pause(200);
 await fs.rm(scratch,{recursive:true,force:true});
}
