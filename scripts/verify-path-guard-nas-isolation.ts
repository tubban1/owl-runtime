import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const scratch=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'owl-nas-pathguard-')));
const localRoot=path.join(scratch,'local');
const outsideRoot=path.join(scratch,'outside');
const symlinkRoot=path.join(scratch,'local-alias');
const nasRoot=path.join('/Volumes',`unavailable-nas-${process.pid}`,'wholehome');
await fs.mkdir(localRoot); await fs.mkdir(outsideRoot);
await fs.writeFile(path.join(localRoot,'local.txt'),'local');
await fs.writeFile(path.join(outsideRoot,'outside.txt'),'outside');
await fs.symlink(localRoot,symlinkRoot,'dir');
await fs.symlink(path.join(outsideRoot,'outside.txt'),path.join(localRoot,'escape.txt'));
process.env.OWL_RUNTIME_MODE='test';
process.env.OWL_STATE_ROOT=path.join(scratch,'runtime-private');
process.env.TASK_STAGING_EXPOSE_TO_FS='false';
process.env.ALLOWED_DIRECTORIES=`${localRoot},${nasRoot}`;
const {assertAllowedExistingPath,assertAllowedTargetPath}=await import('../src/security/pathGuard.js');
const original=fs.realpath;
let attemptedNasRoots=0;
fs.realpath=(async (...args:Parameters<typeof fs.realpath>)=>{
  if (String(args[0])===nasRoot){ attemptedNasRoots++; throw Object.assign(new Error('offline NAS'),{code:'ETIMEDOUT'}); }
  return original(...args);
}) as typeof fs.realpath;
try{
  assert.equal(await assertAllowedExistingPath(path.join(localRoot,'local.txt')),path.join(localRoot,'local.txt'));
  assert.equal(await assertAllowedTargetPath(path.join(localRoot,'new.txt')),path.join(localRoot,'new.txt'));
  assert.equal(attemptedNasRoots,0,'local reads/writes must not probe remote NAS roots');
  await assert.rejects(()=>assertAllowedExistingPath(path.join(localRoot,'escape.txt')),/Access denied/);
  await assert.rejects(()=>assertAllowedTargetPath(path.join(outsideRoot,'new.txt')),/Access denied/);
  process.env.ALLOWED_DIRECTORIES=`${symlinkRoot},${nasRoot}`;
  assert.equal(await assertAllowedExistingPath(path.join(localRoot,'local.txt')),path.join(localRoot,'local.txt'),
    'authorized symlink roots must retain original permission semantics');
  process.env.ALLOWED_DIRECTORIES=localRoot;
  await assert.rejects(()=>assertAllowedExistingPath(path.join(outsideRoot,'outside.txt')),/Access denied/);
  console.log(JSON.stringify({ok:true,localOperations:2,localNasProbes:0,symlinkEscapeDenied:true,aliasSupported:true}));
}finally{
  fs.realpath=original;
  await fs.rm(scratch,{recursive:true,force:true});
}
