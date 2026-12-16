import type { DeletionCleanupConflict } from "./repository.js";
import type { Profile } from "./types.js";

/**
 * Provider failures must retain the failing reconciliation candidate, without
 * mistaking an opaque Google HTTP 400 for a deleted Calendar occurrence.
 * Keep provider response text out of retained audits and user notifications.
 */
export interface ReconciliationFailureContext {
  stage: "recurrence" | "mapped" | "unmapped" | "calendar";
  taskId?: string;
  eventId?: string;
  seriesId?: string;
  inventory?: { profile: Profile; projectId: string; operation: "list_project_comments" };
}

/** A failed project inventory is unknown ownership, never proof of no mapping. */
export class ProviderMappingInventoryError extends Error {
  constructor(
    readonly profile: Profile,
    readonly projectId: string,
    readonly operation: "list_project_comments",
    readonly status?: number,
    readonly providerReason?: string,
    options?: ErrorOptions,
  ) {
    super(`Todoist ${operation} inventory is incomplete for profile ${profile}`, options);
    this.name = "ProviderMappingInventoryError";
  }
}

export function exactProviderIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,1024}$/.test(value) ? value : undefined;
}

function safeIdentifier(value: unknown): string | undefined {
  const id = exactProviderIdentifier(value);
  return id && id.length <= 180 ? id : undefined;
}

export interface CalendarCorrelationConflict {
  stage: "ensureTaskCorrelation";
  profile?: Profile;
  eventId: string;
  taskId: string;
  existingTaskId: string;
  expectedTaskId?: string;
  calendarEventState: "present" | "cancelled";
  existingTaskState: "unverified";
}

const calendarCorrelationConflictMessage = "Calendar event is already correlated to a different Todoist task";

export class CalendarCorrelationConflictError extends Error {
  constructor(readonly correlationConflict: CalendarCorrelationConflict) {
    super(calendarCorrelationConflictMessage);
    this.name = "CalendarCorrelationConflictError";
  }
}

const deletionCleanupMessages: Record<DeletionCleanupConflict, string> = {
  identity_conflict: "verified deletion cleanup found conflicting stored identities; review the current mapping",
  transaction_conflict: "verified deletion cleanup hit a transaction conflict; retry with fresh evidence",
};

/** A projected start-type change must not discard Calendar-owned multi-day duration. */
export class CalendarDurationConflictError extends Error {
  constructor() {
    super("Calendar multi-day duration requires review before changing to a timed event");
    this.name = "CalendarDurationConflictError";
  }
}

export class VerifiedDeletionCleanupError extends Error {
  constructor(readonly cleanupConflict: DeletionCleanupConflict) {
    super(deletionCleanupMessages[cleanupConflict]);
    this.name = "VerifiedDeletionCleanupError";
  }
}

function providerReason(body: unknown): string | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const parsed = JSON.parse(body) as {
      error?: { errors?: Array<{ reason?: unknown }>; status?: unknown };
      error_tag?: unknown;
    };
    const reason = parsed.error?.errors?.find((entry) => typeof entry?.reason === "string")?.reason
      || parsed.error?.status || parsed.error_tag;
    return typeof reason === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(reason)
      ? reason : undefined;
  } catch {
    return undefined;
  }
}

export class ReconciliationItemError extends Error {
  readonly stage: ReconciliationFailureContext["stage"];
  readonly taskId?: string;
  readonly eventId?: string;
  readonly seriesId?: string;
  readonly status?: number;
  readonly providerReason?: string;
  readonly body?: string;
  readonly correlationConflict?: CalendarCorrelationConflict;
  readonly cleanupConflict?: DeletionCleanupConflict;
  readonly inventory?: { profile: Profile; projectId: string; operation: "list_project_comments" };

  constructor(error: unknown, context: ReconciliationFailureContext) {
    const original = error as { status?: unknown; body?: unknown } | null;
    const inventoryError = error instanceof ProviderMappingInventoryError ? error : undefined;
    const status = Number(inventoryError?.status ?? original?.status);
    const providerStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : undefined;
    const reason = inventoryError?.providerReason || providerReason(original?.body);
    const conflict = error instanceof CalendarCorrelationConflictError || error instanceof ReconciliationItemError
      ? error.correlationConflict : undefined;
    const taskId = conflict?.taskId || safeIdentifier(context.taskId);
    const eventId = conflict ? exactProviderIdentifier(context.eventId) : safeIdentifier(context.eventId);
    const seriesId = safeIdentifier(context.seriesId);
    const subject = [taskId ? `task ${taskId}` : undefined, eventId ? `event ${eventId}` : undefined,
      seriesId ? `series ${seriesId}` : undefined].filter(Boolean).join(", ") || "candidate";
    const cleanupConflict = error instanceof VerifiedDeletionCleanupError || error instanceof ReconciliationItemError
      ? error.cleanupConflict : undefined;
    const causeName = error instanceof Error && /^[A-Za-z][A-Za-z0-9]*Error$/.test(error.name) ? error.name : "provider error";
    super(conflict ? calendarCorrelationConflictMessage
      : `Reconciliation ${context.stage} failed for ${subject}: ${cleanupConflict ? deletionCleanupMessages[cleanupConflict] : providerStatus ? `HTTP ${providerStatus}` : causeName}${reason ? ` (${reason})` : ""}`,
    { cause: error });
    this.name = "ReconciliationItemError";
    this.stage = context.stage;
    this.taskId = taskId;
    this.eventId = eventId;
    this.seriesId = seriesId;
    this.status = providerStatus;
    this.providerReason = reason;
    this.correlationConflict = conflict;
    this.cleanupConflict = cleanupConflict;
    this.inventory = inventoryError ? { profile: inventoryError.profile, projectId: inventoryError.projectId,
      operation: inventoryError.operation } : context.inventory;
    // Preserve the original response for the existing CloudWatch-only worker
    // diagnostic. Never add it to the message or to retained audit details.
    this.body = typeof original?.body === "string" ? original.body : undefined;
  }
}

export function reconciliationFailureDetails(error: unknown): Record<string, unknown> {
  if (error instanceof CalendarCorrelationConflictError) return { correlationConflict: error.correlationConflict };
  if (!(error instanceof ReconciliationItemError)) return {};
  return {
    stage: error.stage,
    taskId: error.taskId,
    eventId: error.eventId,
    seriesId: error.seriesId,
    providerStatus: error.status,
    providerReason: error.providerReason,
    ...(error.cleanupConflict ? { cleanupConflict: error.cleanupConflict } : {}),
    ...(error.inventory ? { provider: "todoist", ...error.inventory } : {}),
    ...(error.correlationConflict ? { correlationConflict: error.correlationConflict } : {}),
  };
}
