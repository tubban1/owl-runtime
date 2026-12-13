import {randomUUID} from "node:crypto";
import {executionOwnerKey} from "../runtime/executionContext.js";
import {desktopTargetSchema,type DesktopTarget} from "./desktopGestureContract.js";

const ttlMs=60_000, maxRefs=2048;
const baseSchema=desktopTargetSchema.omit({observation_id:true});
type Identity=ReturnType<typeof baseSchema.parse>;
const refs=new Map<string,{owner:string;identity:Identity;expires:number}>();
function prune(){
 const now=Date.now();
 for(const [id,row] of refs)if(row.expires<=now)refs.delete(id);
 while(refs.size>=maxRefs)refs.delete(refs.keys().next().value!);
}
function same(a:Identity,b:Identity){
 return a.pid===b.pid&&a.window_id===b.window_id&&a.process_start===b.process_start&&
  a.bounds.x===b.bounds.x&&a.bounds.y===b.bounds.y&&a.bounds.width===b.bounds.width&&a.bounds.height===b.bounds.height;
}
export function issueNativeWindowReferences(result:unknown){
 const envelope=result as {windows?:Array<Record<string,unknown>>};
 if(!Array.isArray(envelope?.windows))throw Error("DESKTOP_WINDOW_REFERENCE_RESPONSE_INVALID");
 const observedAt=Date.now();
 const windows=envelope.windows.slice(0,200).map(row=>{
   const identity=baseSchema.parse(row.target);
   prune();
   const id=randomUUID();
   refs.set(id,{owner:executionOwnerKey(),identity:structuredClone(identity),expires:observedAt+ttlMs});
   return {...row,target:{...identity,observation_id:id},observedAt:new Date(observedAt).toISOString(),
    expiresAt:new Date(observedAt+ttlMs).toISOString()};
 });
 return {...envelope,windows,referenceLifetimeMs:ttlMs,referenceScope:"execution-owner; re-observe after Runtime restart"};
}
export function validateNativeWindowReference(target:DesktopTarget){
 const validated=desktopTargetSchema.parse(target);
 const row=refs.get(validated.observation_id);
 if(!row||row.expires<=Date.now()||row.owner!==executionOwnerKey()||!same(row.identity,validated))
  throw Object.assign(Error("DESKTOP_WINDOW_REFERENCE_INVALID: re-observe app.lifecycle(windows) in the same workstream."),{code:"DESKTOP_WINDOW_REFERENCE_INVALID"});
}
