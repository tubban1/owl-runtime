import assert from "node:assert/strict";
import {getPrimitiveCatalog,resolvePrimitive,routePrimitive} from "../src/primitives/primitiveRuntime.js";
import {desktopOperationContracts,projectDesktopOperations} from "../src/providers/desktopOperationCapabilities.js";
import {issueNativeWindowReferences,validateNativeWindowReference} from "../src/providers/nativeWindowReferences.js";
import {withExecutionContext} from "../src/runtime/executionContext.js";
import {getActionContract} from "../src/runtime/actionContracts.js";
import {createObservation} from "../src/observation/observationAbi.js";
import {defaultVerificationForAction} from "../src/observation/actionObservation.js";
const catalog=getPrimitiveCatalog();
for(const c of desktopOperationContracts){
 assert(catalog.some(p=>p.id===c.primitive&&p.ops.includes(c.op)),c.primitive+"."+c.op);
 assert(routePrimitive(c.primitive,c.op).routedAction);
}
const fixture={pid:123,window_id:"42",process_start:"123456",bounds:{x:-200,y:10,width:500,height:400}};
const ctx=(sessionId:string)=>({sessionId,requestId:"fixture",origin:"mcp" as const});
const target=await withExecutionContext(ctx("a"),async()=>issueNativeWindowReferences({windows:[{target:fixture}]}).windows[0].target);
await withExecutionContext(ctx("a"),async()=>{
 validateNativeWindowReference(target);
 assert.throws(()=>validateNativeWindowReference({...target,pid:456}),/DESKTOP_WINDOW_REFERENCE_INVALID/);
 const base={target,coordinate_space:"desktop",point:{x:-100,y:40}};
 for(const [op,args] of [["move",base],["scroll",{...base,delta_x:2,delta_y:-4,unit:"line"}],["hold",{...base,hold_ms:30}],["drag",{target,coordinate_space:"desktop",path:[{x:-100,y:40},{x:-80,y:60}]}]] as const){
  const resolved=resolvePrimitive("pointer.gesture",op,args);
  assert.equal(resolved.routedAction,"desktop.pointer_gesture");
 }
 assert.throws(()=>resolvePrimitive("pointer.gesture","hold",{...base,hold_ms:1001}));
 assert.throws(()=>resolvePrimitive("pointer.gesture","drag",{target,coordinate_space:"desktop",path:[{x:1,y:2}]}));
 assert.throws(()=>resolvePrimitive("pointer.click","coordinate",{x:-1,y:0}));
 assert.throws(()=>resolvePrimitive("pointer.click","coordinate",{x:10,y:20,button:"right"}));
 resolvePrimitive("pointer.click","coordinate",{x:-100,y:40,target,coordinate_space:"desktop",button:"right",click_count:2});
 const now=Date.now;
 try{Date.now=()=>now()+61000;assert.throws(()=>validateNativeWindowReference(target),/DESKTOP_WINDOW_REFERENCE_INVALID/);}finally{Date.now=now;}
});
await withExecutionContext(ctx("b"),async()=>assert.throws(()=>validateNativeWindowReference(target),/DESKTOP_WINDOW_REFERENCE_INVALID/));
const contract=getActionContract("desktop.pointer_gesture");
assert.equal(contract.idempotent,false);assert.equal(contract.retryPolicy,"manual");assert.equal(contract.requiresVerification,true);
for(const k of ["desktop.focus","desktop.input"])assert(contract.resources.some(r=>r.key===k&&r.mode==="exclusive"));
assert.equal(defaultVerificationForAction("desktop.pointer_gesture",{}, {}, createObservation({channel:"ui",provider:"desktop",state:"unknown",data:{},evidence:[{kind:"system"}]}))?.status,"uncertain");
const mac=(protocol:number,screen=true)=>projectDesktopOperations({id:"desktop",label:"Desktop",available:true,enabled:true,capabilities:[],details:{platform:"darwin",helperInstalled:true,helper:{ok:true,nativeDesktopProtocol:protocol,accessibilityTrusted:true,screenCaptureAllowed:screen}}});
const win=(read:boolean,input:boolean,foreground:boolean)=>projectDesktopOperations({id:"desktop",label:"Desktop",available:true,enabled:read,capabilities:[],details:{platform:"win32",componentVerified:true,helperInstalled:true,nativeDesktopProtocol:2,configuredRead:read,configuredSemanticInput:input,configuredForegroundInput:foreground}});
const get=(rows:ReturnType<typeof mac>,p:string,o:string)=>rows.find(c=>c.primitive===p&&c.op===o)!;
assert.equal(get(mac(1),"pointer.gesture","scroll").readiness,"native-helper-version-mismatch");
assert.equal(get(mac(2,false),"pointer.gesture","scroll").readiness,"permission-denied");
assert.equal(get(mac(2),"pointer.gesture","scroll").readiness,"conditional");
assert.equal(get(win(true,true,false),"pointer.gesture","scroll").readiness,"permission-denied");
assert.equal(get(win(true,true,true),"pointer.gesture","scroll").readiness,"conditional");
assert.equal(get(win(true,false,false),"vision.capture","screen").readiness,"conditional");
assert.equal(get(win(true,true,true),"vision.ocr","window").readiness,"unsupported-platform");
console.log(JSON.stringify({ok:true,canonicalCatalog:catalog.filter(c=>c.canonical).length,desktopOperations:desktopOperationContracts.length,ownerScope:true,expiry:true,tamperRejection:true,manualRetry:true,exclusiveInput:true,platformProjection:true}));
