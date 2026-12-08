import assert from "node:assert/strict";
import {generateKeyPairSync,sign,randomBytes,randomUUID,createHash} from "node:crypto";
import fs from "node:fs/promises";
import {pathToFileURL} from "node:url";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import {performance} from "node:perf_hooks";

const root=await fs.mkdtemp(path.join(os.tmpdir(),"owl-runtime-observation-"));
process.env.OWL_RUNTIME_MODE="test";
process.env.OWL_RUNTIME_ACCESS_MODE="enforced";
process.env.OWL_RUNTIME_REQUIRE_SIGNED_LEASE="true";
delete process.env.OWL_RUNTIME_LEASE_PUBLIC_KEY_PEM;
delete process.env.OWL_RUNTIME_LEASE_PUBLIC_KEY_B64;
delete process.env.OWL_RUNTIME_LEASE_PUBLIC_KEY_FILE;
process.env.OWL_STATE_ROOT=path.join(root,"state");
process.env.TASK_DIR=path.join(root,"state","tasks");
process.env.TASK_KEY_PATH=path.join(root,"state","task.key");
process.env.PROCESS_STATE_DIR=path.join(root,"state","processes");
process.env.PROCESS_STATE_KEY_PATH=path.join(root,"state","process.key");
process.env.WORKSPACE_LEASE_DIR=path.join(root,"state","leases");
process.env.TASK_STAGING_DIR=path.join(root,"state","staging");
process.env.ALLOWED_DIRECTORIES=root;
process.env.ALLOW_WRITE="true";
process.env.ALLOW_SHELL="true";
process.env.OWL_APPROVAL_MODE="compat";
process.env.OWL_RUNTIME_API_TOKEN=randomBytes(32).toString("hex");
const {privateKey,publicKey}=generateKeyPairSync("ed25519");
const cloud=generateKeyPairSync("ed25519");
process.env.OWL_RUNTIME_LEASE_PUBLIC_KEY_B64=Buffer.from(cloud.publicKey.export({type:"spki",format:"pem"})).toString("base64");
process.env.OWL_HUMAN_APPROVAL_PUBLIC_KEY_B64=publicKey.export({format:"der",type:"spki"}).toString("base64");
const {registerRuntimeHttpApi}=await import("../src/public/httpRuntimeApi.js");
const {HttpRuntimeClient}=await import("../src/public/httpRuntimeClient.js");
const {authorizeRuntimeAccess}=await import("../src/runtime/runtimeAccessState.js");
const {readPersistentTask,writePersistentTask}=await import("../src/tasks/taskStore.js");
const {ensureWorkspaceWriteLease,releaseWorkspaceLease}=await import("../src/runtime/workspaceLeaseManager.js");
const {withExecutionContext}=await import("../src/runtime/executionContext.js");
const {observationPrincipal}=await import("../src/runtime/observationPrincipal.js");
const app=express();app.use(express.json());registerRuntimeHttpApi(app);
const server=http.createServer(app);
await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
const port=(server.address() as {port:number}).port;
const url="http://127.0.0.1:"+port;
const ownerA="owl-workstream:"+randomUUID(),ownerB="owl-workstream:"+randomUUID(),ownerC="owl-workstream:"+randomUUID();
const client=(sessionId:string)=>new HttpRuntimeClient({baseUrl:url,sessionId,token:process.env.OWL_RUNTIME_API_TOKEN});
const a=client(ownerA),b=client(ownerB),c=client(ownerC);
const workspace=path.join(root,"workspace");
await fs.mkdir(workspace);
await fs.mkdir(path.join(workspace,".git"));
const source=path.join(workspace,"private-source.txt");
await fs.writeFile(source,"PRIVATE_FILE_CONTENT");
const access=async(principalId:string)=>{
  const claims={schemaVersion:1,issuer:"owl-cloud",audience:"owl-runtime",leaseId:"lease_observation_"+randomUUID(),
    userId:principalId,organizationId:"org_observe",deviceId:"dev_observe",plan:"trial",entitlementStatus:"trial_active",entitlementVersion:1,
    features:{runtime:true,shell:true,browser:true,gui:true,persistentTasks:true,scheduler:true,loops:true,userSkills:true,remoteCommands:true,skillLibrary:true,cloudWorker:true},
    limits:{devices:2,concurrentTasks:8,cloudWorkerMinutes:300,storageMb:2048},
    issuedAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+600000).toISOString()};
  const input="owllease1."+Buffer.from(JSON.stringify(claims)).toString("base64url");
  const token=input+"."+sign(null,Buffer.from(input),cloud.privateKey).toString("base64url");
  return authorizeRuntimeAccess({deviceId:"dev_observe",leaseToken:token});
};
let checks=0;
function check(value:unknown,message:string){assert.ok(value,message);checks++;}
let procId:string|undefined;
const state=await access("principal_a");
const principal=observationPrincipal(state)!;
check(state.grant?.signatureVerified===true,"actual signed account lease");
const scope={domain:"OWL_OBSERVATION_GRANT_V1",observerOwnerId:ownerA,targetOwnerIds:[ownerB],issuedAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+300000).toISOString(),referenceKey:randomBytes(32).toString("hex"),principalBinding:principal};
const signed=(s=scope)=>({scope:s,signature:sign(null,Buffer.from(JSON.stringify(s)),privateKey).toString("base64")});
async function observe(sessionId:string,body:unknown,token=process.env.OWL_RUNTIME_API_TOKEN){
  const response=await fetch(url+"/runtime/v0.1/observation",{method:"POST",headers:{"content-type":"application/json","x-owl-session-id":sessionId,authorization:"Bearer "+token},body:JSON.stringify(body)});
  return {status:response.status,body:await response.json() as any};
}
try{
  const taskInput={label:"PRIVATE_TASK_LABEL",steps:[{id:"read",action:"fs.read",args:{path:source}}]};
  const ta=await a.createTask(taskInput);
  const tb=await b.createTask(taskInput);
  const tc=await c.createTask(taskInput);
  check((await a.listTasks()).every(t=>t.ownerSessionId===ownerA),"task_list owner scoped");
  for(const method of ["tasks.get","tasks.start","tasks.pause","tasks.cancel","tasks.delete"]){
    await assert.rejects(()=>a.invoke(method,{taskId:tb.id}),/TASK_OWNED/);checks++;
  }
  check((await observe(ownerA,signed(),"invalid")).status===401,"bearer required");
  check((await observe(ownerC,signed())).status===403,"grant not transferable");
  check((await observe(ownerA,{...signed(),scope:{...scope,targetOwnerIds:[ownerB,ownerC]}})).status===403,"tamper refused");
  check((await observe(ownerA,signed({...scope,expiresAt:new Date(Date.now()-1).toISOString()}))).status===403,"expired grant refused");
  check((await observe(ownerA,{...signed(),validateOnly:true})).body.result.authorized===true,"signed scope validated");
  const page=await observe(ownerA,{...signed(),query:{kind:"task"}});
  check(page.status===200&&page.body.result.rows.length===1,"only target task");
  const taskRow=page.body.result.rows[0],encoded=JSON.stringify(page.body);
  for(const secret of [ownerA,ownerB,ownerC,ta.id,tb.id,tc.id,source,"PRIVATE_TASK_LABEL","PRIVATE_FILE_CONTENT",scope.referenceKey])check(!encoded.includes(secret),"redacted "+secret.slice(0,8));
  check(taskRow.status==="pending"&&taskRow.stepCounts.pending===1,"pending facts");
  await assert.rejects(()=>a.cancelTask(taskRow.observationRef),/Invalid persistent task id/);checks++;
  const before=page.body.result.eventFeed.nextCursor;
  const run=await b.runTask({taskId:tb.id});
  const after=await observe(ownerA,{...signed(),query:{kind:"task",afterEvent:before}});
  check(after.body.result.rows[0].status==="completed","actual task completion indexed");
  check(after.body.result.rows[0].stepCounts.succeeded===1,"actual succeeded step indexed");
  check(after.body.result.eventFeed.events.length>0,"incremental event cursor");
  check(after.body.result.rows[0].observationRef===taskRow.observationRef,"stable observation ref");
  const ctx={sessionId:ownerB,requestId:"lease-test",origin:"api" as const,observationPrincipal:principal};
  await withExecutionContext(ctx,()=>ensureWorkspaceWriteLease(workspace,{context:ctx,purpose:"PRIVATE_LEASE_PURPOSE"}));
  const blocked={...ctx,sessionId:ownerC,requestId:"conflict"};
  await assert.rejects(()=>withExecutionContext(blocked,()=>ensureWorkspaceWriteLease(workspace,{context:blocked})),/WORKSPACE_BUSY/);checks++;
  const leases=await observe(ownerA,{...signed(),query:{kind:"lease"}});
  check(leases.body.result.rows.length===1&&leases.body.result.rows[0].status==="recorded","lease projection");
  check(!JSON.stringify(leases.body).includes("PRIVATE_LEASE_PURPOSE"),"lease purpose withheld");
  await withExecutionContext(ctx,()=>releaseWorkspaceLease(workspace,{context:ctx}));
  check((await observe(ownerA,{...signed(),query:{kind:"lease"}})).body.result.rows.length===0,"release reflected");
  const started=await b.callPrimitive({primitive:"process.manage",op:"start",args:{command:JSON.stringify(process.execPath)+" -e "+JSON.stringify("setTimeout(()=>{},5000)"),cwd:workspace,workspace_mode:"read"}}) as any;
  procId=started.result?.processId;
  check(typeof procId==="string","managed process started");
  const processPage=await observe(ownerA,{...signed(),query:{kind:"process"}});
  check(processPage.body.result.rows.some((x:any)=>x.status==="running"),"managed process persisted running");
  check(!JSON.stringify(processPage.body).includes(procId!),"process execution id hidden");
  check(!JSON.stringify(processPage.body).includes(workspace),"workspace path hidden");
  await assert.rejects(()=>a.callPrimitive({primitive:"process.manage",op:"kill",args:{process_id:procId}}),/PROCESS_OWNED/);checks++;
  const all=await observe(ownerA,{...signed(),query:{limit:1}});
  check(all.body.result.rows.length===1&&all.body.result.nextCursor,"page limit");
  const next=await observe(ownerA,{...signed(),query:{limit:1,cursor:all.body.result.nextCursor}});
  check(next.body.result.rows[0].observationRef!==all.body.result.rows[0].observationRef,"distinct second page");
  const durations=[];
  for(let i=0;i<60;i++){const t=performance.now();const resp=await observe(ownerA,signed());assert.equal(resp.status,200);durations.push(performance.now()-t);}
  durations.sort((x,y)=>x-y);
  console.log(JSON.stringify({warmHttpQueries:durations.length,p50Ms:durations[29],p95Ms:durations[56]}));
  // Test actual tenant switch using the same device and identical owner ID.
  await access("principal_b");
  check((await observe(ownerA,signed())).status===403,"old account grant refused");
  const secondState=await access("principal_b");
  const secondScope={...scope,principalBinding:observationPrincipal(secondState)!};
  const other=await observe(ownerA,signed(secondScope));
  check(other.status===200&&other.body.result.rows.length===0,"same owner id cannot expose prior tenant records");
  await access("principal_a");
  await b.callPrimitive({primitive:"process.manage",op:"kill",args:{process_id:procId}});procId=undefined;
  const desktopRoot=process.env.OWL_DESKTOP_OBSERVATION_TEST_ROOT;
  if(desktopRoot){
    const load=async(rel:string)=>import(pathToFileURL(path.join(desktopRoot,rel)).href);
    const {startOwlMcpHttpServer}=await load("mcp/http-server.mjs");
    const {PlannerContinuationStore}=await load("electron/services/planner-continuation-store.mjs");
    const {createObservationScope}=await load("electron/services/workstream-observation.mjs");
    const {RuntimeHttpClient}=await load("electron/runtime-http-client.mjs");
    const {Client}=await load("node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js");
    const {StreamableHTTPClientTransport}=await load("node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js");
    const store=new PlannerContinuationStore({file:path.join(root,"planner-continuation.json")});
    const host=await startOwlMcpHttpServer({port:0,runtimeBaseUrl:url,runtimeToken:process.env.OWL_RUNTIME_API_TOKEN,
      plannerContinuation:store,timingJournal:{record(){},flush:async()=>{}}});
    const transports:any[]=[];
    async function connect(name:string){
      const c=new Client({name,version:"1"});const t=new StreamableHTTPClientTransport(new URL(host.url));
      await c.connect(t);transports.push(t);return c;
    }
    async function call(c:any,name:string,args:any){
      const r=await c.callTool({name,arguments:args});assert.equal(r.isError??false,false,JSON.stringify(r.content));
      return JSON.parse(r.content[0].text);
    }
    try{
      const aa=await connect("observer-client"),bb=await connect("target-client"),cc=await connect("denied-client");
      const ao=(await call(aa,"workstream_open",{goal:"observe"})).workstreamId;
      const bo=(await call(bb,"workstream_open",{goal:"PRIVATE_REAL_MCP_GOAL"})).workstreamId;
      const co=(await call(cc,"workstream_open",{goal:"ungranted"})).workstreamId;
      check(store.observation.candidates(principal).length===3,"real MCP owners bound to signed lease");
      const grantScope=createObservationScope(ao,[bo],principal);
      const grant={scope:grantScope,signature:sign(null,Buffer.from(JSON.stringify(grantScope)),privateKey).toString("base64")};
      await store.observation.approve(grant,new RuntimeHttpClient({baseUrl:url,sessionId:ao,token:process.env.OWL_RUNTIME_API_TOKEN}));
      const created=await call(bb,"task_create",{workstream_id:bo,label:"PRIVATE_REAL_MCP_TASK",steps:[{id:"read",action:"fs.read",args:{path:source}}]});
      check(typeof created.id==="string","real MCP durable task created");
      const q=(kind:string)=>call(aa,"workstream_observe",{workstream_id:ao,kind});
      const initial=await q("task");
      check(initial.rows.length===1&&initial.rows[0].status==="pending","real MCP observer sees actual Runtime task");
      const work=await q("workstream");
      check(work.rows.length===1&&work.rows[0].systemObserved.recentTools.some((x:any)=>x.tool==="task_create"),"real MCP tool evidence recorded");
      check(initial.rows[0].ownerObservationRef===work.rows[0].observationRef,"same observation identity across projections");
      check(!JSON.stringify([initial,work]).includes(bo)&&!JSON.stringify([initial,work]).includes("PRIVATE_REAL_MCP"),"no raw owner or free text through MCP");
      const denied=await cc.callTool({name:"workstream_observe",arguments:{workstream_id:co,kind:"task"}});
      check(denied.isError===true,"ungranted actual MCP client denied");
      await call(bb,"task_run",{workstream_id:bo,task_id:created.id});
      check((await q("task")).rows[0].status==="completed","actual Runtime task transition through MCP");
      store.observation.revoke(ao,principal);
      const revoked=await aa.callTool({name:"workstream_observe",arguments:{workstream_id:ao}});
      check(revoked.isError===true,"revocation enforced through MCP");
      console.log(JSON.stringify({actualDesktopRuntimeMcpIntegration:true,independentMcpClients:3,actualSignedLease:true}));
    }finally{for(const t of transports)await t.close().catch(()=>{});await host.close();}
  }
  console.log(JSON.stringify({ok:true,checks,actualHttpRuntime:true,actualDurableTask:true,actualManagedProcess:true,actualLeaseConflict:true,tenantIsolation:true}));
}finally{
  if(procId)await b.callPrimitive({primitive:"process.manage",op:"kill",args:{process_id:procId}}).catch(()=>{});
  await new Promise<void>(r=>server.close(()=>r()));
  await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
