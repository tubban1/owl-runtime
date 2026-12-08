import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  HOST_EXECUTION_TARGET,
  type ExecutionTarget,
} from "./executionTarget.js";

export type ExecutionOrigin =
  | "mcp"
  | "api"
  | "task"
  | "scheduler"
  | "loop"
  | "system";

export type ExecutionContext = {
  sessionId: string;
  requestId: string;
  origin: ExecutionOrigin;
  taskId?: string;
  observationPrincipal?: string;
  stepId?: string;
  loopId?: string;
  scheduleId?: string;
  tool?: string;
  executionTarget?: ExecutionTarget;
};

const storage = new AsyncLocalStorage<ExecutionContext>();

export function systemExecutionContext(): ExecutionContext {
  return {
    sessionId: "runtime:system",
    requestId: `system:${process.pid}:${randomUUID()}`,
    origin: "system",
    executionTarget: { ...HOST_EXECUTION_TARGET },
  };
}

export function currentExecutionContext(): ExecutionContext {
  return storage.getStore() ?? systemExecutionContext();
}

export function executionOwnerKey(
  context: ExecutionContext = currentExecutionContext(),
): string {
  return context.taskId
    ? `task:${context.taskId}`
    : `session:${context.sessionId}`;
}

export async function withExecutionContext<T>(
  context: ExecutionContext,
  operation: () => Promise<T>,
): Promise<T> {
  return await storage.run(context, operation);
}

export async function withChildExecutionContext<T>(
  partial: Partial<ExecutionContext>,
  operation: () => Promise<T>,
): Promise<T> {
  const parent = currentExecutionContext();
  return await storage.run(
    {
      ...parent,
      ...partial,
      sessionId: partial.sessionId ?? parent.sessionId,
      requestId: partial.requestId ?? parent.requestId,
      origin: partial.origin ?? parent.origin,
      executionTarget:
        partial.executionTarget ??
        parent.executionTarget ??
        { ...HOST_EXECUTION_TARGET },
    },
    operation,
  );
}
