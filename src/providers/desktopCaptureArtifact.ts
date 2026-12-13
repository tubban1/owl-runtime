import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {crc32,inflateSync} from "node:zlib";
import {assertAllowedTargetPath} from "../security/pathGuard.js";

const MAX_BYTES=64*1024*1024, MAX_PIXELS=50_000_000;
function failure(code:string):never{throw Object.assign(new Error(code),{code});}
export function inspectCapturePng(bytes:Buffer){
 if(bytes.length<45||!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))failure("DESKTOP_CAPTURE_INVALID_PNG");
 let offset=8,width=0,height=0,depth=0,color=0,ended=false;
 const idat:Buffer[]=[];
 while(offset+12<=bytes.length){
  const len=bytes.readUInt32BE(offset),end=offset+12+len;
  if(end>bytes.length)failure("DESKTOP_CAPTURE_TRUNCATED_PNG");
  const type=bytes.toString("ascii",offset+4,offset+8),data=bytes.subarray(offset+8,end-4);
  if(crc32(bytes.subarray(offset+4,end-4))!==bytes.readUInt32BE(end-4))failure("DESKTOP_CAPTURE_PNG_CRC_MISMATCH");
  if(offset===8&&type!=="IHDR")failure("DESKTOP_CAPTURE_INVALID_PNG");
  if(type==="IHDR"){
   if(offset!==8||len!==13)failure("DESKTOP_CAPTURE_INVALID_PNG");
   width=data.readUInt32BE(0);height=data.readUInt32BE(4);depth=data[8];color=data[9];
   if(!width||!height||width*height>MAX_PIXELS||data[10]||data[11]||data[12])failure("DESKTOP_CAPTURE_PNG_LAYOUT_UNSUPPORTED");
  }
  if(type==="IDAT")idat.push(data);
  offset=end;
  if(type==="IEND"){if(len!==0||offset!==bytes.length)failure("DESKTOP_CAPTURE_INVALID_PNG");ended=true;break;}
 }
 const channels=({0:1,2:3,3:1,4:2,6:4} as Record<number,number>)[color];
 const allowed=({0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]} as Record<number,number[]>)[color];
 if(!ended||!idat.length||!channels||!allowed?.includes(depth))failure("DESKTOP_CAPTURE_INVALID_PNG");
 const stride=Math.ceil(width*channels*depth/8)+1,expected=stride*height;
 if(expected>256*1024*1024)failure("DESKTOP_CAPTURE_SIZE_LIMIT");
 let decoded:Buffer;
 try{decoded=inflateSync(Buffer.concat(idat),{maxOutputLength:expected});}catch{failure("DESKTOP_CAPTURE_INVALID_IMAGE_DATA");}
 if(decoded.length!==expected)failure("DESKTOP_CAPTURE_INVALID_IMAGE_DATA");
 for(let y=0;y<height;y++)if(decoded[y*stride]>4)failure("DESKTOP_CAPTURE_INVALID_IMAGE_DATA");
 return {pixelWidth:width,pixelHeight:height,mimeType:"image/png",bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")};
}
export async function inspectCaptureFile(file:string){
 const before=await fs.lstat(file).catch(()=>failure("DESKTOP_CAPTURE_ARTIFACT_MISSING"));
 if(!before.isFile()||before.isSymbolicLink()||before.size<=0||before.size>MAX_BYTES)failure("DESKTOP_CAPTURE_ARTIFACT_INVALID");
 const fd=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
 try{
  const st=await fd.stat();
  if(!st.isFile()||st.ino!==before.ino||st.dev!==before.dev||st.size!==before.size)failure("DESKTOP_CAPTURE_ARTIFACT_CHANGED");
  const bytes=await fd.readFile(),after=await fd.stat();
  if(bytes.length!==st.size||after.size!==st.size||after.mtimeMs!==st.mtimeMs||after.ctimeMs!==st.ctimeMs)failure("DESKTOP_CAPTURE_ARTIFACT_CHANGED");
  return inspectCapturePng(bytes);
 }finally{await fd.close();}
}
// An unpredictable, empty, private staging directory prevents a successful
// return from accidentally accepting an old output file. Publish without
// clobbering an existing target, and verify the exact published bytes.
export async function captureDesktopArtifact(output:string,capture:(stage:string)=>Promise<unknown>){
 if(!/\.png$/i.test(output))failure("DESKTOP_CAPTURE_PNG_PATH_REQUIRED");
 const dest=await assertAllowedTargetPath(output);
 await fs.mkdir(path.dirname(dest),{recursive:true});
 if(await fs.lstat(dest).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;}))failure("DESKTOP_CAPTURE_OUTPUT_EXISTS");
 const dir=await fs.mkdtemp(path.join(path.dirname(dest),".owl-capture-"));
 const stage=path.join(dir,"capture.png"),captureId=randomUUID();
 try{
  const result=await capture(stage) as Record<string,unknown>;
  if(result?.path!==stage)failure("DESKTOP_CAPTURE_PROVIDER_PATH_MISMATCH");
  const info=await inspectCaptureFile(stage);
  await fs.chmod(stage,0o600);
  if(await assertAllowedTargetPath(output)!==dest||await fs.realpath(path.dirname(dest))!==path.dirname(dest))failure("DESKTOP_CAPTURE_TARGET_CHANGED");
  await fs.link(stage,dest);
  const [linked,original]=await Promise.all([fs.lstat(dest),fs.lstat(stage)]);
  if(!linked.isFile()||linked.ino!==original.ino||linked.dev!==original.dev||linked.size!==info.bytes)failure("DESKTOP_CAPTURE_ARTIFACT_CHANGED");
  return {...result,path:dest,artifact:{...info,captureId,path:dest,fresh:true},captureVerified:true};
 }finally{await fs.rm(dir,{recursive:true,force:true});}
}
