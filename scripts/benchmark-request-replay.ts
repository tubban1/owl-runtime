// Isolated benchmark, never reads live replay state.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";
const root=await fs.mkdtemp(path.join(os.tmpdir(),"owl-replay-perf-"));
Object.assign(process.env,{OWL_RUNTIME_MODE:"test",OWL_STATE_ROOT:path.join(root,"state"),RUNTIME_REQUEST_REPLAY_DIR:path.join(root,"replay"),RUNTIME_REQUEST_REPLAY_KEY_PATH:path.join(root,"replay.key"),RUNTIME_REQUEST_REPLAY_MAX_RECORDS:"1000"});
const modulePath=process.argv[2]?path.join(path.resolve(process.argv[2]),"src/runtime/requestReplayStore.ts"):path.resolve("src/runtime/requestReplayStore.ts");
const {withRuntimeRequestReplay:replay}=await import(pathToFileURL(modulePath).href);
const percentile=(a:number[],p:number)=>Number([...a].sort((x,y)=>x-y)[Math.ceil(a.length*p)-1].toFixed(2));
try{
 let executed=0;
 const request=(i:number)=>({sessionId:"synthetic-bench",idempotencyKey:"fixture-"+i,method:"tasks.create",params:{label:"fixture"},requestId:"request-"+i});
 const op=async()=>{executed++;return {result:"fixture"};};
 await replay(request(-1),op);
 const times:number[]=[];
 for(let i=0;i<30;i++){const t=performance.now();await replay(request(i),op);times.push(performance.now()-t);}
 const concurrent:number[]=[];
 for(let b=0;b<10;b++){
  await Promise.all(Array.from({length:3},async(_,j)=>{const t=performance.now();await replay(request(100+b*3+j),op);concurrent.push(performance.now()-t);}));
 }
 const before=executed;
 const joined=await Promise.all([0,1,2].map(()=>replay(request(500),op)));
 assert.equal(executed,before+1);assert.equal(joined.filter((x:any)=>!x.replayed).length,1);
 for(let i=0;i<30;i++)assert.equal((await replay(request(i),op)).replayed,true);
 assert.equal(executed,before+1);
 console.log(JSON.stringify({platform:process.platform,architecture:process.arch,serial:{n:times.length,p50Ms:percentile(times,.5),p95Ms:percentile(times,.95)},concurrent3:{n:concurrent.length,p50Ms:percentile(concurrent,.5),p95Ms:percentile(concurrent,.95)},deduplication:true,executions:executed}));
}finally{await fs.rm(root,{recursive:true,force:true});}
