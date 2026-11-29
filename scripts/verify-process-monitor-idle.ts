import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import {spawn} from 'node:child_process';
import path from 'node:path';
const root=await fs.mkdtemp(path.join(os.tmpdir(),'owl-process-monitor-idle-'));
process.env.OWL_RUNTIME_MODE='test';
process.env.PROCESS_STATE_DIR=path.join(root,'processes');
process.env.PROCESS_LOG_DIR=path.join(root,'processes','logs');
process.env.PROCESS_STATE_KEY_PATH=path.join(root,'process.key');
process.env.PROCESS_MONITOR_POLL_MS='1000';
const {writeManagedProcess,readManagedProcess}=await import('../src/runtime/processStore.js');
const {startPersistentProcessMonitor}=await import('../src/tools/shellOps.js');
const mk=(id:number)=>({version:1 as const,processId:`process_thermal_${id}`,pid:999999,command:'echo test',cwd:root,workspace:root,workspaceMode:'read' as const,ownerSessionId:'thermal:unit',startedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'exited' as const,runtimeInstanceId:'prior',stdoutPath:path.join(root,'logs',`${id}.out`),stderrPath:path.join(root,'logs',`${id}.err`),inputAvailable:false});
for(let i=0;i<40;i++)await writeManagedProcess(mk(i));
const originalReaddir=fs.readdir;
let scans=0;
fs.readdir=(async (...args:Parameters<typeof fs.readdir>)=>{if(String(args[0])===process.env.PROCESS_STATE_DIR)scans++;return originalReaddir(...args);}) as typeof fs.readdir;
try{
 startPersistentProcessMonitor();
 await new Promise(resolve=>setTimeout(resolve,3500));
 const idleScans=scans;
 assert.ok(idleScans<=2,`idle repeat scans: ${idleScans}`);
 await writeManagedProcess(mk(99));
 await new Promise(resolve=>setTimeout(resolve,1550));
 assert.ok(scans>idleScans,`watcher did not trigger revalidation after journal update: ${scans}`);
 const newRecordScans=scans;
 const child=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});
 assert.ok(child.pid);
 try{
   await writeManagedProcess({...mk(100),pid:child.pid!,status:'running'});
   await new Promise(resolve=>setTimeout(resolve,1200));
   child.kill('SIGTERM');
   await new Promise<void>(resolve=>child.once('exit',()=>resolve()));
   await new Promise(resolve=>setTimeout(resolve,1600));
   const recovered=await readManagedProcess('process_thermal_100');
   assert.equal(recovered.status,'lost','monitor must promptly reconcile a dead PID');
 }finally{if(child.exitCode===null)child.kill('SIGTERM')}
 console.log(JSON.stringify({ok:true,initialAndIdleScans:idleScans,scansAfterNewRecord:newRecordScans,deadPidReconciled:true}));
}finally{fs.readdir=originalReaddir;await fs.rm(root,{recursive:true,force:true})}
