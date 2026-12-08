import fs from "node:fs/promises";
import {createReadStream} from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {injectTestFault} from "../runtime/faultInjection.js";
import {assertAllowedTargetPath,assertAllowedExistingPath} from "../security/pathGuard.js";

export const digest=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
export const errno=(e:unknown)=>(e as NodeJS.ErrnoException)?.code;
export const unsupported=(e:unknown)=>["ENOTSUP","EOPNOTSUPP","ENOSYS"].includes(errno(e)??"");
export function fsFailure(code:string,message:string,phase:string,uncertain=false){
  return Object.assign(new Error(code+": "+message),{code,phase,uncertain});
}
export function classifyFilesystemError(error:unknown, mutation=false){
  const message=error instanceof Error?error.message:"";
  const code=errno(error)??"";
  if(code.startsWith("FS_"))return code;
  if(/Access denied|ALLOWED_DIRECTORIES|CAPABILITY_DISABLED|RUNTIME_ACCESS_LOCKED|RUNTIME_ACCESS_REVOKED/i.test(message)||["EACCES","EPERM"].includes(code))return "FS_AUTHORIZATION_FAILED";
  if(["ETIMEDOUT","ESOCKETTIMEDOUT"].includes(code))return mutation?"FS_OUTCOME_UNCERTAIN":"FS_NETWORK_TIMEOUT";
  if(["ENETUNREACH","EHOSTUNREACH","ENETDOWN","EHOSTDOWN","ECONNRESET","ENOTCONN","EPIPE","ESTALE","EIO"].includes(code))return mutation?"FS_OUTCOME_UNCERTAIN":"FS_NETWORK_UNAVAILABLE";
  if(unsupported(error)||code==="EXDEV")return "FS_CAPABILITY_UNSUPPORTED";
  if(["EBUSY","EAGAIN","EWOULDBLOCK"].includes(code)||message.includes("WORKSPACE_BUSY"))return "FS_LOCK_CONFLICT";
  if(code==="EEXIST")return "FS_ALREADY_EXISTS";
  if(code==="ENOENT"||message==="Path does not exist.")return "FS_NOT_FOUND";
  return "FS_OPERATION_FAILED";
}
export type CommitReceipt={strategy:"atomic_link"|"atomic_rename"|"exclusive_create";atomicVisibility:boolean;noClobber:boolean;verified:true;cleanup:"complete"|"pending"};
type Options={mustNotExist?:boolean;allowNonAtomicCreate?:boolean;expectedSha256?:string};
type Identity={dev:number;ino:number};
async function identity(p:string):Promise<Identity>{const s=await fs.lstat(p);if(s.isSymbolicLink())throw fsFailure("FS_PATH_CHANGED","Unexpected symbolic link.","identity");return {dev:s.dev,ino:s.ino};}
async function unchanged(p:string,before:Identity){const now=await identity(p);if(now.dev!==before.dev||now.ino!==before.ino)throw fsFailure("FS_PATH_CHANGED","Filesystem identity changed; no blind cleanup or replay.","identity",true);}
export async function fileDigest(pathname:string){const hash=createHash("sha256");for await(const chunk of createReadStream(pathname))hash.update(chunk);return hash.digest("hex");}
async function verify(pathname:string,expected:string){
  if(await fileDigest(pathname)!==expected)throw fsFailure("FS_VERIFICATION_FAILED","Content digest mismatch; do not retry blindly.","verification",true);
}
// Locks are cooperative across OWL processes sharing the same directory.
// No timeout-based stealing. External tools are not bound by this protocol.
export async function withFileCommitLocks<T>(targets:string[],run:()=>Promise<T>):Promise<T>{
  const locks=[...new Set(targets.map(t=>path.join(path.dirname(t),".owl-fs-lock-"+digest(path.basename(t).normalize("NFC").toLowerCase()).slice(0,32))))].sort();
  const acquired:Array<{lock:string;identity:Identity;parent:Identity}>=[];
  let result:T|undefined, failure:unknown, failed=false;
  try{
    for(const lock of locks){
      if(await assertAllowedExistingPath(path.dirname(lock))!==path.dirname(lock))throw fsFailure("FS_PATH_CHANGED","Lock parent changed.","lock");
      const parent=await identity(path.dirname(lock));
      try{await fs.mkdir(lock,{mode:0o700});}
      catch(e){if(errno(e)==="EEXIST")throw fsFailure("FS_LOCK_CONFLICT","Another OWL writer or unresolved lock owns this target.","lock");if(classifyFilesystemError(e,true)==="FS_OUTCOME_UNCERTAIN")throw fsFailure("FS_OUTCOME_UNCERTAIN","Lock creation did not settle; inspect before retry.","lock",true);throw e;}
      try{acquired.push({lock,identity:await identity(lock),parent});}catch{throw fsFailure("FS_RECOVERY_REQUIRED","Created lock identity could not be verified.","lock",true);}
    }
    result=await run();
  }catch(e){failed=true;failure=classifyFilesystemError(e,true)==="FS_OUTCOME_UNCERTAIN"?fsFailure("FS_OUTCOME_UNCERTAIN","Filesystem mutation did not settle; reconcile before retry.","execution",true):e;}
  // Unsettled mutation retains the lock for explicit operator reconciliation.
  if(failed&&(failure as {uncertain?:boolean})?.uncertain)throw failure;
  let cleanupFailed=false;
  for(const {lock,identity:lockId,parent} of acquired.reverse()){
    try{await unchanged(path.dirname(lock),parent);await unchanged(lock,lockId);await fs.rmdir(lock);}catch{cleanupFailed=true;}
  }
  if(cleanupFailed)throw fsFailure("FS_RECOVERY_REQUIRED","Lock cleanup failed; reconcile the target and lock before retry.","cleanup",true);
  if(failed)throw failure;
  return result!;
}

// Same-directory staging, flush, digest verification, no-clobber commit.
// No capability is inferred from IP, OS, or filesystem brand. An unsupported
// hard-link operation alone allows the explicit weaker visibility strategy.
async function commitStaged(target:string,hash:string,stageContent:(handle:import("node:fs/promises").FileHandle)=>Promise<void>,options:Options={}):Promise<CommitReceipt>{
  const parent=await identity(path.dirname(target));
  const temp=path.join(path.dirname(target),`.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let mode=0o666;
  try{mode=(await fs.stat(target)).mode&0o777;}catch(e){if(errno(e)!=="ENOENT")throw e;}
  let ownedStage=false,stageIdentity:Identity|undefined,sideEffect=false,uncertain=false,cleanup:"complete"|"pending"="complete";
  let strategy:CommitReceipt["strategy"]=options.mustNotExist?"atomic_link":"atomic_rename";
  try{
    const stage=await fs.open(temp,"wx",mode);ownedStage=true;
    try{const st=await stage.stat();stageIdentity={dev:st.dev,ino:st.ino};await stageContent(stage);await stage.sync();}finally{await stage.close();}
    await verify(temp,hash);
    injectTestFault("filesystem.after_temp_before_commit");
    // Revalidate mount/path binding immediately before commit.
    if(await assertAllowedTargetPath(target)!==target)throw fsFailure("FS_PATH_CHANGED","Target identity changed before commit.","precommit");
    await unchanged(path.dirname(target),parent);
    if(stageIdentity)await unchanged(temp,stageIdentity);
    if(options.expectedSha256!==undefined&&await fileDigest(target)!==options.expectedSha256)throw fsFailure("FS_LOCK_CONFLICT","Original content changed before commit.","precommit");
    if(options.mustNotExist){
      try{sideEffect=true;await fs.link(temp,target);}
      catch(e){
        if(errno(e)==="EEXIST"){sideEffect=false;throw fsFailure("FS_ALREADY_EXISTS","File already exists and overwrite=false.","commit");}
        if(!unsupported(e))throw e;
        sideEffect=false;
        if(!options.allowNonAtomicCreate)throw fsFailure("FS_CAPABILITY_UNSUPPORTED","Atomic no-clobber publication unavailable; allow_non_atomic_create explicitly permits exclusive creation with non-atomic visibility.","precommit");
        strategy="exclusive_create";
        // Exclusive create is enforced by filesystem/server, never check-then-overwrite.
        let handle;
        try{sideEffect=true;handle=await fs.open(target,"wx",mode);}
        catch(e){if(errno(e)==="EEXIST"){sideEffect=false;throw fsFailure("FS_ALREADY_EXISTS","File already exists and overwrite=false.","commit");}throw e;}
        try{injectTestFault("filesystem.after_exclusive_create");await handle.writeFile(createReadStream(temp));await handle.sync();}finally{await handle.close();}
      }
    }else{sideEffect=true;await fs.rename(temp,target);ownedStage=false;}
    injectTestFault("filesystem.after_commit_before_verify");
    await unchanged(path.dirname(target),parent);
    await verify(target,hash);
  }catch(e){
    if(sideEffect){
      uncertain=true;
      if(errno(e)==="FS_VERIFICATION_FAILED")throw e;
      throw fsFailure("FS_OUTCOME_UNCERTAIN","Commit or verification did not settle; inspect target and any retained staging file before retrying.","commit",true);
    }
    throw e;
  }finally{
    // Never unlink the final pathname on failure. Retain stage if outcome is
    // uncertain; it is recovery evidence, not proof of a successful commit.
    if(ownedStage&&!uncertain){
      try{await unchanged(path.dirname(target),parent);if(stageIdentity)await unchanged(temp,stageIdentity);else throw Error("unverified stage identity");await fs.unlink(temp);}catch(e){if(errno(e)!=="ENOENT")throw fsFailure("FS_RECOVERY_REQUIRED","Staging cleanup failed; reconcile before retry.","cleanup",true);}
    }
  }

  return {strategy,atomicVisibility:strategy!=="exclusive_create",noClobber:!!options.mustNotExist,verified:true,cleanup};
}

export function commitBytes(target:string,bytes:Buffer,options:Options={}){
  return commitStaged(target,digest(bytes),h=>h.writeFile(bytes),options);
}
export function commitText(target:string,content:string,options:Options={}){return commitBytes(target,Buffer.from(content,"utf8"),options);}
export async function commitFileCopy(source:string,target:string){
  const hash=await fileDigest(source);
  const receipt=await commitStaged(target,hash,h=>h.writeFile(createReadStream(source)));
  return {...receipt,sourceSha256:hash};
}
