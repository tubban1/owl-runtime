import assert from "node:assert/strict";
import { RuntimeSessionManager } from "../src/runtime/runtimeSessionManager.js";

let now = Date.parse("2026-10-07T15:00:00.000Z");
const manager = new RuntimeSessionManager({
  now: () => now,
  transientIdleTtlMs: 1_000,
  disconnectedRetentionMs: 2_000,
  maxKnownSessions: 8,
});

manager.beginCall("transient-a", {
  kind: "transient",
  ownerSource: "transport-session",
});
manager.endCall("transient-a");

manager.beginCall("durable-a", {
  kind: "durable",
  ownerSource: "workstream",
});
manager.endCall("durable-a");

let summary = manager.summary();
assert.equal(summary.activeSessions, 2);
assert.equal(summary.transientSessions, 1);
assert.equal(summary.durableSessions, 1);

now += 1_100;
summary = manager.summary();
assert.equal(summary.activeSessions, 1);
assert.equal(summary.disconnectedSessions, 1);
assert.equal(manager.status("transient-a")?.disconnectedAt != null, true);
assert.equal(manager.status("durable-a")?.disconnectedAt, undefined);

now += 2_100;
summary = manager.summary();
assert.equal(summary.knownSessions, 1);
assert.equal(manager.status("transient-a"), null);
assert.equal(manager.status("durable-a")?.kind, "durable");

for (let i = 0; i < 12; i += 1) {
  manager.beginCall("transient-" + i, {
    kind: "transient",
    ownerSource: "mcp-transport",
  });
  manager.endCall("transient-" + i);
  now += 10;
}
summary = manager.summary();
assert.ok(summary.knownSessions <= 8);
assert.equal(summary.durableSessions, 1);

// Regression: with all retained sessions pinned by active calls, the
// incoming transient session must not be evicted before beginCall updates it.
// Previously register() called prune() while the new entry still had 0 active
// calls, removing that entry and triggering "Cannot set properties of
// undefined (setting lastActivityAt)" on the very next line of beginCall.
const busy = new RuntimeSessionManager({
  now: () => now,
  maxKnownSessions: 8,
});
for (let i = 0; i < 8; i += 1) {
  busy.beginCall(`durable-active-${i}`, { kind: "durable" });
}
const additional = busy.beginCall("new-transient-over-capacity", {
  kind: "transient",
  ownerSource: "mcp-transport",
});
assert.equal(additional.activeCalls, 1);
assert.equal(busy.status("new-transient-over-capacity")?.activeCalls, 1);
busy.endCall("new-transient-over-capacity");
for (let i = 0; i < 8; i += 1) busy.endCall(`durable-active-${i}`);
assert.ok(busy.summary().knownSessions <= 8);

// Regression: durable Cloud owners are not immortal. Repeated stateless
// owners must not grow the diagnostic session ledger beyond its hard cap.
const capped = new RuntimeSessionManager({now:()=>now,maxKnownSessions:8});
for (let i=0;i<549;i++){
  capped.beginCall(`remote-cloud-owner-${i}`,{kind:"durable",ownerSource:"cloud"});
  capped.endCall(`remote-cloud-owner-${i}`);
  now+=1;
}
assert.equal(capped.summary().knownSessions,8);
assert.equal(capped.status("remote-cloud-owner-548")?.kind,"durable");
assert.equal(capped.status("remote-cloud-owner-0"),null);
// Keep an actively executing call even if every other slot is occupied.
const capActive = new RuntimeSessionManager({now:()=>now,maxKnownSessions:8});
for(let i=0;i<8;i++)capActive.beginCall(`live-${i}`,{kind:"durable"});
const ninth=capActive.beginCall("live-8",{kind:"durable"});
assert.equal(ninth.activeCalls,1);
assert.equal(capActive.summary().activeCalls,9);
for(let i=0;i<9;i++)capActive.endCall(`live-${i}`);
assert.equal(capActive.summary().knownSessions,8);

console.log(
  JSON.stringify(
    {
      runtimeSessionLifecycle: "PASS",
      summary,
    },
    null,
    2,
  ),
);
