import {observationPrincipal} from "../runtime/observationPrincipal.js";
import type {RuntimeAccessState} from "../runtime/runtimeAccessState.js";
import {createPublicKey,verify} from "node:crypto";
import {z} from "zod";
import {taskObservationRoot} from "../tasks/taskStore.js";
import {processObservationRoot} from "../runtime/processStore.js";
import {leaseObservationRoot} from "../runtime/workspaceLeaseManager.js";
import {readObservationIndex} from "../runtime/observationIndex.js";

const owner=/^owl-(?:workstream:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|owner:[0-9a-f]{32})$/;
const scopeSchema=z.object({
  domain:z.literal("OWL_OBSERVATION_GRANT_V1"),
  observerOwnerId:z.string().regex(owner),
  targetOwnerIds:z.array(z.string().regex(owner)).min(1).max(256),
  issuedAt:z.string().datetime(),
  expiresAt:z.string().datetime(),
  referenceKey:z.string().regex(/^[0-9a-f]{64}$/),
  principalBinding:z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
const querySchema=z.object({
  kind:z.enum(["task","process","lease"]).optional(),
  status:z.enum(["pending","running","paused","waiting_approval","blocked","failed","completed","cancelled","terminating","exited","lost","recorded","unknown"]).optional(),
  observationRef:z.string().regex(/^observe:[0-9a-f]{64}$/).optional(),
  limit:z.number().int().min(1).max(100).optional(),
  cursor:z.string().max(512).optional(),
  updatedAfter:z.string().datetime().optional(),
  afterEvent:z.string().max(256).optional(),
  activeOnly:z.boolean().optional(),
}).strict();
const requestSchema=z.object({scope:scopeSchema,signature:z.string().max(128),validateOnly:z.boolean().optional(),query:querySchema.optional()}).strict();
function deny():never{throw Error("OBSERVATION_NOT_AUTHORIZED");}
export async function readAuthorizedRuntimeObservation(input:unknown,sessionId:string,access:RuntimeAccessState){
  const parsed=requestSchema.safeParse(input);
  if(!parsed.success)deny();
  const {scope,signature,query,validateOnly}=parsed.data;
  const principal=observationPrincipal(access);
  if(!principal||scope.principalBinding!==principal)deny();
  const now=Date.now(),issued=Date.parse(scope.issuedAt),expires=Date.parse(scope.expiresAt);
  if(scope.observerOwnerId!==sessionId||issued>now||expires<=now||expires-issued>24*60*60_000||
    new Set(scope.targetOwnerIds).size!==scope.targetOwnerIds.length)deny();
  // Pinned by Runtime startup configuration, never supplied by the caller.
  const keyB64=process.env.OWL_HUMAN_APPROVAL_PUBLIC_KEY_B64;
  if(!keyB64)deny();
  try{
    const key=createPublicKey({key:Buffer.from(keyB64,"base64"),format:"der",type:"spki"});
    if(key.asymmetricKeyType!=="ed25519"||!verify(null,Buffer.from(JSON.stringify(scope)),key,Buffer.from(signature,"base64")))deny();
  }catch{deny();}
  if(validateOnly)return {schemaVersion:1,authorized:true};
  const [task,processRoot,lease]=await Promise.all([taskObservationRoot(),processObservationRoot(),leaseObservationRoot()]);
  return readObservationIndex({task,process:processRoot,lease},sessionId,scope.targetOwnerIds,principal,Buffer.from(scope.referenceKey,"hex"),query);
}
