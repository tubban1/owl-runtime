import path from "node:path";
import fs from "node:fs/promises";
import {execFile} from "node:child_process";
import {promisify} from "node:util";

const exec=promisify(execFile);
export type ShareMount={root:string;resource:string};
type Binding={root:string;resource:string;subpath:string};
export const inside=(root:string,candidate:string)=>{
  const rel=path.relative(root,candidate);
  return rel===""||(!path.isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+path.sep));
};
function failure(code:string,message:string){return Object.assign(new Error(code+": "+message),{code});}
// Canonical server/share identity: deliberately do not equate DNS aliases,
// IP addresses, distinct exports, credentials or different SMB share names.
export function smbIdentity(source:string):string|null{
  try{
    const url=new URL("smb:"+source.replaceAll("\\","/"));
    const name=url.pathname.split("/").filter(Boolean);
    if(!url.hostname||name.length!==1||url.port||url.search||url.hash)return null;
    const share=decodeURIComponent(name[0]!).toLowerCase();
    if(share==="."||share===".."||/[\\/:\x00-\x1f]/.test(share))return null;
    return "smb://"+url.hostname.toLowerCase()+"/"+encodeURIComponent(share);
  }catch{return null;}
}
function nfsIdentity(source:string):string|null{
  const m=/^([^:]+):(\/.*)$/.exec(source);
  return m?"nfs://"+m[1]!.toLowerCase()+m[2]:null;
}
export function parseMacMounts(text:string):ShareMount[]{
  const mounts:ShareMount[]=[];
  for(const row of text.split("\n")){
    const m=/^(.+) on (.+) \(([^, )]+)/.exec(row);
    if(!m)continue;
    const type=m[3],resource=type==="smbfs"?smbIdentity(m[1]!):type==="nfs"?nfsIdentity(m[1]!):null;
    mounts.push({root:path.posix.normalize(m[2]!),resource:resource??"local"});
  }
  return mounts;
}
function decodeMount(s:string){return s.replace(/\\([0-7]{3})/g,(_,v)=>String.fromCharCode(parseInt(v,8)));}
function parseLinuxMounts(text:string):ShareMount[]{
  const mounts:ShareMount[]=[];
  for(const line of text.split("\n")){
    const [left,right]=line.split(" - ");if(!left||!right)continue;
    const l=left.split(" "),r=right.split(" ");
    const type=r[0],source=decodeMount(r[1]??"");
    const resource=["cifs","smb3"].includes(type??"")?smbIdentity(source):["nfs","nfs4"].includes(type??"")?nfsIdentity(source):null;
    if(l[4])mounts.push({root:decodeMount(l[4]),resource:resource&&decodeMount(l[3]??"")==="/"?resource:"local"});
  }
  return mounts;
}
async function mountTable():Promise<ShareMount[]>{
  if(process.platform==="darwin")return parseMacMounts((await exec("/sbin/mount",[],{timeout:4000,maxBuffer:2*1024*1024})).stdout);
  if(process.platform==="linux")return parseLinuxMounts(await fs.readFile("/proc/self/mountinfo","utf8"));
  if(process.platform==="win32"){
    // Static script, no caller input, no credentials or raw output exposed.
    const {stdout}=await exec("powershell.exe",["-NoProfile","-NonInteractive","-Command","Get-SmbMapping -ErrorAction Stop | Select-Object LocalPath,RemotePath,Status | ConvertTo-Json -Compress"],{timeout:8000,maxBuffer:1024*1024,windowsHide:true});
    const parsed=JSON.parse(stdout.trim()||"[]"),rows=Array.isArray(parsed)?parsed:[parsed];
    return rows.flatMap((row:any)=>{
      const resource=typeof row.RemotePath==="string"?smbIdentity(row.RemotePath):null;
      return resource&&/^[A-Z]:$/i.test(row.LocalPath??"")&&(row.Status===0||row.Status==="OK")?[{root:row.LocalPath+"\\",resource}]:[];
    });
  }
  return [];
}
export function shareBindings(roots:string[]):Binding[]{
  const raw=process.env.OWL_FILESYSTEM_SHARE_BINDINGS?.trim();
  if(!raw)return [];
  let rows:unknown;try{rows=JSON.parse(raw);}catch{throw failure("FS_BINDING_INVALID","Invalid operator share binding JSON.");}
  if(!Array.isArray(rows)||rows.length>64)throw failure("FS_BINDING_INVALID","Share bindings must be a bounded array.");
  const seen=new Set<string>();
  return rows.map(row=>{
    if(!row||typeof row.root!=="string"||typeof row.resource!=="string"||typeof row.subpath!=="string")
      throw failure("FS_BINDING_INVALID","Each binding requires root, resource and subpath.");
    const root=path.resolve(row.root);
    if(!roots.includes(root)||seen.has(root)||!(row.resource.startsWith("smb://")?smbIdentity(row.resource.slice(4))===row.resource:/^nfs:\/\/[^/@]+\/.*$/.test(row.resource))||
       path.isAbsolute(row.subpath)||row.subpath.split(/[\\/]/).some((part:string)=>part===".."||part==="."||part.includes(":")||part.includes("\0")))
      throw failure("FS_BINDING_INVALID","Binding must correspond to one configured root and a safe relative subpath.");
    seen.add(root);return {root,resource:row.resource,subpath:row.subpath};
  });
}
function uncMount(requested:string):ShareMount|null{
  if(process.platform!=="win32")return null;
  const m=/^(\\\\[^\\]+\\[^\\]+)(?:\\|$)/.exec(requested);
  const resource=m?smbIdentity(m[1]!):null;
  return resource?{root:m![1]!+"\\",resource}:null;
}
export function selectBoundMount(binding:Binding,mounts:ShareMount[]):ShareMount{
  const candidates=mounts.filter(m=>m.resource===binding.resource);
  const current=candidates.find(m=>path.resolve(m.root,binding.subpath)===binding.root);
  if(current)return current;
  if(candidates.length!==1)throw failure(candidates.length?"FS_MOUNT_AMBIGUOUS":"FS_MOUNT_UNAVAILABLE","Configured share cannot be resolved uniquely.");
  return candidates[0]!;
}
function canonicalShareMount(m:ShareMount):ShareMount{
  if(process.platform!=="win32"||!m.resource.startsWith("smb://"))return m;
  const u=new URL(m.resource);
  return {root:path.win32.resolve("//"+u.hostname+"/"+decodeURIComponent(u.pathname.slice(1))),resource:m.resource};
}
export type ResolvedAuthorization={requested:string;roots:string[];binding?:{root:string;resource:string};mounts?:ShareMount[]};
export async function resolveShareAuthorization(input:string,roots:string[]):Promise<ResolvedAuthorization>{
  if(process.platform==="win32"&&/^(?:\\\\[?.]\\|\\\?\?\\)/.test(input))throw failure("FS_AUTHORIZATION_FAILED","Windows device namespace paths are not accepted.");
  const requested=path.resolve(input);
  const bindings=shareBindings(roots);
  const lexical=bindings.filter(b=>inside(b.root,requested)).sort((a,b)=>b.root.length-a.root.length)[0];
  if(process.platform==="win32"){
    const direct=uncMount(requested);
    const bound=lexical??bindings.find(b=>direct?.resource===b.resource&&inside(path.resolve(direct.root,b.subpath),requested));
    if(bound?.resource.startsWith("smb://")){
      const m=canonicalShareMount({root:bound.root,resource:bound.resource});
      const physical=path.resolve(m.root,bound.subpath);
      const tail=lexical?path.relative(bound.root,requested):path.relative(physical,requested);
      return {requested:path.resolve(physical,tail),roots:[physical],binding:{root:physical,resource:bound.resource},mounts:[m]};
    }
  }
  const needsMacMount=process.platform==="darwin"&&requested.startsWith("/Volumes/");
  // Never enumerate Windows SMB mappings for an unrelated local operation.
  const needsTable=!!lexical||needsMacMount||(process.platform==="linux"&&bindings.length>0)||
    (process.platform==="win32"&&bindings.length>0&&!!uncMount(requested));
  if(!needsTable)return {requested,roots:roots.filter(r=>!bindings.some(b=>b.root===r))};
  let mounts:ShareMount[];
  try{mounts=await mountTable();}catch{throw failure("FS_MOUNT_UNAVAILABLE","Cannot verify current mount identity.");}
  // UNC is itself a stable resource, but becomes authorized only via an exact
  // configured logical binding or an explicit UNC root in ALLOWED_DIRECTORIES.
  const unc=uncMount(requested);if(unc)mounts.push(unc);
  if(lexical){
    const m=canonicalShareMount(selectBoundMount(lexical,mounts));
    if(!mounts.some(x=>x.root===m.root&&x.resource===m.resource))mounts.push(m);
    const physical=path.resolve(m.root,lexical.subpath);
    return {requested:path.resolve(physical,path.relative(lexical.root,requested)),roots:[physical],binding:{root:physical,resource:lexical.resource},mounts};
  }
  for(const binding of bindings){
    const matching=mounts.filter(m=>m.resource===binding.resource&&inside(path.resolve(m.root,binding.subpath),requested));
    if(matching.length===1){
      const m=canonicalShareMount(matching[0]!);
      if(!mounts.some(x=>x.root===m.root&&x.resource===m.resource))mounts.push(m);
      const physical=path.resolve(m.root,binding.subpath);
      return {requested:path.resolve(physical,path.relative(path.resolve(matching[0]!.root,binding.subpath),requested)),roots:[physical],binding:{root:physical,resource:binding.resource},mounts};
    }
  }
  if(needsMacMount){
    const volume=requested.split("/").slice(0,3).join("/");
    if(!mounts.some(m=>m.root===volume))
      throw failure("FS_MOUNT_UNAVAILABLE","Volume is not mounted; refusing a local mountpoint stub.");
  }
  return {requested,roots:roots.filter(r=>!bindings.some(b=>b.root===r)),mounts};
}
export function assertBinding(auth:ResolvedAuthorization,realPath:string){
  if(!auth.binding)return;
  const nearest=auth.mounts?.filter(m=>inside(m.root,realPath)).sort((a,b)=>b.root.length-a.root.length)[0];
  // Windows realpath may return UNC rather than a drive letter. Only accept
  // it if it still refers to the explicitly authorized share/subtree.
  if(!inside(auth.binding.root,realPath)||nearest?.resource!==auth.binding.resource)
    throw failure("FS_MOUNT_IDENTITY_MISMATCH","Resolved path does not remain inside the bound share subtree.");
}
