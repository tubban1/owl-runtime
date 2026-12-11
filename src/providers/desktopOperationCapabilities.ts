import type {ProviderStatus} from "./types.js";

type Platform="darwin"|"win32";
type Access="status"|"local-consent"|"observe"|"screen"|"semantic"|"foreground"|"clipboard"|"clipboard-input";
type Contract={primitive:string;op:string;parameters:Record<string,string>;platforms:Platform[];access:Access;limitations:string[];requiresNativeProtocol?:2};
const both:Platform[]=["darwin","win32"], mac:Platform[]=["darwin"];
const app={app_name:"optional exact application name; defaults to foreground app"};
const pathArg={path:"required authorized output path"};
const coordinate={x:"finite global desktop coordinate",y:"finite global desktop coordinate"};
const op=(primitive:string,operation:string,parameters:Record<string,string>,platforms:Platform[],access:Access,...limitations:string[]):Contract=>({primitive,op:operation,parameters,platforms,access,limitations});
export const desktopOperationContracts:readonly Contract[]=[
 op("admin.permission","status",{},both,"status","Status does not grant permission."),
 op("admin.permission","request",{},mac,"local-consent","Requires local user approval; Windows consent is managed by Desktop settings."),
 op("app.lifecycle","frontmost",{},both,"observe","Foreground application only; no stable window identity."),
 op("app.lifecycle","bounds",app,both,"observe","First/focused window only; no stable window identity."),
 {...op("app.lifecycle","windows",app,both,"observe","Native window reference binds execution owner, PID, process start, window ID and bounds; expires after 60 seconds or Runtime restart."),requiresNativeProtocol:2},
 op("app.lifecycle","launch",{app_name:"required string"},both,"foreground","May change user focus; Windows activates an existing window."),
 op("ui.query","tree",{...app,max_elements:"optional integer 1..1000; Windows caps at 300"},both,"observe","Bounded accessibility tree; Mac includes hierarchy, roles, state and actions; indices are not durable element handles."),
 op("ui.query","find",{...app,query:"required nonempty string",max_results:"optional integer 1..100",max_elements:"optional integer 1..1000"},both,"observe","Text matches may be ambiguous; re-observe before action."),
 op("vision.capture","screen",pathArg,both,"screen","Saved image; the Desktop MCP adapter projects native image content by default, or use args.return_image=false for path only.","Display selection and DPI mapping not guaranteed."),
 op("vision.capture","region",{...pathArg,...coordinate,width:"positive width",height:"positive height"},both,"screen","Screen region; mixed-DPI mapping not guaranteed."),
 op("vision.capture","window",{...pathArg,...app},mac,"screen","Background capture depends on OS and window visibility; inspect result."),
 op("vision.ocr","window",{...pathArg,...app,languages:"optional array, up to 8 language identifiers"},mac,"screen","Native Vision OCR; languages and accuracy depend on OS."),
 op("pointer.click","coordinate",{...coordinate,target:"optional fresh window reference; required for extended click",coordinate_space:"desktop; required with target",button:"left/right/middle",click_count:"1..3",modifiers:"optional modifiers"},both,"semantic","Legacy coordinates unbound; extended clicks require Helper protocol 2 and foreground consent on Windows."),
 ...["move","scroll","drag","hold"].map(operation=>({...op("pointer.gesture",operation,{target:"required fresh native window reference",coordinate_space:"desktop",point:"x/y for move, scroll and hold",path:"2..32 points for drag",delta_x:"scroll delta",delta_y:"scroll delta",unit:"line or pixel; Windows line only",button:"left/right/middle for drag or hold",hold_ms:"20..1000 for hold"},both,"foreground","Target and geometry revalidated; bounded hold pairs release on normal completion; crash outcome may be uncertain. Windows uses standard wheel units, not exact pixels."),requiresNativeProtocol:2 as const})),
 op("pointer.click","element",{...app,query:"required string",match_index:"optional integer 0..99"},both,"semantic","Mac AXPress (protocol 2, explicit app, unique exact match); Windows UIA Invoke/Toggle/Select (explicit app, unique exact match); background target requires foreground consent because UIA may activate it.","No durable element handle."),
 op("keyboard.type","text",{text:"required string",preserve_clipboard:"optional boolean (default true)"},both,"semantic","Mac protocol 2 targeted Unicode events (up to 2048 UTF-16 units) preserve clipboard; explicit false permits paste. Windows ValuePattern replaces value or needs foreground consent.","Not a guarantee of insertion or business success."),
 op("keyboard.press","key",{key:"required string",modifiers:"optional array of command/option/control/shift"},both,"foreground","Platform key maps are limited."),
 op("clipboard","read",{},both,"clipboard","Text only; Mac requires protocol 2."),
 op("clipboard","info",{},both,"clipboard","Metadata only; Mac requires protocol 2."),
 op("clipboard","write",{text:"required string",expected_change_count:"optional Mac-only expected clipboard generation"},both,"clipboard-input","Replaces clipboard contents. Windows rejects generation comparison."),
 {...op("clipboard","snapshot",{},mac,"clipboard","4 MiB bounded owner-scoped in-memory snapshot; not durable."),requiresNativeProtocol:2},
 {...op("clipboard","restore",{token:"required single-use owner-scoped snapshot token",expected_change_count:"required current clipboard generation"},mac,"clipboard-input","Checks generation immediately before restore; no atomic OS CAS. Snapshot expires."),requiresNativeProtocol:2},
 op("clipboard","wait_change",{previous_change_count:"required nonnegative integer",timeout_ms:"optional 100..30000",poll_ms:"optional 20..1000"},mac,"clipboard","Returns text, not a general binary transfer."),
 {...op("clipboard","copy_selection",{timeout_ms:"optional 100..30000",restore:"optional boolean; default true"},mac,"foreground","Preserve mode reads AX selected text without clipboard writes; explicit false permits clipboard mutation with unverified source attribution."),requiresNativeProtocol:2},
];
export type DesktopOperationStatus=ReturnType<typeof projectDesktopOperations>[number];
export function desktopContractsFor(primitive:string){
 return desktopOperationContracts.filter(c=>c.primitive===primitive).map(({primitive:_,...rest})=>rest);
}

// Separate static ABI support from live evidence. Never infer authorization
// from catalog presence, helper installation, or a broad capability label.
export function projectDesktopOperations(status:ProviderStatus){
 const d=status.details??{},platform=String(d.platform??"");
 const win=platform==="win32";
 const helper=d.helper&&typeof d.helper==="object"?d.helper as Record<string,unknown>:null;
 const nativeReady=win?d.componentVerified===true&&d.helperInstalled===true:
   d.helperInstalled===true&&helper?.ok===true;
 const configuredRead=win?d.configuredRead===true:status.enabled;
 const configuredSemantic=win?d.configuredSemanticInput===true:configuredRead;
 const configuredForeground=win?d.configuredForegroundInput===true:configuredRead;
 return desktopOperationContracts.map(c=>{
   const platformSupported=c.platforms.includes(platform as Platform);
   let authorization:"granted"|"denied"|"unknown"|"local-consent-required"|"not-required"="unknown";
   if(c.access==="status")authorization="not-required";
   else if(c.access==="local-consent")authorization="local-consent-required";
   else if(!configuredRead)authorization="denied";
   else if(win){
     authorization=(c.access==="foreground"?configuredForeground:
       ["semantic","clipboard","clipboard-input"].includes(c.access)?configuredSemantic:true)?"granted":"denied";
   }else if(c.access==="screen"){
     authorization=helper?.screenCaptureAllowed===true?"granted":helper?.screenCaptureAllowed===false?"denied":"unknown";
   }else if(c.access==="clipboard"||c.access==="clipboard-input")authorization="granted";
   else authorization=helper?.accessibilityTrusted===true?"granted":helper?.accessibilityTrusted===false?"denied":"unknown";
   if(!win&&c.requiresNativeProtocol===2&&(c.primitive==="pointer.gesture"||c.primitive==="app.lifecycle")){
     if(helper?.screenCaptureAllowed===false)authorization="denied";
     else if(helper?.screenCaptureAllowed!==true&&authorization==="granted")authorization="unknown";
   }
   const nativeProtocol=win?d.nativeDesktopProtocol:helper?.nativeDesktopProtocol;
   const requiresMac2=platform==="darwin"&&(c.primitive==="clipboard"||c.primitive==="keyboard.type"||(c.primitive==="pointer.click"&&c.op==="element"));
   const helperCompatible=(!c.requiresNativeProtocol&&!requiresMac2)||nativeProtocol===2;
   const readiness=c.access==="status"?"diagnostic-only":!platformSupported?"unsupported-platform":
     authorization==="denied"?"permission-denied":!nativeReady?"native-helper-unavailable":!helperCompatible?"native-helper-version-mismatch":
     authorization==="local-consent-required"?"local-consent-required":authorization!=="granted"?"authorization-unknown":"conditional";
   return {...c,defined:true,implemented:platformSupported,platformSupported,
     providerAvailable:status.available,nativeHelperAvailable:nativeReady,nativeHelperProtocol:nativeProtocol??null,helperCompatible,authorization,readiness,
     verifiedBy:"provider-status",targetVerificationRequired:c.access!=="status",
     recovery:readiness==="unsupported-platform"?"Select a supported observation or explicitly report the limit.":
       readiness==="permission-denied"||readiness==="local-consent-required"?"Local user authorization is required; do not bypass with shell or another MCP.":
       ["native-helper-unavailable","native-helper-version-mismatch"].includes(readiness)?"Install and verify the matching native helper through OWL release management.":
       "Observe the target and verify results; conditional readiness is not proof of successful execution."};
 });
}
