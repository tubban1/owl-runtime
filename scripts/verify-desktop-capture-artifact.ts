import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {crc32,deflateSync} from "node:zlib";
import {performance} from "node:perf_hooks";
import {captureDesktopArtifact,inspectCapturePng} from "../src/providers/desktopCaptureArtifact.js";
import {observeRoutedActionOutcome,defaultVerificationForAction} from "../src/observation/actionObservation.js";
import {getActionContract} from "../src/runtime/actionContracts.js";
import {getPrimitiveCatalog,resolvePrimitive} from "../src/primitives/primitiveRuntime.js";
function chunk(kind:string,data:Buffer){
 const body=Buffer.concat([Buffer.from(kind),data]),header=Buffer.alloc(4),tail=Buffer.alloc(4);
 header.writeUInt32BE(data.length);tail.writeUInt32BE(crc32(body));return Buffer.concat([header,body,tail]);
}
function fixture(i:number){
 const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(2);ihdr.writeUInt32BE(1,4);ihdr[8]=8;ihdr[9]=2;
 return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk("IHDR",ihdr),chunk("IDAT",deflateSync(Buffer.from([0,i,0,0,0,i,0]))),chunk("IEND",Buffer.alloc(0))]);
}
const root=await fs.mkdtemp(path.join(os.tmpdir(),"owl-capture-test-"));
process.env.ALLOWED_DIRECTORIES=root;
const action="desktop.screenshot_region";
try{
 const times:number[]=[];const hashes=new Set<string>();
 for(let i=0;i<100;i++){
  const dest=path.join(root,i+".png"),png=fixture(i);
  const start=performance.now();
  const result=await captureDesktopArtifact(dest,async p=>{await fs.writeFile(p,png);return {path:p};});
  const obs=await observeRoutedActionOutcome(action,{path:dest},result);
  assert.equal(obs?.state,"ready");
  assert.equal(defaultVerificationForAction(action,{path:dest},result,obs)?.status,"verified");
  assert.equal(result.artifact.pixelWidth,2);assert.equal(result.artifact.pixelHeight,1);
  assert.deepEqual(await fs.readFile(dest),png);hashes.add(result.artifact.sha256);
  times.push(performance.now()-start);
 }
 assert.equal(hashes.size,100);
 const dest=path.join(root,"missing.png");
 await assert.rejects(captureDesktopArtifact(dest,async p=>({path:p})),/DESKTOP_CAPTURE_ARTIFACT_MISSING/);
 await assert.rejects(captureDesktopArtifact(dest,async p=>{await fs.writeFile(p,"not an image");return{path:p};}),/DESKTOP_CAPTURE_INVALID_PNG/);
 await assert.rejects(captureDesktopArtifact(dest,async p=>{await fs.writeFile(p,fixture(1).subarray(0,-3));return{path:p};}),/DESKTOP_CAPTURE_INVALID_PNG|DESKTOP_CAPTURE_TRUNCATED_PNG/);
 await assert.rejects(captureDesktopArtifact(dest,async p=>{await fs.writeFile(p,fixture(1));return{path:dest};}),/DESKTOP_CAPTURE_PROVIDER_PATH_MISMATCH/);
 await assert.rejects(captureDesktopArtifact(path.join(root,"0.png"),async()=>{throw Error("must not execute");}),/DESKTOP_CAPTURE_OUTPUT_EXISTS/);
 assert.deepEqual(await fs.readFile(path.join(root,"0.png")),fixture(0));
 const corrupt=fixture(5);corrupt[45]^=1;assert.throws(()=>inspectCapturePng(corrupt),/DESKTOP_CAPTURE_PNG_CRC_MISMATCH/);
 const fake=await observeRoutedActionOutcome(action,{path:dest},{path:dest});
 assert.equal(fake?.state,"failed");assert.equal(fake?.evidence.length,0);
 assert.equal(defaultVerificationForAction(action,{}, {},fake)?.status,"failed");
 const changed=await captureDesktopArtifact(dest,async p=>{await fs.writeFile(p,fixture(5));return{path:p};});
 await fs.writeFile(dest,fixture(6));
 const obs=await observeRoutedActionOutcome(action,{path:dest},changed);
 assert.equal(obs?.state,"failed");assert.equal(obs?.evidence.length,0);
 await fs.unlink(dest);
 const gone=await observeRoutedActionOutcome(action,{path:dest},changed);assert.equal(gone?.state,"failed");
 assert.equal(getActionContract(action).requiresVerification,true);
 assert.equal(getActionContract(action).retryPolicy,"manual");
 const catalog=getPrimitiveCatalog();
 const ocr=catalog.find(p=>p.id==="vision.ocr")?.operationContracts?.find(o=>o.op==="window");
 assert.ok((ocr?.inputSchema as any)?.required?.includes("path"));
 assert.throws(()=>resolvePrimitive("vision.ocr","window",{app_name:"fixture"}));
 const scroll=catalog.find(p=>p.id==="pointer.gesture")?.operationContracts?.find(o=>o.op==="scroll");
 assert.ok((scroll?.inputSchema as any)?.required?.includes("target"));
 assert.ok((scroll?.inputSchema as any)?.required?.includes("unit"));
 assert.ok(!(scroll?.inputSchema as any)?.properties?.kind);
 times.sort((a,b)=>a-b);
 console.log(JSON.stringify({ok:true,fixtureArtifactIterations:100,distinctHashes:hashes.size,falseSuccess:0,negativeCases:9,fixtureOnly:true,p50Ms:times[49],p95Ms:times[94],schemaChecks:true}));
}finally{await fs.rm(root,{recursive:true,force:true});}
