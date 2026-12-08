import {
  executePrimitive,
  getPrimitiveCatalog,
} from "../primitives/primitiveRuntime.js";
import {
  executeSkill,
  getCapabilityManifest,
  getSkillCatalog,
} from "../skills/skillRuntime.js";
import {
  activateUserSkillVersion,
  compileSkillCandidateTest,
  dismissSkillCandidate,
  getSkillCandidate,
  getSkillCandidates,
  getUserSkill,
  inspectSkillCandidate,
  listUserSkills,
  promoteSkillCandidate,
  reviseSkillCandidate,
  rollbackUserSkill,
  setUserSkillEnabled,
  submitSkillCandidate,
  uninstallUserSkill,
  validateSkillCandidate,
  reconcileSkillCandidateAgentRequestOutbox,
} from "../skills/userSkillRuntime.js";
import {
  discoverWorkflowSkillCandidates,
  type WorkflowSkillDiscoveryRequest,
} from "../skills/workflowSkillDiscovery.js";
export type { WorkflowSkillDiscoveryRequest } from "../skills/workflowSkillDiscovery.js";
import {
  activatePersistentExecutionRevision,
  cancelPersistentTask,
  createPersistentTask,
  createPersistentTaskFromActivation,
  deletePersistentTask,
  failPersistentTaskAfterApprovalDenial,
  getPersistentTaskStatus,
  listPersistentTasks,
  requestTaskPause,
  resumePersistentTaskAfterApproval,
  resolvePersistentTaskStep,
  runPersistentTask,
  startPersistentTask,
} from "../tasks/taskRuntime.js";
import {
  cancelPersistentSchedule,
  createPrimitiveSchedule,
  deletePersistentSchedule,
  pausePersistentSchedule,
  resumePersistentSchedule,
  getPersistentSchedule,
  listPersistentSchedules,
} from "../runtime/scheduler.js";
import {
  approveApproval,
  denyApproval,
  listApprovals,
  readApproval,
  type ApprovalRecord,
} from "../policy/approvalPolicy.js";
import { RUNTIME_VERSION } from "../runtime/runtimeVersion.js";
import {
  authorizeRuntimeAccess,
  getRuntimeAccessState,
  lockRuntimeAccess,
  revokeRuntimeAccess,
  type AuthorizeRuntimeAccessRequest,
  type RuntimeAccessState,
} from "../runtime/runtimeAccessState.js";
export type {
  AuthorizeRuntimeAccessRequest,
  RuntimeAccessState,
} from "../runtime/runtimeAccessState.js";
import { createSupportPackage } from "../diagnostics/supportPackage.js";
import { withChildExecutionContext } from "../runtime/executionContext.js";
import {
  assertExecutionTargetAvailable,
  getExecutionTargetManifest,
} from "../runtime/executionTarget.js";
import {
  listPublicRuntimeEvents,
  type RuntimeEventListRequest,
  type RuntimeEventListResponse,
} from "../runtime/publicEventJournal.js";
import {
  collectPublicStorageGarbage,
  evaluatePublicStorageRetention,
  getStorageRuntimeStatus,
  inventoryPublicLegacyStorage,
  listPublicStorageArtifacts,
  migratePublicLegacyStorage,
  pinPublicStorageArtifact,
  reconcilePublicStorage,
  unpinPublicStorageArtifact,
} from "../storage/storageRuntimeService.js";

export type {
  RuntimePublicEvent,
  RuntimePublicEventType,
  RuntimeEventListRequest,
  RuntimeEventListResponse,
  RuntimeEventRetention,
} from "../runtime/publicEventJournal.js";

import type {
  PublicApprovalActionResultV1,
  PublicApprovalV1,
  PublicDeleteReceiptV1,
  PublicRunReceiptV1,
  PublicTaskStartReceiptV1,
  PublicScheduleV1,
  PublicStorageArtifactV1,
  PublicStorageGcReceiptV1,
  PublicStorageReconciliationV1,
  PublicStorageStatusV1,
  PublicLegacyStorageInventoryV1,
  PublicLegacyStorageMigrationReceiptV1,
  PublicTaskDetailV1,
  PublicTaskSummaryV1,
} from "./runtimeDtos.js";

export const RUNTIME_PUBLIC_API_VERSION = "0.1" as const;

export type RuntimeTransport = "in-process" | "ipc" | "http" | "mock";

function toPublicApproval(record: ApprovalRecord): PublicApprovalV1 {
  const {humanSignature:_privateProof,...visible}=record;
  return {schemaVersion:1,...visible};
}


export type RuntimeClientInfo = {
  apiVersion: typeof RUNTIME_PUBLIC_API_VERSION;
  runtimeVersion: string;
  transport: RuntimeTransport;
};

export type PublicExecutionTarget = {
  kind: "host" | "sandbox" | "remote";
  targetId?: string;
  providerAffinity?: string[];
  allowFallback?: false;
};

export type PublicVerificationOperator =
  | "exists"
  | "equals"
  | "contains"
  | "matches"
  | "truthy"
  | "falsy"
  | "gt"
  | "gte"
  | "lt"
  | "lte";

export type PublicVerificationExpectation = {
  path: string;
  operator: PublicVerificationOperator;
  expected?: unknown;
  description?: string;
};

export type PublicVerificationSpec = {
  id: string;
  description?: string;
  expectations: PublicVerificationExpectation[];
};

export type PrimitiveCallRequest = {
  primitive: string;
  op: string;
  args?: Record<string, unknown>;
  executionTarget?: PublicExecutionTarget;
};

export type SkillRunRequest = {
  skill: string;
  args?: Record<string, unknown>;
  dryRun?: boolean;
  executionTarget?: PublicExecutionTarget;
};
export type SkillCandidateSubmitRequest = { manifest: unknown };
export type SkillCandidateReviseRequest = {
  candidateId: string;
  expectedDigest: string;
  manifest: unknown;
};
export type SkillCandidateValidateRequest = {
  candidateId: string;
  expectedDigest?: string;
};
export type SkillCandidateCompileTestRequest = {
  candidateId: string;
  expectedDigest: string;
  inputs?: Record<string, unknown>;
};
export type SkillCandidateInspectRequest = {
  candidateId: string;
  testTaskId?: string;
};
export type SkillCandidatePromoteRequest = {
  candidateId: string;
  expectedDigest: string;
  testTaskId: string;
  confirm: boolean;
};
export type UserSkillVersionRequest = {
  skillId: string;
  version: string;
};
export type UserSkillRollbackRequest = {
  skillId: string;
  version?: string;
};
export type UserSkillUninstallRequest = {
  skillId: string;
  version?: string;
};

export type TaskStepRequest = {
  id: string;
  action: string;
  args?: Record<string, unknown>;
  dependsOn?: string[];
  verify?: PublicVerificationSpec;
};

export type PrimitiveTaskStepRequest = {
  id: string;
  primitive: string;
  op: string;
  args?: Record<string, unknown>;
  dependsOn?: string[];
  verify?: PublicVerificationSpec;
};

export type TaskOrchestrationRequest = {
  orchestrationId: string;
  label?: string;
  parentTaskId?: string;
};

export type CreateTaskRequest = {
  label: string;
  steps: TaskStepRequest[];
  maxConcurrency?: number;
  failFast?: boolean;
  executionTarget?: PublicExecutionTarget;
  orchestration?: TaskOrchestrationRequest;
};

export type ActivateExecutionRevisionRequest = {
  testTaskId: string;
  expectedRevisionDigest: string;
  confirm: boolean;
};

export type CreateTaskFromActivationRequest = {
  testTaskId: string;
  expectedRevisionDigest: string;
};

export type RunTaskRequest = {
  taskId: string;
  expectedRevisionDigest?: string;
  maxConcurrency?: number;
  failFast?: boolean;
  maxWaves?: number;
  timeBudgetMs?: number;
};

export type StartTaskRequest = RunTaskRequest;

export type ResolveTaskStepRequest = {
  taskId: string;
  stepId: string;
  resolution: "retry" | "mark_succeeded";
  result?: unknown;
};

export type PublicScheduleTrigger =
  | { kind: "once"; at: string }
  | { kind: "interval"; everyMs: number; startAt?: string }
  | { kind: "daily"; time: string };

export type PublicScheduleStopWhen = {
  ref: string;
  equals?: unknown;
  truthy?: boolean;
};

export type CreateScheduleRequest = {
  label: string;
  trigger: PublicScheduleTrigger;
  steps: PrimitiveTaskStepRequest[];
  taskLabel?: string;
  maxConcurrency?: number;
  failFast?: boolean;
  maxWaves?: number;
  timeBudgetMs?: number;
  stopWhen?: PublicScheduleStopWhen;
  maxRuns?: number;
  endAt?: string;
  executionTarget?: PublicExecutionTarget;
  orchestration?: TaskOrchestrationRequest;
};

export type ResumeScheduleRequest = {
  scheduleId: string;
  missedRunPolicy?: "skip" | "catch_up";
};

export type ApprovalState =
  | "pending"
  | "approved"
  | "consumed"
  | "denied"
  | "expired";

export type DiagnosticsRequest = {
  auditLimit?: number;
};

export type HealthRequest =
  | { op?: "status" }
  | { op: "task"; task_id: string }
  | { op: "process"; process_id: string; tail_chars?: number }
  | { op: "approval"; approval_id: string }
  | { op: "provider"; provider_id: string }
  | { op: "providers" };

export type ProcessRequest = (
  | { op?: "list" }
  | { op: "status" | "observe"; process_id: string; tail_chars?: number; control_token?: string }
  | {
      op: "wait";
      process_id: string;
      states?: string[];
      timeout_ms?: number;
      poll_ms?: number;
      tail_chars?: number;
      control_token?: string;
    }
  | {
      op: "interact";
      process_id: string;
      input: string;
      timeout_ms?: number;
      poll_ms?: number;
      tail_chars?: number;
      control_token?: string;
    }
  | { op: "claim"; process_id: string; control_token?: string }
) & { executionTarget?: PublicExecutionTarget };

async function withPublicExecutionTarget<T>(
  input: PublicExecutionTarget | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const executionTarget = assertExecutionTargetAvailable(input);
  return await withChildExecutionContext(
    { executionTarget },
    operation,
  );
}

export type StorageGarbageCollectionRequest = {
  confirm: boolean;
  dryRun?: boolean;
  gracePeriodMs?: number;
};

export type StorageArtifactRequest = {
  artifactId: string;
};

export type LegacyStorageMigrationRequest = {
  inventory: PublicLegacyStorageInventoryV1;
  confirm: boolean;
};

export interface StorageRuntimeClient {
  getStorageStatus(): Promise<PublicStorageStatusV1>;
  listStorageArtifacts(): Promise<PublicStorageArtifactV1[]>;
  reconcileStorage(): Promise<PublicStorageReconciliationV1>;
  evaluateStorageRetention(): Promise<{
    schemaVersion: 1;
    evaluatedAt: string;
    changed: number;
    artifacts: PublicStorageArtifactV1[];
  }>;
  collectStorageGarbage(
    request: StorageGarbageCollectionRequest,
  ): Promise<PublicStorageGcReceiptV1>;
  pinStorageArtifact(
    request: StorageArtifactRequest,
  ): Promise<PublicStorageArtifactV1>;
  unpinStorageArtifact(
    request: StorageArtifactRequest,
  ): Promise<PublicStorageArtifactV1>;
  inventoryLegacyStorage(): Promise<PublicLegacyStorageInventoryV1>;
  migrateLegacyStorage(
    request: LegacyStorageMigrationRequest,
  ): Promise<PublicLegacyStorageMigrationReceiptV1>;
}

export type RuntimeClientWithStorage = RuntimeClient & StorageRuntimeClient;

export interface RuntimeEventRuntimeClient {
  listEvents(
    request?: RuntimeEventListRequest,
  ): Promise<RuntimeEventListResponse>;
}

export interface WorkflowDiscoveryRuntimeClient {
  discoverWorkflowSkillCandidates(
    request?: WorkflowSkillDiscoveryRequest,
  ): Promise<unknown>;
}

export interface UserSkillRuntimeClient {
  submitSkillCandidate(request: SkillCandidateSubmitRequest): Promise<unknown>;
  listSkillCandidates(): Promise<unknown>;
  getSkillCandidate(candidateId: string): Promise<unknown>;
  reviseSkillCandidate(request: SkillCandidateReviseRequest): Promise<unknown>;
  validateSkillCandidate(request: SkillCandidateValidateRequest): Promise<unknown>;
  dismissSkillCandidate(request: SkillCandidateValidateRequest): Promise<unknown>;
  compileSkillCandidateTest(request: SkillCandidateCompileTestRequest): Promise<unknown>;
  inspectSkillCandidate(request: SkillCandidateInspectRequest): Promise<unknown>;
  promoteSkillCandidate(request: SkillCandidatePromoteRequest): Promise<unknown>;

  listUserSkills(): Promise<unknown>;
  getUserSkill(skillId: string): Promise<unknown>;
  enableUserSkill(skillId: string): Promise<unknown>;
  disableUserSkill(skillId: string): Promise<unknown>;
  activateUserSkillVersion(request: UserSkillVersionRequest): Promise<unknown>;
  rollbackUserSkill(request: UserSkillRollbackRequest): Promise<unknown>;
  uninstallUserSkill(request: UserSkillUninstallRequest): Promise<unknown>;
}

export type RuntimeClientWithUserSkills = RuntimeClient & UserSkillRuntimeClient;
export type RuntimeClientWithEvents = RuntimeClient & RuntimeEventRuntimeClient;
export type RuntimeClientWithWorkflowDiscovery =
  RuntimeClientWithUserSkills & WorkflowDiscoveryRuntimeClient;

export interface RuntimeClient {
  info(): Promise<RuntimeClientInfo>;
  getRuntimeAccessState(): Promise<RuntimeAccessState>;
  authorizeRuntimeAccess(
    request: AuthorizeRuntimeAccessRequest,
  ): Promise<RuntimeAccessState>;
  lockRuntimeAccess(reasonCode?: string): Promise<RuntimeAccessState>;
  revokeRuntimeAccess(reasonCode?: string): Promise<RuntimeAccessState>;

  getCapabilities(goal?: string): Promise<unknown>;
  getExecutionTargets(): Promise<unknown>;
  getPrimitiveCatalog(): Promise<unknown>;
  callPrimitive(request: PrimitiveCallRequest): Promise<unknown>;
  getSkillCatalog(): Promise<unknown>;
  runSkill(request: SkillRunRequest): Promise<unknown>;

  createTask(request: CreateTaskRequest): Promise<PublicTaskDetailV1>;
  activateExecutionRevision(request: ActivateExecutionRevisionRequest): Promise<unknown>;
  createTaskFromActivation(request: CreateTaskFromActivationRequest): Promise<PublicTaskDetailV1>;
  listTasks(): Promise<PublicTaskSummaryV1[]>;
  getTask(taskId: string, includeResults?: boolean): Promise<PublicTaskDetailV1>;
  startTask(request: StartTaskRequest): Promise<PublicTaskStartReceiptV1>;
  runTask(request: RunTaskRequest): Promise<PublicRunReceiptV1>;
  pauseTask(taskId: string): Promise<PublicTaskDetailV1>;
  cancelTask(taskId: string): Promise<PublicTaskDetailV1>;
  resolveTaskStep(request: ResolveTaskStepRequest): Promise<PublicTaskDetailV1>;
  deleteTask(taskId: string): Promise<PublicDeleteReceiptV1>;

  createSchedule(request: CreateScheduleRequest): Promise<PublicScheduleV1>;
  listSchedules(): Promise<PublicScheduleV1[]>;
  getSchedule(scheduleId: string): Promise<PublicScheduleV1>;
  pauseSchedule(scheduleId: string): Promise<PublicScheduleV1>;
  resumeSchedule(request: ResumeScheduleRequest): Promise<PublicScheduleV1>;
  cancelSchedule(scheduleId: string): Promise<PublicScheduleV1>;
  deleteSchedule(scheduleId: string): Promise<PublicDeleteReceiptV1>;

  listApprovals(state?: ApprovalState): Promise<PublicApprovalV1[]>;
  getApproval(approvalId: string): Promise<PublicApprovalV1>;
  approve(approvalId: string, confirm: boolean, humanProof?:string): Promise<PublicApprovalActionResultV1>;
  deny(approvalId: string, confirm: boolean): Promise<PublicApprovalActionResultV1>;

  process(request: ProcessRequest): Promise<unknown>;
  health(request?: HealthRequest): Promise<unknown>;
  getDiagnostics(request?: DiagnosticsRequest): Promise<unknown>;
}

/**
 * Reference implementation used inside OWL Runtime and by conformance tests.
 *
 * External products MUST depend on RuntimeClient semantics, not import Runtime
 * internals. IPC/HTTP implementations should preserve this interface.
 */
export class InProcessRuntimeClient implements RuntimeClient, UserSkillRuntimeClient, WorkflowDiscoveryRuntimeClient, RuntimeEventRuntimeClient, StorageRuntimeClient {
  async info(): Promise<RuntimeClientInfo> {
    return {
      apiVersion: RUNTIME_PUBLIC_API_VERSION,
      runtimeVersion: RUNTIME_VERSION,
      transport: "in-process",
    };
  }

  async getRuntimeAccessState(): Promise<RuntimeAccessState> {
    return await getRuntimeAccessState();
  }

  async authorizeRuntimeAccess(
    request: AuthorizeRuntimeAccessRequest,
  ): Promise<RuntimeAccessState> {
    return await authorizeRuntimeAccess(request);
  }

  async lockRuntimeAccess(reasonCode?: string): Promise<RuntimeAccessState> {
    return await lockRuntimeAccess(reasonCode);
  }

  async revokeRuntimeAccess(reasonCode?: string): Promise<RuntimeAccessState> {
    return await revokeRuntimeAccess(reasonCode);
  }

  async getStorageStatus(): Promise<PublicStorageStatusV1> {
    return await getStorageRuntimeStatus();
  }

  async listStorageArtifacts(): Promise<PublicStorageArtifactV1[]> {
    return await listPublicStorageArtifacts();
  }

  async reconcileStorage(): Promise<PublicStorageReconciliationV1> {
    return await reconcilePublicStorage();
  }

  async evaluateStorageRetention() {
    return await evaluatePublicStorageRetention();
  }

  async collectStorageGarbage(
    request: StorageGarbageCollectionRequest,
  ): Promise<PublicStorageGcReceiptV1> {
    return await collectPublicStorageGarbage(request);
  }

  async pinStorageArtifact(
    request: StorageArtifactRequest,
  ): Promise<PublicStorageArtifactV1> {
    return await pinPublicStorageArtifact(request.artifactId);
  }

  async unpinStorageArtifact(
    request: StorageArtifactRequest,
  ): Promise<PublicStorageArtifactV1> {
    return await unpinPublicStorageArtifact(request.artifactId);
  }

  async inventoryLegacyStorage(): Promise<PublicLegacyStorageInventoryV1> {
    return await inventoryPublicLegacyStorage();
  }

  async migrateLegacyStorage(
    request: LegacyStorageMigrationRequest,
  ): Promise<PublicLegacyStorageMigrationReceiptV1> {
    return await migratePublicLegacyStorage(request);
  }

  async listEvents(
    request: RuntimeEventListRequest = {},
  ): Promise<RuntimeEventListResponse> {
    await reconcileSkillCandidateAgentRequestOutbox();
    return await listPublicRuntimeEvents(request);
  }

  async getCapabilities(goal = ""): Promise<unknown> {
    return await getCapabilityManifest(goal);
  }

  async getExecutionTargets(): Promise<unknown> {
    return getExecutionTargetManifest();
  }

  async getPrimitiveCatalog(): Promise<unknown> {
    return getPrimitiveCatalog();
  }

  async callPrimitive(request: PrimitiveCallRequest): Promise<unknown> {
    return await withPublicExecutionTarget(
      request.executionTarget,
      async () =>
        await executePrimitive(
          request.primitive,
          request.op,
          request.args ?? {},
        ),
    );
  }

  async getSkillCatalog(): Promise<unknown> {
    return getSkillCatalog();
  }

  async runSkill(request: SkillRunRequest): Promise<unknown> {
    return await withPublicExecutionTarget(
      request.executionTarget,
      async () =>
        await executeSkill(
          request.skill,
          request.args ?? {},
          request.dryRun ?? false,
        ),
    );
  }
  async discoverWorkflowSkillCandidates(
    request: WorkflowSkillDiscoveryRequest = {},
  ): Promise<unknown> {
    return await discoverWorkflowSkillCandidates(request);
  }

  async submitSkillCandidate(request: SkillCandidateSubmitRequest): Promise<unknown> {
    return await submitSkillCandidate(request.manifest);
  }

  async listSkillCandidates(): Promise<unknown> {
    return await getSkillCandidates();
  }

  async getSkillCandidate(candidateId: string): Promise<unknown> {
    return await getSkillCandidate(candidateId);
  }

  async reviseSkillCandidate(request: SkillCandidateReviseRequest): Promise<unknown> {
    return await reviseSkillCandidate(request);
  }

  async validateSkillCandidate(request: SkillCandidateValidateRequest): Promise<unknown> {
    return await validateSkillCandidate(request);
  }

  async dismissSkillCandidate(request: SkillCandidateValidateRequest): Promise<unknown> {
    return await dismissSkillCandidate(request);
  }

  async compileSkillCandidateTest(request: SkillCandidateCompileTestRequest): Promise<unknown> {
    return await compileSkillCandidateTest(request);
  }

  async inspectSkillCandidate(request: SkillCandidateInspectRequest): Promise<unknown> {
    return await inspectSkillCandidate(request);
  }

  async promoteSkillCandidate(request: SkillCandidatePromoteRequest): Promise<unknown> {
    return await promoteSkillCandidate(request);
  }

  async listUserSkills(): Promise<unknown> {
    return await listUserSkills();
  }

  async getUserSkill(skillId: string): Promise<unknown> {
    return await getUserSkill(skillId);
  }

  async enableUserSkill(skillId: string): Promise<unknown> {
    return await setUserSkillEnabled(skillId, true);
  }

  async disableUserSkill(skillId: string): Promise<unknown> {
    return await setUserSkillEnabled(skillId, false);
  }

  async activateUserSkillVersion(request: UserSkillVersionRequest): Promise<unknown> {
    return await activateUserSkillVersion(request);
  }

  async rollbackUserSkill(request: UserSkillRollbackRequest): Promise<unknown> {
    return await rollbackUserSkill(request);
  }

  async uninstallUserSkill(request: UserSkillUninstallRequest): Promise<unknown> {
    return await uninstallUserSkill(request);
  }

  async createTask(request: CreateTaskRequest): Promise<PublicTaskDetailV1> {
    return await withPublicExecutionTarget(
      request.executionTarget,
      async () =>
        await createPersistentTask(
          request.label,
          request.steps as Parameters<typeof createPersistentTask>[1],
          {
            maxConcurrency: request.maxConcurrency,
            failFast: request.failFast,
            executionTarget: assertExecutionTargetAvailable(
              request.executionTarget,
            ),
            orchestration: request.orchestration,
          },
        ),
    );
  }

  async activateExecutionRevision(
    request: ActivateExecutionRevisionRequest,
  ): Promise<unknown> {
    return await activatePersistentExecutionRevision(request);
  }

  async createTaskFromActivation(
    request: CreateTaskFromActivationRequest,
  ): Promise<PublicTaskDetailV1> {
    return await createPersistentTaskFromActivation(request);
  }

  async listTasks(): Promise<PublicTaskSummaryV1[]> {
    return await listPersistentTasks();
  }

  async getTask(taskId: string, includeResults = false): Promise<PublicTaskDetailV1> {
    return await getPersistentTaskStatus(taskId, includeResults);
  }

  async startTask(request: StartTaskRequest): Promise<PublicTaskStartReceiptV1> {
    return await startPersistentTask(request.taskId, {
      expectedRevisionDigest: request.expectedRevisionDigest,
      maxConcurrency: request.maxConcurrency,
      failFast: request.failFast,
      maxWaves: request.maxWaves,
      timeBudgetMs: request.timeBudgetMs,
    });
  }

  async runTask(request: RunTaskRequest): Promise<PublicRunReceiptV1> {
    return await runPersistentTask(request.taskId, {
      expectedRevisionDigest: request.expectedRevisionDigest,
      maxConcurrency: request.maxConcurrency,
      failFast: request.failFast,
      maxWaves: request.maxWaves,
      timeBudgetMs: request.timeBudgetMs,
    });
  }

  async pauseTask(taskId: string): Promise<PublicTaskDetailV1> {
    return await requestTaskPause(taskId);
  }

  async cancelTask(taskId: string): Promise<PublicTaskDetailV1> {
    return await cancelPersistentTask(taskId);
  }

  async resolveTaskStep(request: ResolveTaskStepRequest): Promise<PublicTaskDetailV1> {
    return await resolvePersistentTaskStep(
      request.taskId,
      request.stepId,
      request.resolution,
      request.result,
    );
  }

  async deleteTask(taskId: string): Promise<PublicDeleteReceiptV1> {
    return await deletePersistentTask(taskId);
  }

  async createSchedule(request: CreateScheduleRequest): Promise<PublicScheduleV1> {
    return await withPublicExecutionTarget(
      request.executionTarget,
      async () =>
        await createPrimitiveSchedule(
          request as Parameters<typeof createPrimitiveSchedule>[0],
        ),
    );
  }

  async listSchedules(): Promise<PublicScheduleV1[]> {
    return await listPersistentSchedules();
  }

  async getSchedule(scheduleId: string): Promise<PublicScheduleV1> {
    return await getPersistentSchedule(scheduleId);
  }

  async pauseSchedule(scheduleId: string): Promise<PublicScheduleV1> {
    return await pausePersistentSchedule(scheduleId);
  }

  async resumeSchedule(
    request: ResumeScheduleRequest,
  ): Promise<PublicScheduleV1> {
    return await resumePersistentSchedule(request.scheduleId, {
      missedRunPolicy: request.missedRunPolicy,
    });
  }

  async cancelSchedule(scheduleId: string): Promise<PublicScheduleV1> {
    return await cancelPersistentSchedule(scheduleId);
  }

  async deleteSchedule(scheduleId: string): Promise<PublicDeleteReceiptV1> {
    return await deletePersistentSchedule(scheduleId);
  }

  async listApprovals(state?: ApprovalState): Promise<PublicApprovalV1[]> {
    const records = await listApprovals(
      state
        ? {
            state: state as Parameters<typeof listApprovals>[0] extends
              | { state?: infer S }
              | undefined
              ? S
              : never,
          }
        : undefined,
    );
    return records.map(toPublicApproval);
  }

  async getApproval(approvalId: string): Promise<PublicApprovalV1> {
    return toPublicApproval(await readApproval(approvalId));
  }

  async approve(
    approvalId: string,
    confirm: boolean,
    humanProof?:string,
  ): Promise<PublicApprovalActionResultV1> {
    const approval = await approveApproval(approvalId, confirm,humanProof);
    if (!approval.ownerTaskId || !approval.ownerStepId) {
      return { schemaVersion: 1, approval: toPublicApproval(approval), resume: null };
    }
    const resume = await resumePersistentTaskAfterApproval(
      approval.ownerTaskId,
      approval.id,
    );
    return {
      schemaVersion: 1,
      approval: toPublicApproval(approval),
      resume: resume as Record<string, unknown>,
    };
  }

  async deny(
    approvalId: string,
    confirm: boolean,
  ): Promise<PublicApprovalActionResultV1> {
    const approval = await denyApproval(approvalId, confirm);
    if (!approval.ownerTaskId || !approval.ownerStepId) {
      return { schemaVersion: 1, approval: toPublicApproval(approval), task: null };
    }
    const task = await failPersistentTaskAfterApprovalDenial(
      approval.ownerTaskId,
      approval.id,
    );
    return {
      schemaVersion: 1,
      approval: toPublicApproval(approval),
      task,
    };
  }

  async process(request: ProcessRequest): Promise<unknown> {
    const { executionTarget, ...args } = request;
    return await withPublicExecutionTarget(
      executionTarget,
      async () =>
        await executeSkill(
          "runtime.process",
          args as Record<string, unknown>,
          false,
        ),
    );
  }

  async health(request: HealthRequest = { op: "status" }): Promise<unknown> {
    return await executeSkill(
      "runtime.health",
      request as Record<string, unknown>,
      false,
    );
  }

  async getDiagnostics(
    request: DiagnosticsRequest = {},
  ): Promise<unknown> {
    return await createSupportPackage(request);
  }
}
