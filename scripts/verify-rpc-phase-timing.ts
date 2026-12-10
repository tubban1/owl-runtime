import assert from "node:assert/strict";
import express from "express";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {RuntimeClient} from "../src/public/runtimeClient.js";
const scratch=await fs.mkdtemp(path.join(os.tmpdir(),"owl-rpc-phase-"));
Object.assign(process.env,{OWL_RUNTIME_MODE:"test",OWL_RUNTIME_ACCESS_MODE:"compat",OWL_RUNTIME_REQUIRE_SIGNED_LEASE:"false",OWL_STATE_ROOT:path.join(scratch,"state"),RUNTIME_REQUEST_REPLAY_DIR:path.join(scratch,"replay"),RUNTIME_REQUEST_REPLAY_KEY_PATH:path.join(scratch,"replay.key"),OWL_RUNTIME_API_TOKEN:"fixture-only-token"});
const {registerRuntimeHttpApi}=await import("../src/public/httpRuntimeApi.js");
const {runtimeSessionManager}=await import("../src/runtime/runtimeSessionManager.js");
const {runtimeRequestCancellationRegistry:registry}=await import("../src/runtime/requestCancellationRegistry.js");
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
let release!:()=>void,entered!:()=>void;
const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
let executions=0;
const fixture={
 info:async()=>({apiVersion:"0.1"}),
 callPrimitive:async({args}:any)=>{
  if(args?.hold){entered();await gate;}
  if(args?.fail)throw Error("FIXTURE_ERROR");
  executions++;await wait(10);return {fixture:true};
 }
} as unknown as RuntimeClient;
const app=express();app.use(express.json());registerRuntimeHttpApi(app,fixture);
const server=app.listen(0,"127.0.0.1");
await new Promise<void>(r=>server.once("listening",r));
const address=server.address();assert.ok(address&&typeof address!=="string");
const url="http://127.0.0.1:"+address.port+"/runtime/v0.1/rpc";
const session="phase-fixture-A";
const rpc=async(id:string,args:any,opts:{key?:string,token?:string,method?:string}={})=>{
 const response=await fetch(url,{method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+(opts.token??"fixture-only-token"),"x-owl-session-id":session,"x-owl-request-id":id,...(opts.key?{"x-owl-idempotency-key":opts.key}:{})},body:JSON.stringify({method:opts.method??"primitive.call",params:{primitive:"sys.exec",op:"run",args}})});
 const timings=Object.fromEntries((response.headers.get("server-timing")??"").split(",").flatMap(x=>{const m=/^\s*([a-z-]+);dur=(\d+(?:\.\d+)?)$/.exec(x);return m?[[m[1],Number(m[2])]]:[]}));
 return {status:response.status,body:await response.json(),timings,header:response.headers.get("server-timing")};
};
try{
 const unauth=await rpc("unauthorized",{}, {token:"wrong"});assert.equal(unauth.status,401);assert.equal(unauth.header,null);
 const first=await rpc("first",{}, {key:"same"});assert.equal(first.status,200);
 assert.ok(first.timings["owl-runtime-operation"]>=8);
 assert.ok(first.timings["owl-runtime-replay-scope"]>=first.timings["owl-runtime-operation"]);
 assert.ok(first.timings["owl-runtime-replay-overhead"]>=0);
 const again=await rpc("again",{}, {key:"same"});assert.equal(again.status,200);assert.equal(executions,1);
 assert.equal(again.timings["owl-runtime-operation"],undefined);
 assert.ok(again.timings["owl-runtime-replay-overhead"]>=0);
 const held=rpc("held",{hold:true});await started;
 assert.equal(runtimeSessionManager.list().find(x=>x.id===session)?.activeCalls,1);
 const duplicate=await rpc("held",{});assert.equal(duplicate.status,500);
 assert.ok(registry.list(session).some(x=>x.requestId==="held"));
 assert.equal(runtimeSessionManager.list().find(x=>x.id===session)?.activeCalls,1);
 const failure=await rpc("failed",{fail:true});assert.equal(failure.status,500);
 assert.ok(failure.timings["owl-runtime-operation"]>=0);
 assert.equal(runtimeSessionManager.list().find(x=>x.id===session)?.activeCalls,1);
 release();assert.equal((await held).status,200);
 assert.equal(runtimeSessionManager.list().find(x=>x.id===session)?.activeCalls,0);
 assert.equal(registry.list(session).length,0);
 console.log(JSON.stringify({ok:true,authenticatedTiming:true,replayedWithoutExecution:true,duplicatePreservedOwner:true,parallelFailurePreservedActiveCount:true}));
}finally{release();await new Promise<void>(r=>server.close(()=>r()));await fs.rm(scratch,{recursive:true,force:true});}
