import {randomUUID} from "node:crypto";
import {executionOwnerKey} from "../runtime/executionContext.js";
export type ClipboardFlavor={type:string;data:string;bytes:number};
export type NativeClipboardSnapshot={changeCount:number;items:ClipboardFlavor[][];types:string[];totalBytes:number;text:string};
export const CLIPBOARD_SNAPSHOT_MAX_BYTES=4*1024*1024;
export const CLIPBOARD_SNAPSHOT_TTL_MS=10*60_000;
const entries=new Map<string,{owner:string;expires:number;value:NativeClipboardSnapshot}>();
function prune(){
 const now=Date.now();
 for(const [id,row] of entries)if(row.expires<=now)entries.delete(id);
}
export function storeClipboardSnapshot(value:NativeClipboardSnapshot){
 prune();
 if(!Number.isSafeInteger(value.changeCount)||value.changeCount<0||
   !Number.isSafeInteger(value.totalBytes)||value.totalBytes<0||value.totalBytes>CLIPBOARD_SNAPSHOT_MAX_BYTES||
   !Array.isArray(value.items)||value.items.length>64||!Array.isArray(value.types)||
   typeof value.text!=="string"||Buffer.byteLength(value.text)>CLIPBOARD_SNAPSHOT_MAX_BYTES)
   throw Error("DESKTOP_CLIPBOARD_SNAPSHOT_INVALID");
 let total=0,fields=0;
 for(const row of value.items){
   if(!Array.isArray(row)||!row.length)throw Error("DESKTOP_CLIPBOARD_SNAPSHOT_INVALID");
   const seen=new Set<string>();
   for(const f of row){
     if(++fields>256||typeof f.type!=="string"||!f.type||Buffer.byteLength(f.type)>512||seen.has(f.type)||
       typeof f.data!=="string"||f.data.length>Math.ceil(CLIPBOARD_SNAPSHOT_MAX_BYTES/3)*4||
       !Number.isSafeInteger(f.bytes)||f.bytes<0)throw Error("DESKTOP_CLIPBOARD_SNAPSHOT_INVALID");
     seen.add(f.type);const decoded=Buffer.from(f.data,"base64");
     if(decoded.length!==f.bytes||decoded.toString("base64")!==f.data)throw Error("DESKTOP_CLIPBOARD_SNAPSHOT_INVALID");
     total+=f.bytes;if(total>CLIPBOARD_SNAPSHOT_MAX_BYTES)throw Error("DESKTOP_CLIPBOARD_SNAPSHOT_LIMIT");
   }
 }
 if(total!==value.totalBytes)throw Error("DESKTOP_CLIPBOARD_SNAPSHOT_INVALID");
 // Do not retain text a second time. The flavors contain the original data.
 const detached=structuredClone({...value,text:""});
 while(entries.size>=4)entries.delete(entries.keys().next().value!);
 const token="clip_"+randomUUID();
 entries.set(token,{owner:executionOwnerKey(),expires:Date.now()+CLIPBOARD_SNAPSHOT_TTL_MS,value:detached});
 return token;
}
export function consumeClipboardSnapshot(token:string){
 prune();
 const row=entries.get(token);
 if(!row||row.owner!==executionOwnerKey())throw Object.assign(Error("DESKTOP_CLIPBOARD_REFERENCE_INVALID"),{code:"DESKTOP_CLIPBOARD_REFERENCE_INVALID"});
 entries.delete(token);
 return row.value;
}
