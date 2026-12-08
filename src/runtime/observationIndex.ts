import { createHmac, createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import type { PersistentTask } from "../tasks/taskStore.js";
import type { ManagedProcessRecord } from "./processStore.js";
import type { WorkspaceLeaseRecord } from "./workspaceLeaseManager.js";

export type ObservationKind = "task" | "process" | "lease";
type Row = {
  id: string;
  owner: string;
  principal?: string;
  kind: ObservationKind;
  status: string;
  createdAt: string;
  updatedAt: string;
  workspace?: string;
  parent?: string;
  orchestration?: string;
  revision?: number;
  counts?: Record<string,number>;
  pinned?: number;
  expiresAt?: string;
  exitCode?: number|null;
  workspaceMode?: "read"|"write";
};
const taskStatuses = new Set(["pending","running","paused","waiting_approval","blocked","failed","completed","cancelled"]);
const stepStatuses = ["pending","running","waiting_approval","succeeded","failed","needs_review"] as const;
function taskRow(task:PersistentTask):Row {
  const counts:Record<string,number> = Object.fromEntries(stepStatuses.map(k=>[k,0]));
  for(const step of task.steps) if(Object.hasOwn(counts,step.state)) counts[step.state]++;
  return {id:task.id,owner:task.ownerSessionId??"",principal:task.observationPrincipal,kind:"task",
    status:taskStatuses.has(task.status)?task.status:"unknown",
    createdAt:task.createdAt,updatedAt:task.updatedAt,
    parent:task.orchestration?.parentTaskId,orchestration:task.orchestration?.orchestrationId,
    revision:task.progressRevision??task.events.length,counts};
}
function processRow(p:ManagedProcessRecord):Row {
  return {id:p.processId,owner:p.ownerSessionId,principal:p.observationPrincipal,kind:"process",
    status:["running","terminating","exited","lost"].includes(p.status)?p.status:"unknown",
    createdAt:p.startedAt,updatedAt:p.updatedAt,workspace:p.workspace,workspaceMode:p.workspaceMode,
    parent:p.ownerTaskId,exitCode:p.exitCode??null};
}
function leaseRow(l:WorkspaceLeaseRecord):Row {
  return {id:l.workspace,owner:l.ownerSessionId,principal:l.observationPrincipal,kind:"lease",status:"recorded",
    createdAt:l.acquiredAt,updatedAt:l.updatedAt,workspace:l.workspace,parent:l.ownerTaskId,
    pinned:l.pinnedProcessIds.length,expiresAt:l.expiresAt,workspaceMode:"write"};
}
type Change={sequence:number;kind:ObservationKind;root:string;owner:string;principal?:string;id:string;at:string;operation:"upsert"|"remove";status:string};
type Slice={byId:Map<string,Row>;byOwner:Map<string,Set<string>>;loaded:boolean;loading?:Promise<void>;overlay?:Map<string,Row|null>};
function slice():Slice {return {byId:new Map(),byOwner:new Map(),loaded:false};}
const slices = new Map<string,Slice>();
const changes:Change[]=[];
const epoch=randomUUID();
let sequence=0;
const RETAIN=2048;
const cursorKey=randomBytes(32);
function getSlice(kind:ObservationKind,root:string){
  const key=kind+":"+root;
  let state=slices.get(key);
  if(!state){state=slice();slices.set(key,state);}
  return state;
}
function put(s:Slice,id:string,row:Row|null){
  const old=s.byId.get(id);
  if(old){const ids=s.byOwner.get(old.owner);ids?.delete(id);if(ids?.size===0)s.byOwner.delete(old.owner);}
  if(!row){s.byId.delete(id);return;}
  s.byId.set(id,row);
  let ids=s.byOwner.get(row.owner);
  if(!ids){ids=new Set();s.byOwner.set(row.owner,ids);}
  ids.add(id);
}
function commit(kind:ObservationKind,root:string,id:string,row:Row|null){
  const s=getSlice(kind,root);
  const prior=s.byId.get(id);
  if(s.loading)s.overlay?.set(id,row);
  if(s.loaded||s.loading)put(s,id,row);
  // A transfer must explicitly remove the prior observer-visible identity.
  if(prior&&row&&(prior.owner!==row.owner||prior.principal!==row.principal)){
    changes.push({sequence:++sequence,kind,root,owner:prior.owner,principal:prior.principal,id,
      at:new Date().toISOString(),operation:"remove",status:"removed"});
    if(changes.length>RETAIN)changes.shift();
  }
  // Do not record unbounded payloads or duplicate writes as execution events.
  const effective=row??prior;
  if(effective && (!prior||!row||JSON.stringify(prior)!==JSON.stringify(row))){
    changes.push({sequence:++sequence,kind,root,owner:effective.owner,principal:effective.principal,id,
      at:new Date().toISOString(),operation:row?"upsert":"remove",status:row?.status??"removed"});
    if(changes.length>RETAIN)changes.shift();
  }
}
export function prepareTaskObservation(root:string,task:PersistentTask){const row=taskRow(task);return ()=>commit("task",root,row.id,row);}
export function observeTaskDelete(root:string,id:string){commit("task",root,id,null);}
export function prepareProcessObservation(root:string,process:ManagedProcessRecord){const row=processRow(process);return ()=>commit("process",root,row.id,row);}
export function observeProcessDelete(root:string,id:string){commit("process",root,id,null);}
export function prepareLeaseObservation(root:string,lease:WorkspaceLeaseRecord){const row=leaseRow(lease);return ()=>commit("lease",root,row.id,row);}
export function observeLeaseDelete(root:string,id:string){commit("lease",root,id,null);}
async function hydrate(kind:ObservationKind,root:string,load:()=>Promise<Row[]>){
  const s=getSlice(kind,root);
  if(s.loaded)return;
  if(s.loading)return s.loading;
  s.overlay=new Map();
  const loading=Promise.resolve().then(load).then(rows=>{
    s.byId.clear();s.byOwner.clear();
    for(const row of rows)put(s,row.id,row);
    for(const [id,row] of s.overlay??[])put(s,id,row);
    s.loaded=true;
  }).finally(()=>{s.overlay=undefined;s.loading=undefined;});
  s.loading=loading;
  return loading;
}
export const hydrateTasks=(root:string,load:()=>Promise<PersistentTask[]>)=>hydrate("task",root,async()=> (await load()).map(taskRow));
export const hydrateProcesses=(root:string,load:()=>Promise<ManagedProcessRecord[]>)=>hydrate("process",root,async()=> (await load()).map(processRow));
export const hydrateLeases=(root:string,load:()=>Promise<WorkspaceLeaseRecord[]>)=>hydrate("lease",root,async()=> (await load()).map(leaseRow));
function sealCursor(value:unknown):string {
  const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",cursorKey,iv);
  const data=Buffer.concat([cipher.update(JSON.stringify(value),"utf8"),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),data]).toString("base64url");
}
function openCursor(value:string):unknown {
  const data=Buffer.from(value,"base64url");
  if(data.length<29||data.length>512)throw Error("OBSERVATION_CURSOR_INVALID");
  const cipher=createDecipheriv("aes-256-gcm",cursorKey,data.subarray(0,12));
  cipher.setAuthTag(data.subarray(12,28));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString("utf8"));
}
function ref(key:Buffer,observer:string,kind:string,id:string){
  return "observe:"+createHmac("sha256",key).update(JSON.stringify([observer,kind,id])).digest("hex");
}
export type ObservationQuery={observationRef?:string;kind?:ObservationKind;status?:string;limit?:number;cursor?:string;updatedAfter?:string;afterEvent?:string;activeOnly?:boolean};
export function readObservationIndex(roots:Record<ObservationKind,string>,observer:string,allowed:readonly string[],principal:string,key:Buffer,query:ObservationQuery={}){
  const owners=new Set(allowed);
  const now=Date.now();
  const limit=Math.min(100,Math.max(1,query.limit??25));
  const rows=[];
  for(const kind of ["task","process","lease"] as const){
    if(query.kind&&query.kind!==kind)continue;
    const s=getSlice(kind,roots[kind]);
    for(const owner of owners)for(const id of s.byOwner.get(owner)??[]){
      const row=s.byId.get(id);
      if(!row||row.principal!==principal)continue;
      if(kind==="lease"&&!row.pinned&&Date.parse(row.expiresAt??"")<=now)continue;
      if(query.status&&query.status!==row.status)continue;
      if(query.activeOnly&&!["running","terminating","recorded"].includes(row.status))continue;
      if(query.updatedAfter&&Date.parse(row.updatedAt)<=Date.parse(query.updatedAfter))continue;
      const observationRef=ref(key,observer,kind,row.id);
      if(query.observationRef&&observationRef!==query.observationRef)continue;
      rows.push({observationRef,
        ownerObservationRef:ref(key,observer,"owner",row.owner),kind,status:row.status,
        createdAt:row.createdAt,updatedAt:row.updatedAt,
        // No task/owner IDs, labels, paths, commands, arguments, outputs or arbitrary strings.
        ...(row.parent?{parentObservationRef:ref(key,observer,"task",row.parent)}:{}),
        ...(row.orchestration?{orchestrationObservationRef:ref(key,observer,"orchestration",row.orchestration)}:{}),
        ...(row.workspace?{resourceObservationRef:ref(key,observer,"workspace",row.workspace)}:{}),
        ...(row.workspaceMode?{workspaceMode:row.workspaceMode}:{}),
        ...(kind==="task"?{progressRevision:row.revision,stepCounts:row.counts}:{}),
        ...(kind==="process"?{exitCode:row.exitCode}:{}),
        ...(kind==="lease"?{pinnedProcessCount:row.pinned,expiresAt:row.expiresAt}:{}),
        evidence:"persisted_record",liveExecutionVerified:false});
    }
  }
  rows.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)||a.observationRef.localeCompare(b.observationRef));
  const scope=createHmac("sha256",key).update(JSON.stringify([observer,principal,[...owners].sort(),roots,query.observationRef??null,query.kind??null,query.status??null,query.updatedAfter??null,query.activeOnly??false])).digest("hex");
  let offsetRows=rows;
  if(query.cursor){
    let c:unknown;
    try{c=openCursor(query.cursor);}catch{}
    if(!Array.isArray(c)||c.length!==4||c[0]!==epoch||c[1]!==scope||typeof c[2]!=="string"||typeof c[3]!=="string")throw Error("OBSERVATION_CURSOR_INVALID");
    offsetRows=rows.filter(r=>r.updatedAt<c[2]||(r.updatedAt===c[2]&&r.observationRef>c[3]));
  }
  const page=offsetRows.slice(0,limit);
  const last=page.at(-1);
  let after=0;let reset=false;
  if(query.afterEvent){
    let c:unknown;
    try{c=openCursor(query.afterEvent);}catch{}
    if(!Array.isArray(c)||c.length!==3||c[0]!==epoch||c[1]!==scope||!Number.isSafeInteger(c[2])||
      c[2]>sequence||c[2]<(changes[0]?.sequence??sequence+1)-1)reset=true;
    else after=c[2];
  }
  const events=reset?[]:changes.filter(c=>c.sequence>after&&c.root===roots[c.kind]&&c.principal===principal&&owners.has(c.owner)&&(!query.kind||query.kind===c.kind)&&(!query.observationRef||query.observationRef===ref(key,observer,c.kind,c.id))).slice(0,limit);
  const lastEvent=events.at(-1)?.sequence;
  return {schemaVersion:1,scope:"single_runtime_process",readOnly:true,observedAt:new Date(now).toISOString(),
    coverage:"persisted_record_index_not_process_liveness",rows:page,
    nextCursor:offsetRows.length>limit&&last?sealCursor([epoch,scope,last.updatedAt,last.observationRef]):null,
    eventFeed:{resetRequired:reset,events:events.map(c=>({kind:c.kind,
      observationRef:ref(key,observer,c.kind,c.id),operation:c.operation,status:c.status,at:c.at})),
      nextCursor:sealCursor([epoch,scope,lastEvent??sequence]),retention:RETAIN,durable:false}};
}
