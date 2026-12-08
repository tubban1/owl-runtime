import {createHash} from "node:crypto";
import type {RuntimeAccessState} from "./runtimeAccessState.js";
import {runtimeMode} from "./runtimePaths.js";
/** A trusted device/account lease, not a caller-provided owner or tenant claim. */
export function observationPrincipal(state:RuntimeAccessState):string|undefined {
  const g=state.grant;
  if(state.state!=="READY"||!g?.principalId||!g.deviceId||Date.parse(g.expiresAt)<=Date.now())return;
  if(!g.signatureVerified && runtimeMode()!=="test")return;
  return createHash("sha256").update(JSON.stringify([g.deviceId,g.organizationId,g.principalId])).digest("hex");
}
