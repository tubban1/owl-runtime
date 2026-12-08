import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import express from "express";
import {randomUUID,randomBytes} from "node:crypto";
import {pathToFileURL} from "node:url";

const state=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"owl-fs-state-")));
const local=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"owl-fs-qa-")));
const parent=process.env.OWL_FS_QA_PARENT;
const share=process.env.OWL_FS_QA_SHARE;
const mount=process.env.OWL_FS_QA_MOUNT;
const nas=parent?await fs.mkdtemp(path.join(parent,"owl-fs-qa-")):null;
let logical=nas;
process.env.OWL_RUNTIME_MODE="test";
process.env.OWL_RUNTIME_ACCESS_MODE="compat";
process.env.OWL_APPROVAL_MODE="compat";
process.env.OWL_STATE_ROOT=state;
process.env.AUDIT_LOG_PATH=path.join(state,"audit.jsonl");
process.env.AUDIT_LOG_ENABLED="true";
process.env.TASK_STAGING_EXPOSE_TO_FS="false";
process.env.ALLOW_WRITE="true";
process.env.ALLOW_DELETE="true";
process.env.OWL_RUNTIME_API_TOKEN=randomBytes(32).toString("hex");
delete process.env.OWL_FILESYSTEM_SHARE_BINDINGS;
if(nas&&share&&mount){
  // Mac tests a nonexistent logical mount name resolving to the currently
  // mounted share. Windows verifies an actual mapped path and canonical UNC.
  logical=process.platform==="darwin"?"/Volumes/owl-qa-logical-"+randomUUID():nas;
  process.env.OWL_FILESYSTEM_SHARE_BINDINGS=JSON.stringify([{root:logical,resource:share,subpath:path.relative(mount,nas)}]);
}
process.env.ALLOWED_DIRECTORIES=[local,logical].filter(Boolean).join(",");
const {registerRuntimeHttpApi}=await import("../src/public/httpRuntimeApi.js");
const {HttpRuntimeClient}=await import("../src/public/httpRuntimeClient.js");
const {parseMacMounts,selectBoundMount,smbIdentity}=await import("../src/security/shareBinding.js");
const app=express();app.use(express.json());registerRuntimeHttpApi(app);
const server=http.createServer(app);
await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
const baseUrl="http://127.0.0.1:"+(server.address() as {port:number}).port;
const make=(sessionId:string)=>new HttpRuntimeClient({baseUrl,sessionId,token:process.env.OWL_RUNTIME_API_TOKEN});
const a=make("owl-fs-qa:A"),b=make("owl-fs-qa:B");
const call=async(c:InstanceType<typeof HttpRuntimeClient>,primitive:string,op:string,args:Record<string,unknown>)=>(await c.callPrimitive({primitive,op,args}) as any).result;
let checks=0;
const ok=(value:unknown,label:string)=>{assert.ok(value,label);checks++;};
const rejectCode=async(run:()=>Promise<unknown>,code:string)=>{await assert.rejects(run,(e:any)=>e?.code===code||e?.message?.includes(code));checks++;};
const write=(c:typeof a,p:string,content:string,overwrite=false,allow=false)=>call(c,"fs.write","write",{path:p,content,overwrite,allow_non_atomic_create:allow});
const read=(c:typeof a,p:string)=>call(c,"fs.read","one",{path:p});
try{
  const m=parseMacMounts("//user@host/public on /Volumes/public-1 (smbfs, nodev)\n//user@other/public on /Volumes/public (smbfs, nodev)");
  ok(m.length===2&&m[0]?.resource==="smb://host/public","share identity ignores user and mount alias");
  if(process.platform!=="win32"){
    ok(selectBoundMount({root:"/Volumes/public",resource:"smb://host/public",subpath:""},m).root==="/Volumes/public-1","remount resolution excludes unrelated share");
    assert.throws(()=>selectBoundMount({root:"/Volumes/public",resource:"smb://host/public",subpath:""},m.slice(1)),/FS_MOUNT_UNAVAILABLE/);checks++;
  }
  ok(smbIdentity("//user@host/Public")==="smb://host/public","SMB identity normalized");
  for(const [label,root,actual] of [["local",local,local],...(nas&&logical?[["network",logical,nas]]:[])] as string[][]){
    const dir=path.join(root,"files"),p=path.join(dir,"hello.txt"),q=path.join(dir,"copy.txt"),moved=path.join(dir,"moved.txt");
    await call(a,"fs.manage","mkdir",{path:dir,recursive:true});
    let strict:string;
    try{const result=await write(a,p,"first");strict=result.commit.strategy;ok(result.commit.atomicVisibility===true,"strict create atomic");}
    catch(e:any){if(e.code!=="FS_CAPABILITY_UNSUPPORTED"||label==="local")throw e;strict=e.code;ok(!(await fs.readdir(path.join(actual,"files"))).includes("hello.txt"),"unsupported strict create leaves no final file");}
    const fallbackPath=path.join(dir,"exclusive.txt");
    const created=await write(a,fallbackPath,"exclusive",false,true);
    ok(created.commit.verified&&created.commit.noClobber,"verified create");
    if(strict==="FS_CAPABILITY_UNSUPPORTED")ok(created.commit.strategy==="exclusive_create"&&created.commit.atomicVisibility===false,"explicit weaker visibility receipt");
    await rejectCode(()=>write(b,fallbackPath,"bad",false,true),"FS_ALREADY_EXISTS");
    ok(await read(a,fallbackPath)==="exclusive","existing file unchanged");
    const overwritten=await write(a,fallbackPath,"alpha",true);
    ok(overwritten.commit.verified&&await read(a,fallbackPath)==="alpha","verified overwrite");
    await call(a,"fs.write","append",{path:fallbackPath,content:" beta"});
    await call(a,"fs.write","edit",{path:fallbackPath,old_text:"alpha",new_text:"gamma"});
    await call(a,"fs.write","batch_edit",{edits:[{path:fallbackPath,old_text:"gamma",new_text:"delta"},{path:fallbackPath,old_text:"beta",new_text:"epsilon"}]});
    ok(await read(a,fallbackPath)==="delta epsilon","append/edit/batch compose");
    await call(a,"fs.manage","copy",{source_path:fallbackPath,destination_path:q});
    await call(a,"fs.manage","move",{source_path:q,destination_path:moved});
    ok(await read(a,moved)==="delta epsilon","verified copy/move");
    ok((await call(a,"fs.stat","get",{path:moved})).type==="file","file info");
    ok((await call(a,"fs.list","directory",{path:dir})).some((x:any)=>x.name==="moved.txt"),"list");
    ok((await call(a,"fs.list","tree",{path:root,depth:2})).children.length>0,"tree");
    ok((await call(a,"fs.search","names",{root_path:root,query:"moved"})).length===1,"search");
    const many=await call(a,"fs.read","many",{paths:[moved,path.join(dir,"absent.txt")]});
    ok(many.length===2&&many[0].ok===true&&many[1].ok===false,"partial multi-read");
    await call(a,"fs.manage","delete",{path:moved});
    ok(!(await fs.readdir(path.join(actual,"files"))).includes("moved.txt"),"delete");
    const race=path.join(dir,"race.txt");
    const outcomes=await Promise.allSettled([write(a,race,"A",false,true),write(b,race,"B",false,true)]);
    ok(outcomes.filter(x=>x.status==="fulfilled").length===1,"one of two no-clobber writes");
    ok(["A","B"].includes(await read(a,race)),"no corrupted concurrent content");
    ok((await fs.readdir(path.join(actual,"files"))).every(x=>!x.includes(".tmp")&&!x.startsWith(".owl-fs-lock-")),"no ordinary staging/lock residue");
    if(label==="network"&&process.platform==="win32"){
      const unc=path.join(await fs.realpath(actual),"files","exclusive.txt");
      ok(unc.startsWith("\\\\")&&await read(a,unc)==="delta epsilon","actual authorized UNC read");
      await write(b,path.join(await fs.realpath(actual),"files","unc.txt"),"unc write",false,true);
      ok(await read(a,path.join(dir,"unc.txt"))==="unc write","actual UNC write visible on mapped path");
    }
    console.log(JSON.stringify({platform:process.platform,environment:label,strict,createStrategy:created.commit.strategy,atomicVisibility:created.commit.atomicVisibility,checksSoFar:checks,networkResourceBinding:label==="network"&&!!share}));
  }
  await rejectCode(()=>write(a,path.join(state,"not-allowed.txt"),"deny",false),"FS_AUTHORIZATION_FAILED");
  const original=fs.link;
  try{
    fs.link=(async()=>{throw Object.assign(new Error("unsupported link"),{code:"ENOTSUP"});}) as typeof fs.link;
    const forced=path.join(local,"forced-exclusive.txt");
    await rejectCode(()=>write(a,forced,"strict",false),"FS_CAPABILITY_UNSUPPORTED");
    const nonAtomic=await write(a,forced,"allowed",false,true);
    ok(nonAtomic.commit.strategy==="exclusive_create"&&!nonAtomic.commit.atomicVisibility,"capability fallback branch");
    await rejectCode(()=>write(a,forced,"clobber",false,true),"FS_ALREADY_EXISTS");
    ok(await read(a,forced)==="allowed","exclusive fallback preserves existing");
  }finally{fs.link=original;}
  // Actual write followed by a deliberately lost verification. Not an actual
  // NAS disconnect. Assert retained lock and no blind retry.
  const uncertain=path.join(local,"uncertain.txt");
  process.env.AGENTOS_FAULT_INJECTION="filesystem.after_commit_before_verify";
  await rejectCode(()=>write(a,uncertain,"committed-before-fault",true),"FS_OUTCOME_UNCERTAIN");
  delete process.env.AGENTOS_FAULT_INJECTION;
  ok(await fs.readFile(uncertain,"utf8")==="committed-before-fault","side effect actually occurred");
  await rejectCode(()=>write(b,uncertain,"unsafe replay",true),"FS_LOCK_CONFLICT");
  const log:any=await a.getDiagnostics({auditLimit:100,auditTool:"write_file"});
  ok(log.audit.recent.some((row:any)=>row.tool==="fs.write"&&row.status==="error"&&row.execution?.errorCode==="FS_OUTCOME_UNCERTAIN"),"failed write audit");
  ok(log.audit.recent.some((row:any)=>row.status==="started"&&row.execution?.operationId),"durable attempt audit");
  ok(log.audit.recent.some((row:any)=>row.status==="success"&&row.execution?.verification==="verified"),"verified success audit");
  ok(!JSON.stringify(log.audit).includes("committed-before-fault")&&!JSON.stringify(log.audit).includes(local),"audit redaction");
  const desktop=process.env.OWL_FS_QA_DESKTOP_ROOT;
  if(desktop){
    const load=(rel:string)=>import(pathToFileURL(path.resolve(desktop,rel)).href);
    const {startOwlMcpHttpServer}=await load("mcp/http-server.mjs");
    const {Client}=await load("node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js");
    const {StreamableHTTPClientTransport}=await load("node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js");
    const mcp=await startOwlMcpHttpServer({port:0,runtimeBaseUrl:baseUrl,runtimeToken:process.env.OWL_RUNTIME_API_TOKEN,timingJournal:{record(){},flush:async()=>{}}});
    const sdk=new Client({name:"owl-fs-qa",version:"1"}),transport=new StreamableHTTPClientTransport(new URL(mcp.url));
    await sdk.connect(transport);
    try{
      const target=path.join(logical??local,"mcp-proof.txt");
      const writeResult=await sdk.callTool({name:"write_file",arguments:{path:target,content:"actual MCP proof",overwrite:false,allow_non_atomic_create:true}});
      ok(!writeResult.isError&&JSON.parse(writeResult.content[0].text).commit.verified,"actual candidate MCP write");
      const denied=await sdk.callTool({name:"write_file",arguments:{path:target,content:"must not overwrite",overwrite:false,allow_non_atomic_create:true}});
      ok(denied.isError===true,"actual MCP no overwrite");
      const receipt=await sdk.callTool({name:"get_audit_log",arguments:{tool:"write_file",limit:10}});
      const payload=JSON.parse(receipt.content[0].text);
      ok(!receipt.isError&&payload.entries.some((x:any)=>x.status==="error"&&x.execution?.errorCode==="FS_ALREADY_EXISTS"),"actual MCP audit filter");
      console.log(JSON.stringify({actualDesktopMcp:true,environment:nas?"network":"local"}));
    }finally{await transport.close();await mcp.close();}
  }
  console.log(JSON.stringify({ok:true,checks,platform:process.platform,actualHttpRuntime:true,actualNas:!!nas,networkDisconnectTest:"fault injection only"}));
}finally{
  delete process.env.AGENTOS_FAULT_INJECTION;
  await new Promise<void>(r=>server.close(()=>r()));
  for(const p of [nas,local,state])if(p)await fs.rm(p,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
