import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

process.env.OWL_RUNTIME_MODE = "test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratch = path.join(root, ".tmp-verify-request-replay");
await fs.rm(scratch, { recursive: true, force: true });
await fs.mkdir(scratch, { recursive: true });

process.env.RUNTIME_REQUEST_REPLAY_DIR = path.join(scratch, "direct", "replay");
process.env.RUNTIME_REQUEST_REPLAY_KEY_PATH = path.join(
  scratch,
  "direct",
  "replay.key",
);
process.env.RUNTIME_REQUEST_REPLAY_MAX_RECORDS = "1000";

const {
  RuntimeStoredReplayError,
  maintainRuntimeRequestReplayStore,
  withRuntimeRequestReplay,
} = await import("../src/runtime/requestReplayStore.js");

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWorker(
  workerScratch: string,
  phase: string,
  key: string,
): Promise<string> {
  const tsx = path.join(root, "node_modules", ".bin", "tsx");
  const worker = path.join(root, "scripts", "verify-request-replay-worker.ts");
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(tsx, [worker, phase, key], {
      cwd: root,
      env: {
        ...process.env,
        REQUEST_REPLAY_TEST_ROOT: workerScratch,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(stdout + stderr));
        return;
      }
      resolve(stdout);
    });
  });
}

try {
  let executions = 0;
  const shared = {
    sessionId: "replay:session:A",
    idempotencyKey: "concurrent-task-create",
    method: "tasks.create",
    params: {
      label: "same request",
      steps: [{ id: "one", primitive: "git.query", op: "status" }],
    },
  };

  const [first, second] = await Promise.all([
    withRuntimeRequestReplay(
      { ...shared, requestId: "attempt:first" },
      async () => {
        executions += 1;
        await sleep(80);
        return { taskId: "task_once" };
      },
    ),
    withRuntimeRequestReplay(
      { ...shared, requestId: "attempt:second" },
      async () => {
        executions += 1;
        return { taskId: "task_duplicate" };
      },
    ),
  ]);
  assert.equal(executions, 1);
  assert.deepEqual(first.result, { taskId: "task_once" });
  assert.deepEqual(second.result, { taskId: "task_once" });
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);

  await assert.rejects(
    () =>
      withRuntimeRequestReplay(
        {
          ...shared,
          requestId: "attempt:conflict",
          params: { label: "different request", steps: [] },
        },
        async () => ({ taskId: "must_not_execute" }),
      ),
    /IDEMPOTENCY_KEY_CONFLICT/,
  );
  assert.equal(executions, 1);

  let otherSessionExecutions = 0;
  const otherSession = await withRuntimeRequestReplay(
    {
      ...shared,
      sessionId: "replay:session:B",
      requestId: "attempt:other-session",
    },
    async () => {
      otherSessionExecutions += 1;
      return { taskId: "task_other_session" };
    },
  );
  assert.equal(otherSessionExecutions, 1);
  assert.equal(otherSession.replayed, false);
  assert.equal(otherSession.result.taskId, "task_other_session");

  let failedExecutions = 0;
  const failureInput = {
    sessionId: "replay:failure",
    idempotencyKey: "stable-failure",
    method: "schedules.create",
    params: { label: "bad schedule" },
  };
  await assert.rejects(
    () =>
      withRuntimeRequestReplay(
        { ...failureInput, requestId: "failure:first" },
        async () => {
          failedExecutions += 1;
          throw new Error("TEST_FAILURE: deterministic rejection");
        },
      ),
    /TEST_FAILURE/,
  );
  await assert.rejects(
    () =>
      withRuntimeRequestReplay(
        { ...failureInput, requestId: "failure:retry" },
        async () => {
          failedExecutions += 1;
          return { unsafe: true };
        },
      ),
    (error: any) =>
      error instanceof RuntimeStoredReplayError &&
      error.code === "TEST_FAILURE",
  );
  assert.equal(failedExecutions, 1);

  const secretValue = "secret-user-payload-must-not-appear-in-ledger";
  await withRuntimeRequestReplay(
    {
      sessionId: "replay:encrypted",
      idempotencyKey: "encrypted-record",
      method: "primitive.call",
      params: {
        primitive: "fs.write",
        args: { content: secretValue },
      },
      requestId: "encrypted:first",
    },
    async () => ({ privateResult: secretValue }),
  );
  const ledgerFiles = await fs.readdir(
    process.env.RUNTIME_REQUEST_REPLAY_DIR!,
  );
  const stateFile = ledgerFiles.find((name) => name.endsWith(".state"));
  assert.ok(stateFile);
  const rawLedger = await fs.readFile(
    path.join(process.env.RUNTIME_REQUEST_REPLAY_DIR!, stateFile!),
    "utf8",
  );
  assert.equal(rawLedger.includes(secretValue), false);

  const retentionRoot = path.join(scratch, "retention");
  const retentionDir = path.join(retentionRoot, "replay");
  process.env.RUNTIME_REQUEST_REPLAY_DIR = retentionDir;
  process.env.RUNTIME_REQUEST_REPLAY_KEY_PATH = path.join(
    retentionRoot,
    "replay.key",
  );
  process.env.RUNTIME_REQUEST_REPLAY_TTL_MS = "60000";
  process.env.RUNTIME_REQUEST_REPLAY_MAX_RECORDS = "2";
  process.env.RUNTIME_REQUEST_REPLAY_MAX_TOMBSTONES = "1000";

  let retentionExecutions = 0;
  const retentionInput = {
    sessionId: "replay:retention",
    idempotencyKey: "large-result",
    method: "tasks.create",
    params: { label: "large retention payload", steps: [] },
  };
  const largePayload = "x".repeat(128 * 1024);
  await withRuntimeRequestReplay(
    { ...retentionInput, requestId: "retention:first" },
    async () => {
      retentionExecutions += 1;
      return { taskId: "task_retention", largePayload };
    },
  );

  const liveFile = (await fs.readdir(retentionDir)).find((name) =>
    name.endsWith(".state"),
  );
  assert.ok(liveFile);
  const liveSize = (
    await fs.stat(path.join(retentionDir, liveFile!))
  ).size;

  const maintained = await maintainRuntimeRequestReplayStore({
    nowMs: Date.now() + 61_000,
    limit: 100,
  });
  assert.equal(maintained.compacted, 1);
  assert.equal(maintained.liveRecords, 0);
  assert.equal(maintained.tombstones, 1);
  assert.ok(maintained.bytesReclaimed > 100_000);

  const retentionFiles = await fs.readdir(retentionDir);
  assert.equal(
    retentionFiles.some((name) => name.endsWith(".state")),
    false,
  );
  const tombstoneFile = retentionFiles.find((name) =>
    name.endsWith(".tombstone"),
  );
  assert.ok(tombstoneFile);
  const tombstoneSize = (
    await fs.stat(path.join(retentionDir, tombstoneFile!))
  ).size;
  assert.ok(tombstoneSize < liveSize / 10);

  await assert.rejects(
    () =>
      withRuntimeRequestReplay(
        { ...retentionInput, requestId: "retention:retry" },
        async () => {
          retentionExecutions += 1;
          return { taskId: "unsafe-reexecute" };
        },
      ),
    /IDEMPOTENCY_REPLAY_EXPIRED/,
  );
  assert.equal(retentionExecutions, 1);

  await assert.rejects(
    () =>
      withRuntimeRequestReplay(
        {
          ...retentionInput,
          requestId: "retention:conflict",
          params: { label: "changed params", steps: [] },
        },
        async () => ({ taskId: "unsafe-conflict" }),
      ),
    /IDEMPOTENCY_KEY_CONFLICT/,
  );

  for (const suffix of ["one", "two"]) {
    await withRuntimeRequestReplay(
      {
        sessionId: "replay:capacity",
        idempotencyKey: suffix,
        method: "tasks.create",
        params: { label: suffix, steps: [] },
        requestId: "capacity:" + suffix,
      },
      async () => ({ taskId: "task_" + suffix }),
    );
  }
  await assert.rejects(
    () =>
      withRuntimeRequestReplay(
        {
          sessionId: "replay:capacity",
          idempotencyKey: "three",
          method: "tasks.create",
          params: { label: "three", steps: [] },
          requestId: "capacity:three",
        },
        async () => ({ taskId: "task_three" }),
      ),
    /IDEMPOTENCY_STORE_CAPACITY_EXCEEDED/,
  );

  const responseLossScratch = path.join(scratch, "response-loss");
  const complete = await runWorker(
    responseLossScratch,
    "complete",
    "response-loss-key",
  );
  assert.match(complete, /COMPLETE_WRITTEN/);
  const replay = await runWorker(
    responseLossScratch,
    "replay",
    "response-loss-key",
  );
  assert.match(replay, /REPLAY_PASS/);

  const crashScratch = path.join(scratch, "crash-owner");
  const reserved = await runWorker(
    crashScratch,
    "reserve-and-exit",
    "crash-key",
  );
  assert.match(reserved, /RESERVED_WITHOUT_TERMINAL_RECEIPT/);
  const uncertain = await runWorker(
    crashScratch,
    "retry-after-owner-exit",
    "crash-key",
  );
  assert.match(uncertain, /UNCERTAIN_PASS/);

  const corruptionDir = path.join(scratch, "corruption", "replay");
  process.env.RUNTIME_REQUEST_REPLAY_DIR = corruptionDir;
  process.env.RUNTIME_REQUEST_REPLAY_KEY_PATH = path.join(
    scratch,
    "corruption",
    "replay.key",
  );
  await withRuntimeRequestReplay(
    {
      sessionId: "replay:corrupt",
      idempotencyKey: "corrupt-key",
      method: "tasks.create",
      params: { label: "corrupt", steps: [] },
      requestId: "corrupt:first",
    },
    async () => ({ taskId: "task_corrupt" }),
  );
  const corruptFile = (await fs.readdir(corruptionDir)).find((name) =>
    name.endsWith(".state"),
  );
  assert.ok(corruptFile);
  await fs.writeFile(
    path.join(corruptionDir, corruptFile!),
    "{broken\n",
    "utf8",
  );
  await assert.rejects(
    () =>
      withRuntimeRequestReplay(
        {
          sessionId: "replay:corrupt",
          idempotencyKey: "corrupt-key",
          method: "tasks.create",
          params: { label: "corrupt", steps: [] },
          requestId: "corrupt:retry",
        },
        async () => ({ taskId: "must_not_reexecute" }),
      ),
    /IDEMPOTENCY_STORE_CORRUPT/,
  );

  // Concurrent distinct-key reservations should share one census of the
  // protected replay directory, not repeat the (potentially 60k-file) scan.
  const censusDir = path.join(scratch, "parallel-census", "replay");
  process.env.RUNTIME_REQUEST_REPLAY_DIR = censusDir;
  process.env.RUNTIME_REQUEST_REPLAY_KEY_PATH = path.join(
    scratch,
    "parallel-census",
    "replay.key",
  );
  process.env.RUNTIME_REQUEST_REPLAY_MAX_RECORDS = "1000";
  process.env.RUNTIME_REQUEST_REPLAY_MAX_TOMBSTONES = "100000";
  await fs.mkdir(censusDir, { recursive: true });
  const originalReaddir = fs.readdir;
  let censusScans = 0;
  fs.readdir = (async (...args: Parameters<typeof fs.readdir>) => {
    if (String(args[0]) === censusDir) censusScans += 1;
    return originalReaddir(...args);
  }) as typeof fs.readdir;
  try {
    const reservations = await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        withRuntimeRequestReplay(
          {
            sessionId: "replay:concurrent-census",
            idempotencyKey: `key-${index}`,
            method: "tasks.create",
            params: { index },
            requestId: `concurrent-census:${index}`,
          },
          async () => ({ index }),
        ),
      ),
    );
    assert.equal(reservations.length, 24);
    assert.equal(new Set(reservations.map((item) => item.result.index)).size, 24);
    assert.ok(censusScans <= 4, `Concurrent census repeated ${censusScans} times.`);
  } finally {
    fs.readdir = originalReaddir;
  }

  // The census cache must never bypass a deliberately tiny capacity limit.
  const capacityDir = path.join(scratch, "capacity-cached", "replay");
  process.env.RUNTIME_REQUEST_REPLAY_DIR = capacityDir;
  process.env.RUNTIME_REQUEST_REPLAY_KEY_PATH = path.join(scratch, "capacity-cached", "replay.key");
  process.env.RUNTIME_REQUEST_REPLAY_MAX_RECORDS = "3";
  for (let index = 0; index < 3; index++) {
    const created = await withRuntimeRequestReplay(
      {sessionId:"replay:capacity-cached", idempotencyKey:`key-${index}`,
       method:"tasks.create", params:{index}, requestId:`capacity:${index}`},
      async()=>({index}),
    );
    assert.equal(created.result.index,index);
  }
  await assert.rejects(
    ()=>withRuntimeRequestReplay(
      {sessionId:"replay:capacity-cached",idempotencyKey:"key-3",
       method:"tasks.create",params:{index:3},requestId:"capacity:3"},
      async()=>({index:3}),
    ),
    /IDEMPOTENCY_STORE_CAPACITY_EXCEEDED/,
  );
  const capacityFiles = await fs.readdir(capacityDir);
  assert.equal(capacityFiles.filter(name=>name.endsWith(".state")).length,3);
  // A new state root cannot inherit the previous root's cached count.
  process.env.RUNTIME_REQUEST_REPLAY_DIR = path.join(scratch,"new-root","replay");
  process.env.RUNTIME_REQUEST_REPLAY_KEY_PATH = path.join(scratch,"new-root","replay.key");
  const independent=await withRuntimeRequestReplay(
    {sessionId:"replay:new-root",idempotencyKey:"new-key",
     method:"tasks.create",params:{},requestId:"new-root:0"},
    async()=>({independent:true}),
  );
  assert.equal(independent.result.independent,true);

  console.log(
    JSON.stringify(
      {
        ok: true,
        sameProcessConcurrentJoin: true,
        requestDigestConflictFailClosed: true,
        logicalSessionScopedKeys: true,
        terminalFailureReplay: true,
        encryptedLedgerNoPlaintextPayload: true,
        expiredPayloadCompactsToEncryptedTombstone: true,
        expiredTombstoneNeverReexecutes: true,
        tombstonesDoNotConsumeLiveRecordCapacity: true,
        responseLossCrossProcessReplay: true,
        deadOwnerBecomesUncertain: true,
        corruptLedgerFailClosed: true,
        concurrentReplayCensusCoalesced: true,
      },
      null,
      2,
    ),
  );
} finally {
  await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
}
