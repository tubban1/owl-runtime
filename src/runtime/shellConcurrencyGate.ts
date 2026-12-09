import fs from "node:fs/promises";
import { runtimeStatePath } from "./runtimePaths.js";
import {
  listManagedProcesses,
  type ManagedProcessRecord,
} from "./processStore.js";
import {
  OperationCancelledError,
  currentCancellationSignal,
  throwIfCancelled,
} from "./cancellation.js";
import {
  classifyShellResourceDemand,
  deriveShellAdmissionBudget,
  detectHostResourceInventory,
  type ResourceDemand,
  isLoopbackStaticService,
} from "./resourceAdmission.js";

type PermitKind = "exec" | "managed";

type ActivePermit = {
  id: string;
  workspace: string;
  kind: PermitKind;
  acquiredAt: number;
  demand: ResourceDemand;
  lane: "work" | "service";
};

type PendingPermit = {
  id: string;
  workspace: string;
  kind: PermitKind;
  enqueuedAt: number;
  demand: ResourceDemand;
  lane: "work" | "service";
};

export type ShellConcurrencyPermit = {
  id: string;
  workspace: string;
  kind: PermitKind;
  waitMs: number;
  resourceClass: ResourceDemand["class"];
  computeCredits: number;
  lane: "work" | "service";
  release: () => void;
};

function boundedInteger(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, minimum), maximum);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const hardGlobalSlots = boundedInteger(
  process.env.OWL_SHELL_MAX_CONCURRENCY,
  32,
  1,
  64,
);
const hardPerWorkspaceSlots = boundedInteger(
  process.env.OWL_SHELL_MAX_CONCURRENCY_PER_WORKSPACE,
  16,
  1,
  32,
);
const defaultWaitMs = boundedInteger(
  process.env.OWL_SHELL_CONCURRENCY_WAIT_MS,
  10_000,
  0,
  120_000,
);
const pollMs = boundedInteger(
  process.env.OWL_SHELL_CONCURRENCY_POLL_MS,
  100,
  25,
  1_000,
);

export function managedProcessAdmissionWaitMs(): number {
  return boundedInteger(
    process.env.OWL_SHELL_MANAGED_START_WAIT_MS,
    2_000,
    0,
    5_000,
  );
}

const active = new Map<string, ActivePermit>();
const pending = new Map<string, PendingPermit>();
// A release wakes local queued operations immediately. The bounded timer is
// retained to observe external recovered process exits and host pressure.
let releaseGeneration = 0;
const releaseWaiters = new Set<() => void>();
async function waitForCapacityChange(generation: number, ms: number, signal?: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  if (generation !== releaseGeneration) return;
  await new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout;
    const cleanup = () => {
      clearTimeout(timer);
      releaseWaiters.delete(wake);
      signal?.removeEventListener("abort", abort);
    };
    const wake = () => { cleanup(); resolve(); };
    const abort = () => { cleanup(); reject(new OperationCancelledError(signal?.reason)); };
    releaseWaiters.add(wake);
    timer = setTimeout(wake, Math.max(0, ms));
    signal?.addEventListener("abort", abort, {once:true});
    if(signal?.aborted) abort();
    else if(generation !== releaseGeneration) wake();
  });
}

// Historical encrypted process receipts can exceed 4,000 records. A full
// directory/decrypt scan at every five-second TTL creates latency even when
// no managed process is alive. Empty snapshots are safe to retain longer only
// while the directory identity/change stamp is unchanged; creation of a new
// process record invalidates the snapshot immediately. With live recovered
// records, keep the original five-second refresh to observe terminal writes
// to existing files (directory mtime does not change on file overwrite).
const recoveredActiveSnapshotTtlMs = 5_000;
const recoveredEmptySnapshotTtlMs = 60_000;
let recoveredSnapshot: ManagedProcessRecord[] | null = null;
let recoveredSnapshotAt = 0;
let recoveredSnapshotJournalStamp: string | null = null;
let recoveredSnapshotPromise: Promise<ManagedProcessRecord[]> | null = null;

async function processJournalStamp(): Promise<string | null> {
  const directory = process.env.PROCESS_STATE_DIR?.trim() ||
    runtimeStatePath("processes");
  try {
    const stat = await fs.stat(directory);
    // chmod by the encrypted store updates ctime without changing records.
    // Directory mtime still changes when records are created or removed.
    return `${stat.dev}:${stat.ino}:${stat.mtimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // A broken or inaccessible journal must not be mistaken for empty state.
    throw error;
  }
}

export function releaseShellConcurrencyPermit(id: string): void {
  if (!active.delete(id)) return;
  releaseGeneration++;
  for (const wake of [...releaseWaiters]) wake();
}

async function loadRecoveredSnapshot(): Promise<ManagedProcessRecord[]> {
  if (recoveredSnapshotPromise) return await recoveredSnapshotPromise;
  const stampBefore = await processJournalStamp();
  const ttl = recoveredSnapshot?.length
    ? recoveredActiveSnapshotTtlMs
    : recoveredEmptySnapshotTtlMs;
  if (recoveredSnapshot &&
      recoveredSnapshotJournalStamp === stampBefore &&
      Date.now() - recoveredSnapshotAt < ttl) {
    return recoveredSnapshot;
  }

  recoveredSnapshotPromise = listManagedProcesses()
    .then((records) =>
      records.filter(
        (record) =>
          record.status === "running" || record.status === "terminating",
      ),
    )
    .then((records) => {
      recoveredSnapshot = records;
      recoveredSnapshotAt = Date.now();
      recoveredSnapshotJournalStamp = stampBefore;
      return records;
    })
    .finally(() => {
      recoveredSnapshotPromise = null;
    });

  return await recoveredSnapshotPromise;
}

async function recoveredManagedProcesses() {
  const records = await loadRecoveredSnapshot();
  return records
    .filter(
      (record) =>
        processAlive(record.pid) &&
        !active.has(`managed:${record.processId}`),
    )
    .map((record) => ({
      record,
      ...admissionDemand(record.command, "managed"),
    }));
}

function admissionDemand(command: string, kind: PermitKind) {
  const lane = kind === "managed" && isLoopbackStaticService(command) ? "service" as const : "work" as const;
  const demand = classifyShellResourceDemand(command);
  // Static serving has a persistent slot and one compute credit. It never
  // escapes global pressure or process limits.
  return { lane, demand: lane === "service" ? {...demand,class:"light" as const,computeCredits:1} : demand };
}

function serviceSlotLimit(budget: {globalSlots:number;perWorkspaceSlots:number;mode:string}) {
  // Reserve a global slot for useful work; admit no new service in protective
  // or drain-only mode. A separate bounded workspace service lane prevents
  // idle services monopolizing the ordinary workspace work slots.
  return budget.mode === "normal" || budget.mode === "constrained"
    ? Math.min(budget.globalSlots-1,budget.perWorkspaceSlots,4) : 0;
}

function totalCredits(
  items: Array<{ demand: ResourceDemand }>,
): number {
  return items.reduce((total, item) => total + item.demand.computeCredits, 0);
}

function totalSlots(
  items: Array<{ demand: ResourceDemand }>,
): number {
  return items.reduce((total, item) => total + item.demand.processSlots, 0);
}

export async function acquireShellConcurrencyPermit(input: {
  id: string;
  workspace: string;
  kind: PermitKind;
  command: string;
  waitMs?: number;
}): Promise<ShellConcurrencyPermit> {
  const signal = currentCancellationSignal();
  throwIfCancelled(signal);

  const {demand,lane} = admissionDemand(input.command,input.kind);
  const waitLimitMs =
    input.waitMs === undefined
      ? defaultWaitMs
      : Math.min(Math.max(Math.trunc(input.waitMs), 0), 120_000);
  const enqueuedAt = Date.now();
  pending.set(input.id, {
    id: input.id,
    workspace: input.workspace,
    kind: input.kind,
    enqueuedAt,
    demand,
    lane,
  });

  try {
    while (true) {
      throwIfCancelled(signal);

      const generation = releaseGeneration;
      const inventory = detectHostResourceInventory();
      const budget = deriveShellAdmissionBudget(inventory, {
        globalSlots: hardGlobalSlots,
        perWorkspaceSlots: hardPerWorkspaceSlots,
      });
      const recovered = await recoveredManagedProcesses();
      throwIfCancelled(signal);
      const activePermits = [...active.values()];
      const activeItems = activePermits.map((permit) => ({
        workspace: permit.workspace,
        demand: permit.demand,
        lane: permit.lane,
      }));
      const recoveredItems = recovered.map(({ record, demand, lane }) => ({
        workspace: record.workspace,
        demand,
        lane,
      }));
      const allItems = [...activeItems, ...recoveredItems];
      const workspaceItems = allItems.filter(
        (item) => item.workspace === input.workspace,
      );

      const globalSlots = totalSlots(allItems);
      const workspaceWork = workspaceItems.filter(item=>item.lane==="work");
      const services = allItems.filter(item=>item.lane==="service");
      const workspaceServices = workspaceItems.filter(item=>item.lane==="service");
      const serviceLimit = serviceSlotLimit(budget);
      const workspaceSlots = totalSlots(workspaceWork);
      const globalCredits = totalCredits(allItems);
      const workspaceCredits = totalCredits(workspaceWork);

      const slotsFit =
        globalSlots + demand.processSlots <= budget.globalSlots &&
        (lane === "service"
          ? totalSlots(services)+demand.processSlots <= Math.min(budget.globalSlots-1,4) &&
            totalSlots(workspaceServices)+demand.processSlots <= serviceLimit
          : workspaceSlots + demand.processSlots <= budget.perWorkspaceSlots);
      const creditsFit =
        globalCredits + demand.computeCredits <=
          budget.globalComputeCredits &&
        (lane === "service" || workspaceCredits + demand.computeCredits <=
          budget.perWorkspaceComputeCredits);

      if (slotsFit && creditsFit) {
        const acquiredAt = Date.now();
        active.set(input.id, {
          id: input.id,
          workspace: input.workspace,
          kind: input.kind,
          acquiredAt,
          demand,
          lane,
        });
        pending.delete(input.id);

        let released = false;
        return {
          id: input.id,
          workspace: input.workspace,
          kind: input.kind,
          waitMs: acquiredAt - enqueuedAt,
          lane,
          resourceClass: demand.class,
          computeCredits: demand.computeCredits,
          release: () => {
            if (released) return;
            released = true;
            releaseShellConcurrencyPermit(input.id);
          },
        };
      }

      const elapsed = Date.now() - enqueuedAt;
      if (elapsed >= waitLimitMs) {
        const error = new Error(
          [
            "SHELL_CAPACITY_BUSY:",
            `mode=${budget.mode}`,
            `workspace slots ${workspaceSlots}/${budget.perWorkspaceSlots}`,
            `workspace credits ${workspaceCredits}/${budget.perWorkspaceComputeCredits}`,
            `runtime slots ${globalSlots}/${budget.globalSlots}`,
            `runtime credits ${globalCredits}/${budget.globalComputeCredits}`,
            `services ${totalSlots(services)}/${Math.max(0,Math.min(budget.globalSlots-1,4))}; workspace services ${totalSlots(workspaceServices)}/${serviceLimit}`,
            `requested=${lane}/${demand.class}:${demand.computeCredits} credits.`,
            "Retry after capacity recovers or use a separate worktree/target.",
          ].join(" "),
        );
        const typed = error as Error & {
          code?: string;
          retryAfterMs?: number;
          admissionMode?: string;
        };
        typed.code = "SHELL_CAPACITY_BUSY";
        typed.retryAfterMs = Math.min(5_000,Math.max(pollMs,
          Math.round(waitLimitMs/4)));
        Object.assign(typed, {
          stage: "admission",
          queueWaitMs: elapsed,
          timedOutWaitingForCapacity: true,
        });
        typed.admissionMode = budget.mode;
        Object.assign(typed,{
          capacitySnapshot:{
            waitMs:elapsed,
            mode:budget.mode,
            global:{slots:globalSlots,limit:budget.globalSlots,
              credits:globalCredits,creditLimit:budget.globalComputeCredits},
            workspace:{slots:workspaceSlots,limit:budget.perWorkspaceSlots,
              credits:workspaceCredits,creditLimit:budget.perWorkspaceComputeCredits},
            services:{slots:totalSlots(services),workspaceSlots:totalSlots(workspaceServices),workspaceLimit:serviceLimit},
            demand:{class:demand.class,credits:demand.computeCredits,lane}
          }
        });
        throw error;
      }

      await waitForCapacityChange(generation, Math.min(pollMs, waitLimitMs - elapsed), signal);
    }
  } finally {
    pending.delete(input.id);
  }
}

export async function shellConcurrencyStatus() {
  const inventory = detectHostResourceInventory();
  const budget = deriveShellAdmissionBudget(inventory, {
    globalSlots: hardGlobalSlots,
    perWorkspaceSlots: hardPerWorkspaceSlots,
  });
  const recovered = await recoveredManagedProcesses();

  return {
    inventory,
    budget,
    hardCeilings: {
      globalSlots: hardGlobalSlots,
      perWorkspaceSlots: hardPerWorkspaceSlots,
      waitMs: defaultWaitMs,
    },
    active: [
      ...[...active.values()].map((permit) => ({
        id: permit.id,
        workspace: permit.workspace,
        kind: permit.kind,
        source: "runtime" as const,
        activeMs: Date.now() - permit.acquiredAt,
        lane: permit.lane,
        resourceClass: permit.demand.class,
        computeCredits: permit.demand.computeCredits,
      })),
      ...recovered.map(({ record, demand, lane }) => ({
        id: `managed:${record.processId}`,
        workspace: record.workspace,
        kind: "managed" as const,
        source: "recovered" as const,
        activeMs: Math.max(0, Date.now() - Date.parse(record.startedAt)),
        lane,
        resourceClass: demand.class,
        computeCredits: demand.computeCredits,
      })),
    ],
    pending: [...pending.values()].map((permit) => ({
      id: permit.id,
      workspace: permit.workspace,
      kind: permit.kind,
      lane: permit.lane,
      resourceClass: permit.demand.class,
      computeCredits: permit.demand.computeCredits,
      waitingMs: Date.now() - permit.enqueuedAt,
    })),
  };
}
