import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'owl-shell-empty-cache-'));
const processDir = path.join(scratch, 'processes');
await fs.mkdir(path.join(processDir,'logs'),{recursive:true});
process.env.OWL_RUNTIME_MODE = 'test';
process.env.OWL_STATE_ROOT = scratch;
process.env.PROCESS_STATE_DIR = processDir;
process.env.PROCESS_STATE_KEY_PATH = path.join(scratch, 'process.key');
process.env.PROCESS_LOG_DIR = path.join(scratch, 'processes', 'logs');
process.env.OWL_RESOURCE_TEST_PARALLELISM = '8';
process.env.OWL_RESOURCE_TEST_PRESSURE_MODE = 'normal';
const { shellConcurrencyStatus } = await import('../src/runtime/shellConcurrencyGate.js');
const { writeManagedProcess } = await import('../src/runtime/processStore.js');
const originalReaddir = fs.readdir;
let scans = 0;
fs.readdir = (async (...args: Parameters<typeof fs.readdir>) => {
  if (String(args[0]) === processDir) scans++;
  return await originalReaddir(...args);
}) as typeof fs.readdir;
try {
  const first = await shellConcurrencyStatus();
  assert.equal(first.active.filter((x)=>x.source==='recovered').length,0);
  const firstScans = scans;
  assert.equal(firstScans,1);
  await new Promise((r)=>setTimeout(r,5_200));
  const second = await shellConcurrencyStatus();
  assert.equal(second.active.filter((x)=>x.source==='recovered').length,0);
  assert.equal(scans,firstScans,'empty journal re-scanned after five seconds');
  const processId='new_external_record';
  await writeManagedProcess({
    version:1,processId,pid:process.pid,command:'sleep 10',cwd:scratch,
    workspace:scratch,workspaceMode:'read',ownerSessionId:'external-owner',
    startedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),
    status:'running',runtimeInstanceId:'external-runtime',
    stdoutPath:path.join(scratch,'output.out'),stderrPath:path.join(scratch,'output.err'),
    inputAvailable:false,
  });
  const third=await shellConcurrencyStatus();
  assert.ok(third.active.some((x)=>x.id===`managed:${processId}`),
    'new recovered process not detected after journal entry creation');
  assert.equal(scans,firstScans+1,'journal change did not cause a single new scan');
  console.log(JSON.stringify({ok:true,stableIdleScans:scans-1,scansAfterNewProcess:scans,
    newProcessDetected:true}));
} finally {
  fs.readdir=originalReaddir;
  await fs.rm(scratch,{recursive:true,force:true});
}
