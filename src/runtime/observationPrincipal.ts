import {createHash} from "node:crypto";
import type {RuntimeAccessState} from "./runtimeAccessState.js";
/** A trusted device/account lease, not a caller-provided owner or tenant claim. */
export function observationPrincipal(state:RuntimeAccessState):string|undefined {
  const g=state.grant;
  if(state.state!=="READY"||!g?.principalId||!g.deviceId||!Number.isFinite(Date.parse(g.expiresAt))||Date.parse(g.expiresAt)<=Date.now())return;
  if(g.signatureVerified!==true)return;
  return createHash("sha256").update(JSON.stringify([g.deviceId,g.organizationId,g.principalId])).digest("hex");
}
