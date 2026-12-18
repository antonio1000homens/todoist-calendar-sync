import { createHash, createSign, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { profileForTodoistProject, profiles, todoistProjectForToken } from "./config.js";
import { buildProjectMappingIndex, findProjectMappingComment, mappingFromProjectMappingComment, recoverMappingFromProjectComment, serializeMappingComment, updateLegacyMetadataMappingComment, type TodoistCommentRecord } from "./mapping-comments.js";
import { CalendarCorrelationConflictError, CalendarDurationConflictError, exactProviderIdentifier } from "./reconciliation-diagnostics.js";
import { logEvent } from "./observability.js";
import type { CalendarEvent, GoogleCredentials, Mapping, Profile, TodoistTask } from "./types.js";

const CALENDAR_ROOT = "https://www.googleapis.com/calendar/v3";
const TODOIST_ROOT = "https://api.todoist.com/api/v1";
const TODOIST_COMMENTS_ROOT = "https://api.todoist.com/api/v1/comments";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const MAX_ERASURE_AUDIT_PROJECTS=2048;
const MAX_ERASURE_AUDIT_COMMENTS=100000;
const MAX_TODOIST_INVENTORY_RESPONSE_BYTES=16*1024*1024;
const MAX_CALENDAR_LIST_PAGES=40;
const MAX_CALENDAR_LIST_EVENTS=100000;
type TodoistInventoryScope = {
  comments: Map<string, Promise<TodoistCommentRecord[]>>;
  tasks: Map<string, Promise<TodoistTask[]>>;
  exactTasks: Map<string, Promise<TodoistTask>>;
  mappingIndexes: Map<string, Promise<ReturnType<typeof buildProjectMappingIndex>>>;
  timeZones: Map<string, Promise<string>>;
  snapshots: Map<string, Promise<Awaited<ReturnType<Todoist["listTodoistInventorySnapshot"]>> | undefined>>;
  exactStateReads: Map<string, Promise<unknown>>;
};
const todoistInventoryScope = new AsyncLocalStorage<TodoistInventoryScope>();

/** Share provider inventories across clients for one bounded sync operation. */
export function withTodoistInventoryScope<T>(operation: () => Promise<T>): Promise<T> {
  if (todoistInventoryScope.getStore()) return operation();
  return todoistInventoryScope.run({ comments: new Map(), tasks: new Map(), exactTasks: new Map(), mappingIndexes: new Map(), timeZones: new Map(), snapshots: new Map(), exactStateReads:new Map() }, operation);
}

/** Cache exact ownership reads only for one delivery; conditional write paths still revalidate at commit. */
export async function readScopedExactState<T>(key:string,read:()=>Promise<T>):Promise<T> {
  const scope=todoistInventoryScope.getStore();
  if(!scope)return read();
  let pending=scope.exactStateReads.get(key) as Promise<T>|undefined;
  if(!pending) {
    pending=read();scope.exactStateReads.set(key,pending);
    void pending.catch(()=>{if(scope.exactStateReads.get(key)===pending)scope.exactStateReads.delete(key);});
  }
  return pending;
}

export function invalidateScopedExactState(key:string):void {
  todoistInventoryScope.getStore()?.exactStateReads.delete(key);
}

/** Stable non-secret key for coordinating cooldowns across profile tokens. */
export function todoistAccountIdentity(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
function stableTodoistCommandUuid(value: string): string {
  const bytes = createHash("sha256").update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const recurrenceCorrelationKeys = [
  "syncSeriesId", "syncMasterEventId", "syncActiveInstanceId", "syncOriginalStart",
  "syncActiveEffectiveStart", "syncProgressVersion", "syncCompletedThrough",
  "syncTodoistPhaseBVersion", "todoistRecurrence", "todoistAnchorStart", "todoistAnchorEnd",
  "todoistAnchorAllDay", "todoistAnchorTimeZone", "todoistTemplateSummary",
  "todoistTemplateDescription", "todoistPhaseBVersion",
] as const;
export type TodoistProjectCommentAudit={
  projects:Array<{id:string;workspaceId?:number}>;
  comments:TodoistCommentRecord[];
  /** False when a project disappeared or became inaccessible during comment reads. */
  complete:boolean;
  unavailableProjectCommentCount:number;
};
export type CalendarAuditDescriptor={id:string;accessRole:"freeBusyReader"|"reader"|"writer"|
  "writerWithoutPrivateAccess"|"owner"|"configured-unlisted";configured:boolean};

async function listTodoistCommentPages(
  readPage:(cursor?:string)=>Promise<{results?:TodoistCommentRecord[];next_cursor?:unknown}>,
  resource:string,
):Promise<TodoistCommentRecord[]> {
  const comments=new Map<string,TodoistCommentRecord>();
  const seenCursors=new Set<string>();
  let cursor:string|undefined;
  for(let page=0;page<1000;page++) {
    const result=await readPage(cursor);
    if(!result||!Array.isArray(result.results))
      throw new Error("Todoist "+resource+" comment inventory returned invalid results");
    for(const comment of result.results) {
      if(!comment||typeof comment.id!=="string"||!comment.id)
        throw new Error("Todoist "+resource+" comment inventory returned an unidentified comment");
      const previous=comments.get(comment.id);
      if(previous&&JSON.stringify(previous)!==JSON.stringify(comment))
        throw new Error("Todoist "+resource+" comment changed during pagination");
      comments.set(comment.id,comment);
      if(comments.size>50000)
        throw new Error("Todoist "+resource+" comment inventory exceeded the result limit");
    }
    const next=result.next_cursor;
    if(next===undefined||next===null||next==="")return [...comments.values()];
    if(typeof next!=="string"||seenCursors.has(next))
      throw new Error("Todoist "+resource+" comment inventory returned a repeated/invalid cursor");
    seenCursors.add(next);
    cursor=next;
  }
  throw new Error("Todoist "+resource+" comment inventory exceeded the page limit");
}

async function responseJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.text();
    const detail = body.trim().replace(/\s+/g, " ").slice(0, 500);
    const error = new Error(`Provider request failed: ${response.status} ${response.url}${detail ? ` — ${detail}` : ""}`) as Error & { status: number; body: string; retryAfterMs?: number };
    error.status = response.status;
    error.body = body;
    if (response.status === 429) {
      const header = response.headers.get("retry-after");
      const headerSeconds = header && /^\d+(?:\.\d+)?$/.test(header) ? Number(header) : undefined;
      const headerDate = header && headerSeconds === undefined ? Date.parse(header) : Number.NaN;
      let bodySeconds: number | undefined;
      try {
        const parsed = JSON.parse(body) as { error_extra?: { retry_after?: unknown } };
        if (typeof parsed.error_extra?.retry_after === "number" && Number.isFinite(parsed.error_extra.retry_after))
          bodySeconds = parsed.error_extra.retry_after;
      } catch { /* A missing provider retry hint uses bounded exponential backoff. */ }
      if (headerSeconds !== undefined && headerSeconds >= 0) error.retryAfterMs = Math.ceil(headerSeconds * 1000);
      else if (Number.isFinite(headerDate)) error.retryAfterMs = Math.max(0, headerDate - Date.now());
      else if (bodySeconds !== undefined && bodySeconds >= 0) error.retryAfterMs = Math.ceil(bodySeconds * 1000);
    }
    throw error;
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

async function boundedResponseJson<T>(response: Response, maximumBytes: number): Promise<T> {
  const advertisedLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(advertisedLength) && advertisedLength > maximumBytes)
    throw Object.assign(new Error("Todoist full inventory exceeded its response size limit"), { status: 413 });
  if (!response.body) throw Object.assign(new Error("Todoist full inventory returned an empty body"), { status: 400 });
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      totalBytes += next.value.byteLength;
      if (totalBytes > maximumBytes) {
        await reader.cancel();
        throw Object.assign(new Error("Todoist full inventory exceeded its response size limit"), { status: 413 });
      }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)) as T; }
  catch { throw Object.assign(new Error("Todoist full inventory returned invalid JSON"), { status: 400 }); }
}

type ProviderRequestOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Extra read retries for controlled maintenance jobs; ordinary sync keeps its short default. */
  readRetries?: number;
  /** Retry bound for explicit 429 responses; callers must use idempotent operations when writing. */
  rateLimitRetries?: number;
  maxRetryDelayMs?: number;
  /** Honor full Retry-After hints for controlled maintenance, rather than an inline retry. */
  honorFullRetryAfter?: boolean;
  /** Minimum spacing between requests sharing one Todoist token, for controlled migrations. */
  minRequestIntervalMs?: number;
};

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const todoistRequestPacing = new Map<string, { nextAt: number; intervalMs: number }>();
const todoistCooldownUntil = new Map<string, number>();

type TodoistCooldownStore = {
  getTodoistCooldown(accountIdentity: string): Promise<number | undefined>;
  extendTodoistCooldown(accountIdentity: string, until: number): Promise<void>;
};
const todoistCooldownStore = new AsyncLocalStorage<TodoistCooldownStore>();

/** Scope durable admission to the worker invocation, including cross-profile
 * provider clients and nested reconciliation/manual operations. */
export function withTodoistCooldownStore<T>(store: TodoistCooldownStore, operation: () => Promise<T>): Promise<T> {
  return todoistCooldownStore.run(store, operation);
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function abortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError(signal!));
    };
    const timer = setTimeout(finish, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchProvider(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: ProviderRequestOptions = {},
): Promise<Response> {
  if(options.timeoutMs!==undefined&&(!Number.isInteger(options.timeoutMs)||options.timeoutMs<1))
    throw new Error("Invalid provider request timeout");
  const signals=[init.signal,options.signal,
    ...(options.timeoutMs===undefined?[]:[AbortSignal.timeout(options.timeoutMs)])]
    .filter((signal):signal is AbortSignal=>signal!==null&&signal!==undefined);
  return fetch(input,signals.length?{...init,signal:AbortSignal.any(signals)}:init);
}

function retryDelayMs(error: unknown, attempt: number, maxRetryDelayMs: number,
  honorFullRetryAfter = false): number | undefined {
  const status = Number((error as { status?: number }).status);
  const retryAfterMs = Number((error as { retryAfterMs?: number }).retryAfterMs);
  if (status === 429 && Number.isFinite(retryAfterMs)) {
    // Maintenance migrations honor long quota windows. Other inline provider
    // calls retain their existing bounded retry behavior.
    if ((!honorFullRetryAfter && retryAfterMs > maxRetryDelayMs)
      || retryAfterMs > MAX_TIMER_DELAY_MS) return undefined;
    return retryAfterMs;
  }
  const ceiling = Math.min(maxRetryDelayMs, 1000 * (2 ** Math.min(attempt, 8)));
  return Math.floor(Math.random() * Math.max(1, ceiling));
}

function waitForRetry(error: unknown, attempt: number, maxRetryDelayMs: number,
  honorFullRetryAfter = false, signal?: AbortSignal): Promise<void> | undefined {
  const delay = retryDelayMs(error, attempt, maxRetryDelayMs, honorFullRetryAfter);
  return delay === undefined ? undefined : abortableDelay(delay, signal);
}

/**
 * A task ID can occur on several live, legacy or cancelled Calendar
 * projections. This is a safety boundary: callers must not mutate a guessed
 * winner, especially if an intentional Calendar deletion is involved.
 */
export class AmbiguousCalendarLinkError extends Error {
  readonly code = "ambiguous_calendar_task_link";
  readonly eventIds: string[];

  constructor(readonly taskId: string, candidates: CalendarEvent[]) {
    super("Multiple Calendar projections reference the same Todoist task");
    this.name = "AmbiguousCalendarLinkError";
    this.eventIds = candidates.map((event) => event.id).sort();
  }
}

export function selectLinkedCalendarEvent(taskId: string, candidates: CalendarEvent[]): CalendarEvent | undefined {
  const distinct = [...new Map(candidates.map((event) => [event.id, event])).values()];
  if (distinct.length === 0) return undefined;
  // Even a cancelled + confirmed pair is ambiguous about user intent. Do not
  // resurrect deleted projections or silently migrate to a different event.
  if (distinct.length > 1) throw new AmbiguousCalendarLinkError(taskId, distinct);
  return distinct[0];
}

/** Read-only lineage resolution for live recurring task upserts. Ordinary
 * standalone and deletion lookups retain the strict unique-ID selector. */
export async function resolveLiveRecurringCalendarAlias(
  taskId: string, candidates: CalendarEvent[], profile: Profile,
  getEvent: (id: string) => Promise<CalendarEvent>,
): Promise<CalendarEvent | undefined> {
  const distinct = [...new Map(candidates.map(event => [event.id, event])).values()];
  if (!distinct.length || distinct.length === 1 && !distinct[0].recurringEventId
    && (!distinct[0].recurrence?.length || distinct[0].status === "cancelled"))
    return selectLinkedCalendarEvent(taskId, distinct);
  const reject = (): never => { throw new AmbiguousCalendarLinkError(taskId, distinct); };
  const parents = new Set(distinct.map(event => event.recurringEventId
    || (event.recurrence?.length ? event.id : undefined)).filter(Boolean));
  if (parents.size !== 1) return reject();
  const masterId = [...parents][0]!;
  if (distinct.some(event => event.id === masterId
    ? Boolean(event.recurringEventId) || event.status !== "confirmed" || !event.recurrence?.length
    : event.recurringEventId !== masterId || !["confirmed", "cancelled"].includes(event.status || "")
      || !event.originalStartTime?.date && !event.originalStartTime?.dateTime)) return reject();
  let master: CalendarEvent;
  try { master = await getEvent(masterId); }
  catch (error) {
    if ([404, 410].includes(Number((error as {status?: number}).status))) return reject();
    throw error;
  }
  if (master.id !== masterId || master.recurringEventId || master.status !== "confirmed"
    || !master.recurrence?.length || !master.etag) return reject();
  const listedMaster = distinct.find(event => event.id === masterId);
  if (listedMaster && (!listedMaster.etag || listedMaster.etag !== master.etag)) return reject();
  const compatible = (event: CalendarEvent): boolean => {
    const shared = event.extendedProperties?.shared || {};
    return shared.taskId === taskId
      && (!shared.syncTaskId || shared.syncTaskId === taskId)
      && (!shared.syncProfile || shared.syncProfile === profile)
      && (!shared.syncCalendarId || shared.syncCalendarId === profiles[profile].calendarId)
      && (!shared.syncSchemaVersion || shared.syncSchemaVersion === "2")
      && (!shared.syncMasterEventId || shared.syncMasterEventId === masterId)
      && (!shared.syncEventId || shared.syncEventId === masterId || shared.syncEventId === event.id)
      && (!shared.syncSeriesId || [masterId, taskId, master.iCalUID].includes(shared.syncSeriesId))
      && (!event.iCalUID || !master.iCalUID || event.iCalUID === master.iCalUID)
      && shared.syncHistoryOnly !== "true" && !shared.syncHistorySuccessorId;
  };
  if (!compatible(master) || distinct.some(event => !compatible(event))) return reject();
  const seriesIds = new Set([master, ...distinct].map(event => event.extendedProperties?.shared?.syncSeriesId).filter(Boolean));
  if (seriesIds.size > 1) return reject();
  return master;
}

/** Deletion-only exception to strict alias selection. A cancelled occurrence
 * is not an independent projection if its provider-native parent is proven
 * cancelled too. Never use this exception for ordinary upserts. */
// Compare only identity/status/version and recurrence evidence, not display
// text. Sorting makes provider pagination order irrelevant; version changes
// are intentionally conservative even when the resulting lineage is identical.
function deletionAliasEvidence(event: CalendarEvent): unknown {
  return [event.id, event.status, event.recurringEventId, event.iCalUID,
    event.etag, event.updated, event.recurrence, event.originalStartTime?.date,
    event.originalStartTime?.dateTime, event.originalStartTime?.timeZone,
    Object.entries(event.extendedProperties?.shared || {}).sort(([a], [b]) => a.localeCompare(b))];
}

export async function inspectCalendarDeletionAliases(
  calendar: Pick<GoogleCalendar, "listLinkedEventsByTodoistTaskId" | "getEvent" | "findByTodoistTaskId">,
  profile: Profile, taskId: string,
): Promise<{ alias?: CalendarEvent; cancelledSeries?: { eventIds: string[]; seriesIds: string[] }; evidenceFingerprint?: string }> {
  // Compatibility for older test adapters; production always has the bounded
  // paginated exact-task inventory method.
  if (typeof calendar.listLinkedEventsByTodoistTaskId !== "function") {
    return { alias: await calendar.findByTodoistTaskId?.(taskId) };
  }
  const candidates = await calendar.listLinkedEventsByTodoistTaskId(taskId);
  const inventoryEvidence = [...candidates].sort((a, b) => a.id.localeCompare(b.id)).map(deletionAliasEvidence);
  const evidenceFingerprint = (parent?: CalendarEvent) => createHash("sha256")
    .update(JSON.stringify([inventoryEvidence, parent ? deletionAliasEvidence(parent) : null])).digest("hex");
  if (candidates.length < 2) return { alias: selectLinkedCalendarEvent(taskId, candidates),
    evidenceFingerprint: evidenceFingerprint() };
  const reject = (): never => {
    logEvent("calendar_deletion_alias_ambiguous", {
      profile, taskId, candidateCount: candidates.length,
      candidates: candidates.slice(0, 20).map(event => ({
        eventId: event.id, masterEventId: event.recurringEventId, status: event.status,
      })),
    });
    throw new AmbiguousCalendarLinkError(taskId, candidates);
  };
  // Only admit one explicitly identified parent, not guessed ID prefixes,
  // matching titles, or arbitrary groups of cancelled events.
  const masters = new Set(candidates.map(event => event.recurringEventId).filter(Boolean));
  if (masters.size !== 1 || candidates.length > 40) return reject();
  const masterId = [...masters][0]!;
  const correlationMatches = (event: CalendarEvent) => {
    const shared = event.extendedProperties?.shared;
    return (!shared?.taskId || shared.taskId === taskId)
      && (!shared?.syncTaskId || shared.syncTaskId === taskId)
      && (!shared?.syncProfile || shared.syncProfile === profile)
      && (!shared?.syncCalendarId || shared.syncCalendarId === profiles[profile].calendarId)
      && (!shared?.syncMasterEventId || shared.syncMasterEventId === masterId)
      && (!shared?.syncSchemaVersion || shared.syncSchemaVersion === "2");
  };
  if (candidates.some(event => event.status !== "cancelled" || !correlationMatches(event)
    || (event.id === masterId ? Boolean(event.recurringEventId) : event.recurringEventId !== masterId)
    || event.extendedProperties?.shared?.taskId !== taskId)) return reject();
  let parent: CalendarEvent | undefined;
  try { parent = await calendar.getEvent(masterId); }
  catch (error) {
    if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
  }
  if (parent && (parent.id !== masterId || parent.recurringEventId
    || parent.status !== "cancelled" || !correlationMatches(parent))) return reject();
  // Do not invent a lineage if a parent disappeared from the filtered list:
  // explicit recurringEventId on every child plus exact parent read is proof.
  const evidence = parent ? [...candidates, parent] : candidates;
  const uids = [...new Set(evidence.map(event => event.iCalUID).filter((id): id is string => Boolean(id)))];
  if (uids.length > 1) return reject();
  const seriesIds = [...new Set([masterId, taskId, ...uids])];
  if (evidence.some(event => {
    const sharedSeries = event.extendedProperties?.shared?.syncSeriesId;
    return sharedSeries && !seriesIds.includes(sharedSeries);
  })) return reject();
  return { cancelledSeries: { eventIds: [...new Set([masterId, ...candidates.map(event => event.id)])], seriesIds },
    evidenceFingerprint: evidenceFingerprint(parent) };
}

export class GoogleCalendar {
  private accessToken?: string;

  constructor(private readonly credentials: GoogleCredentials, private readonly calendarId: string,
    private readonly requestOptions:ProviderRequestOptions={}) {}

  private configuredProfile(): Profile | undefined {
    return (Object.entries(profiles) as Array<[Profile, (typeof profiles)[Profile]]>)
      .find(([, config]) => config.calendarId === this.calendarId)?.[0];
  }

  private correlate(event: CalendarEvent, mapping?: Partial<Mapping>): CalendarEvent {
    const profile = this.configuredProfile();
    if (!profile) return event;
    const originalShared = event.extendedProperties?.shared || {};
    const {
      syncSource: _legacySource,
      syncRecurrenceOwner: _legacyOwner,
      syncCalendarNative: _legacyCalendarNative,
      syncActiveInstanceId: _legacyActiveInstanceId,
      syncOriginalStart: _legacyOriginalStart,
      syncActiveEffectiveStart: _legacyActiveEffectiveStart,
      syncProgressVersion: _legacyProgressVersion,
      syncCompletedThrough: _legacyCompletedThrough,
      ...shared
    } = originalShared;
    if (!event.extendedProperties?.shared?.taskId && !originalShared.syncSource && !originalShared.syncRecurrenceOwner) return event;
    const taskId = event.extendedProperties?.shared?.taskId;
    return { ...event, extendedProperties: { ...event.extendedProperties, shared: {
      ...shared,
      ...(taskId ? {
      syncSchemaVersion: "2",
      syncProfile: profile,
      syncCalendarId: this.calendarId,
      syncTaskId: taskId,
      ...(event.id ? { syncEventId: event.id } : {}),
      ...(mapping?.seriesId ? { syncSeriesId: mapping.seriesId } : {}),
      ...(mapping?.masterEventId ? { syncMasterEventId: mapping.masterEventId } : {}),
      ...(mapping?.todoistPhaseBVersion === 1 ? { syncTodoistPhaseBVersion: "1" } : {}),
      } : {}),
    } } };
  }

  private async ensureCorrelation(event: CalendarEvent): Promise<CalendarEvent> {
    const correlated = this.correlate(event);
    const desired = correlated.extendedProperties?.shared;
    if (!desired || (Object.entries(desired).every(([key, value]) =>
      event.extendedProperties?.shared?.[key] === value)
      && event.extendedProperties?.shared?.syncSource === undefined
      && event.extendedProperties?.shared?.syncRecurrenceOwner === undefined
        && event.extendedProperties?.shared?.syncCalendarNative === undefined
        && event.extendedProperties?.shared?.syncActiveInstanceId === undefined
        && event.extendedProperties?.shared?.syncOriginalStart === undefined
        && event.extendedProperties?.shared?.syncActiveEffectiveStart === undefined
        && event.extendedProperties?.shared?.syncProgressVersion === undefined
        && event.extendedProperties?.shared?.syncCompletedThrough === undefined)) return correlated;
    if (!event.id || !event.etag) throw new Error("Calendar write returned no exact event identity or ETag for correlation readback");
    return this.updateSharedEventPropertiesIfUnchanged(event.id, event.etag,
      { ...Object.fromEntries(Object.entries(desired).filter(([key, value]) => event.extendedProperties?.shared?.[key] !== value)),
        ...(event.extendedProperties?.shared?.syncSource !== undefined ? { syncSource: null } : {}),
        ...(event.extendedProperties?.shared?.syncRecurrenceOwner !== undefined ? { syncRecurrenceOwner: null } : {}),
        ...(event.extendedProperties?.shared?.syncCalendarNative !== undefined ? { syncCalendarNative: null } : {}),
        ...(event.extendedProperties?.shared?.syncActiveInstanceId !== undefined ? { syncActiveInstanceId: null } : {}),
        ...(event.extendedProperties?.shared?.syncOriginalStart !== undefined ? { syncOriginalStart: null } : {}),
        ...(event.extendedProperties?.shared?.syncActiveEffectiveStart !== undefined ? { syncActiveEffectiveStart: null } : {}),
        ...(event.extendedProperties?.shared?.syncProgressVersion !== undefined ? { syncProgressVersion: null } : {}),
        ...(event.extendedProperties?.shared?.syncCompletedThrough !== undefined ? { syncCompletedThrough: null } : {}) });
  }

  /** Ensure both provider directions can rediscover the exact task/master pair. */
  async ensureTaskCorrelation(eventId: string, taskId: string, expectedTaskId?: string,
    mapping?: Partial<Mapping>, expectedEtag?: string): Promise<CalendarEvent> {
    if (!exactProviderIdentifier(eventId) || !exactProviderIdentifier(taskId)
      || (expectedTaskId !== undefined && !exactProviderIdentifier(expectedTaskId))) {
      throw new Error("Calendar correlation requires exact event and task IDs");
    }
    const current = await this.getEvent(eventId);
    if (current?.id !== eventId) throw new Error("Calendar correlation readback did not match the exact event ID");
    if (expectedEtag !== undefined && (!expectedEtag || current.etag !== expectedEtag)) {
      throw Object.assign(new Error("Calendar master changed before guarded correlation"), { status: 412 });
    }
    const shared = current.extendedProperties?.shared || {};
    const existingTaskId = exactProviderIdentifier(shared.taskId);
    if (shared.taskId !== undefined && !existingTaskId) {
      throw new Error("Calendar correlation readback has an invalid shared task ID");
    }
    if (existingTaskId && existingTaskId !== taskId && existingTaskId !== expectedTaskId) {
      throw new CalendarCorrelationConflictError({
        stage: "ensureTaskCorrelation",
        profile: mapping?.profile || this.configuredProfile(),
        eventId,
        taskId,
        existingTaskId,
        ...(expectedTaskId !== undefined ? { expectedTaskId } : {}),
        calendarEventState: current.status === "cancelled" ? "cancelled" : "present",
        existingTaskState: "unverified",
      });
    }
    const candidate: CalendarEvent = {
      ...current,
      extendedProperties: {
        ...current.extendedProperties,
        shared: { ...shared, taskId },
      },
    };
    const correlated = this.correlate(candidate, mapping);
    const desired = correlated.extendedProperties?.shared || {};
    const changes: Record<string, string | null> = { ...Object.fromEntries(Object.entries(desired).filter(([key, value]) => shared[key] !== value)),
      ...(shared.syncProgressVersion !== undefined ? { syncProgressVersion: null } : {}),
      ...(shared.syncCompletedThrough !== undefined ? { syncCompletedThrough: null } : {}),
      ...(shared.syncSource !== undefined ? { syncSource: null } : {}),
      ...(shared.syncRecurrenceOwner !== undefined ? { syncRecurrenceOwner: null } : {}),
      ...(shared.syncCalendarNative !== undefined ? { syncCalendarNative: null } : {}) };
    if (shared.syncActiveInstanceId !== undefined) changes.syncActiveInstanceId = null;
    if (shared.syncOriginalStart !== undefined) changes.syncOriginalStart = null;
    if (shared.syncActiveEffectiveStart !== undefined) changes.syncActiveEffectiveStart = null;
    if (!Object.keys(changes).length) return current;
    if (current.status === "cancelled") throw new Error("Calendar correlation readback shows a cancelled event");
    if (!current.etag) throw new Error("Calendar correlation readback has no ETag");
    return this.updateSharedEventPropertiesIfUnchanged(eventId, current.etag, changes);
  }

  private async token(): Promise<string> {
    if (this.accessToken) return this.accessToken;
    const body = "private_key" in this.credentials
      ? new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: this.serviceAccountAssertion(),
        })
      : new URLSearchParams({
          client_id: this.credentials.client_id,
          client_secret: this.credentials.client_secret,
          refresh_token: this.credentials.refresh_token,
          grant_type: "refresh_token",
        });
    const tokenUrl = "private_key" in this.credentials ? this.credentials.token_uri || GOOGLE_TOKEN_URL : GOOGLE_TOKEN_URL;
    const response = await fetchProvider(tokenUrl, { method: "POST", body },this.requestOptions);
    const result = await responseJson<{ access_token?: string }>(response);
    if (!result.access_token) throw new Error("Google token response did not include an access token");
    this.accessToken = result.access_token;
    return this.accessToken;
  }

  private serviceAccountAssertion(): string {
    if (!("private_key" in this.credentials)) throw new Error("Service account credentials are required");
    const tokenUrl = this.credentials.token_uri || GOOGLE_TOKEN_URL;
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const input = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
      iss: this.credentials.client_email,
      scope: "https://www.googleapis.com/auth/calendar",
      aud: tokenUrl,
      iat: now,
      exp: now + 3600,
    })}`;
    const signer = createSign("RSA-SHA256");
    signer.update(input);
    signer.end();
    return `${input}.${signer.sign(this.credentials.private_key).toString("base64url")}`;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const readOnly = (init.method || "GET").toUpperCase() === "GET";
    const readRetries = this.requestOptions.readRetries ?? 2;
    const rateLimitRetries = this.requestOptions.rateLimitRetries ?? 2;
    const maxRetryDelayMs = this.requestOptions.maxRetryDelayMs ?? 30_000;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const headers = new Headers(init.headers);
        headers.set("authorization", `Bearer ${await this.token()}`);
        if (init.body) headers.set("content-type", "application/json");
        return await responseJson<T>(await fetchProvider(`${CALENDAR_ROOT}${path}`, { ...init, headers },this.requestOptions));
      } catch (error) {
        const name = (error as { name?: string })?.name;
        const status = Number((error as { status?: number }).status);
        if (name === "AbortError" || name === "TimeoutError") throw error;
        const retryLimit = readOnly ? readRetries : status === 429 ? rateLimitRetries : 0;
        const transient = !status || status === 408 || status === 429 || status >= 500;
        if (!transient || attempt >= retryLimit || (!readOnly && status !== 429)) throw error;
        const delay = waitForRetry(error, attempt, maxRetryDelayMs);
        if (!delay) throw error;
        await delay;
      }
    }
  }

  async listDelta(syncToken?: string): Promise<{ items: CalendarEvent[]; nextSyncToken?: string }> {
    const query = new URLSearchParams({ showDeleted: "true", singleEvents: "false", maxResults: "2500" });
    if (syncToken) query.set("syncToken", syncToken);
    const items = new Map<string, CalendarEvent>();
    const seenPageTokens = new Set<string>();
    for (let page = 0; page < MAX_CALENDAR_LIST_PAGES; page += 1) {
      const response = await this.request<{ items?: CalendarEvent[]; nextPageToken?: string; nextSyncToken?: string }>(
        `/calendars/${encodeURIComponent(this.calendarId)}/events?${query}`,
      );
      if (response.items !== undefined && !Array.isArray(response.items))
        throw new Error("Calendar inventory returned invalid items");
      for (const event of response.items || []) {
        if (!event || typeof event.id !== "string" || !event.id)
          throw new Error("Calendar inventory returned an unidentified event");
        const previous = items.get(event.id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(event))
          throw new Error("Calendar inventory returned conflicting versions of one event");
        items.set(event.id, event);
        if (items.size > MAX_CALENDAR_LIST_EVENTS)
          throw new Error("Calendar inventory exceeded its event limit");
      }
      const next = response.nextPageToken;
      if (next === undefined || next === null) {
        if (response.nextSyncToken !== undefined
          && (typeof response.nextSyncToken !== "string" || !response.nextSyncToken))
          throw new Error("Calendar inventory returned an invalid sync token");
        return { items: [...items.values()], nextSyncToken: response.nextSyncToken };
      }
      if (typeof next !== "string" || !next || seenPageTokens.has(next))
        throw new Error("Calendar inventory returned an invalid or repeated page token");
      if (page === MAX_CALENDAR_LIST_PAGES - 1)
        throw new Error("Calendar inventory exceeded its page limit");
      seenPageTokens.add(next);
      query.set("pageToken", next);
    }
    throw new Error("Calendar inventory exceeded its page limit");
  }

  /** Complete, bounded one-snapshot event inventory for exact task-ID alias recovery. */
  async listTaskLinkInventory(): Promise<CalendarEvent[]> {
    return (await this.listDelta()).items;
  }

  /**
   * Return every Calendar event tagged with an exact Todoist task ID, including
   * cancelled records and explicit recurrence overrides. This is OBSERVATION,
   * not a comprehensive proof of identity or deletion: legacy untagged events,
   * recurrence master/instance relationships and cross-profile provenance
   * still require independent reads.
   */
  async listLinkedEventsByTodoistTaskId(taskId: string, calendarId=this.calendarId): Promise<CalendarEvent[]> {
    if (!/^[A-Za-z0-9_.-]{1,1024}$/.test(taskId))
      throw new Error("Calendar alias inventory requires an exact Todoist task ID");
    const query = new URLSearchParams({
      showDeleted: "true",
      singleEvents: "false",
      maxResults: "2500",
      sharedExtendedProperty: `taskId=${taskId}`,
    });
    const found = new Map<string, CalendarEvent>();
    const seenTokens = new Set<string>();
    for (let page = 0; page < 20; page += 1) {
      const response = await this.request<{ items?: CalendarEvent[]; nextPageToken?: string }>(
        `/calendars/${encodeURIComponent(calendarId)}/events?${query}`,
      );
      if (response.items !== undefined && !Array.isArray(response.items))
        throw new Error("Calendar linked-event inventory returned invalid items");
      for (const event of response.items || []) {
        if (!event || typeof event.id !== "string" || !event.id)
          throw new Error("Calendar linked-event inventory returned unidentified event");
        const previous = found.get(event.id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(event))
          throw new Error("Calendar linked-event inventory changed during pagination");
        found.set(event.id,event);
        if (found.size > 10000) throw new Error("Calendar task link lookup exceeded candidate limit");
      }
      const next = response.nextPageToken;
      if (next === undefined) return [...found.values()];
      if (typeof next !== "string" || !next || seenTokens.has(next))
        throw new Error("Calendar linked-event inventory returned repeated/invalid pagination token");
      seenTokens.add(next);
      query.set("pageToken", next);
    }
    throw new Error("Calendar task link lookup exceeded page limit");
  }

  /** Complete unfiltered Calendar event inventory for privileged read-only audits. */
  async listCalendarListForErasureAudit():Promise<CalendarAuditDescriptor[]> {
    const query=new URLSearchParams({maxResults:"250",showHidden:"true"});
    const calendars=new Map<string,CalendarAuditDescriptor>();
    const seenTokens=new Set<string>();
    for(let page=0;page<100;page++) {
      const response=await this.request<{items?:Array<{id?:unknown;accessRole?:unknown}>;nextPageToken?:string}>(
        `/users/me/calendarList?${query}`);
      if(response.items!==undefined&&!Array.isArray(response.items))
        throw new Error("Calendar access inventory returned invalid items");
      for(const item of response.items||[]) {
        if(!item||typeof item.id!=="string"||!item.id||item.id.length>1024||/[\u0000-\u001f\u007f]/.test(item.id)
          ||!(["freeBusyReader","reader","writer","writerWithoutPrivateAccess","owner"] as unknown[]).includes(item.accessRole))
          throw new Error("Calendar access inventory returned an invalid calendar");
        const descriptor={id:item.id,accessRole:item.accessRole as CalendarAuditDescriptor["accessRole"],configured:item.id===this.calendarId};
        const previous=calendars.get(descriptor.id);
        if(previous&&JSON.stringify(previous)!==JSON.stringify(descriptor))
          throw new Error("Calendar access inventory changed during pagination");
        calendars.set(descriptor.id,descriptor);
        if(calendars.size>256)throw new Error("Calendar access inventory exceeded its safe calendar limit");
      }
      const next=response.nextPageToken;
      if(next===undefined)break;
      if(typeof next!=="string"||!next||seenTokens.has(next))
        throw new Error("Calendar access inventory returned a repeated/invalid page token");
      seenTokens.add(next);query.set("pageToken",next);
      if(page===99)throw new Error("Calendar access inventory exceeded its page limit");
    }
    if(!calendars.has(this.calendarId))calendars.set(this.calendarId,{id:this.calendarId,accessRole:"configured-unlisted",configured:true});
    return [...calendars.values()].sort((left,right)=>left.id.localeCompare(right.id));
  }

  async listAllEventsForErasureAudit(calendarId=this.calendarId): Promise<CalendarEvent[]> {
    const query=new URLSearchParams({showDeleted:"true",singleEvents:"false",maxResults:"2500"});
    const found=new Map<string,CalendarEvent>();
    const seenTokens=new Set<string>();
    for(let page=0;page<1000;page++) {
      const response=await this.request<{items?:CalendarEvent[];nextPageToken?:string}>(
        `/calendars/${encodeURIComponent(calendarId)}/events?${query}`,
      );
      if(response.items!==undefined&&!Array.isArray(response.items))
        throw new Error("Calendar full inventory returned invalid items");
      for(const event of response.items||[]) {
        if(!event||typeof event.id!=="string"||!/^[A-Za-z0-9_.-]{1,1024}$/.test(event.id))
          throw new Error("Calendar full inventory returned an unidentified event");
        const previous=found.get(event.id);
        if(previous&&JSON.stringify(previous)!==JSON.stringify(event))
          throw new Error("Calendar event changed during full inventory pagination");
        found.set(event.id,event);
        if(found.size>100000)throw new Error("Calendar full inventory exceeded the audit result limit");
      }
      const next=response.nextPageToken;
      if(next===undefined)return [...found.values()];
      if(typeof next!=="string"||!next||seenTokens.has(next))
        throw new Error("Calendar full inventory returned a repeated/invalid pagination token");
      seenTokens.add(next);
      query.set("pageToken",next);
    }
    throw new Error("Calendar full inventory exceeded the page limit");
  }

  async findByTodoistTaskId(taskId: string, liveRecurringProfile?: Profile): Promise<CalendarEvent | undefined> {
    const candidates = await this.listLinkedEventsByTodoistTaskId(taskId);
    // Opt in only for ordinary upserts of an independently verified live
    // recurring task. Destructive paths must keep strict alias selection.
    return liveRecurringProfile && profiles[liveRecurringProfile].calendarId === this.calendarId
      ? resolveLiveRecurringCalendarAlias(taskId, candidates, liveRecurringProfile, id => this.getEvent(id))
      : selectLinkedCalendarEvent(taskId, candidates);
  }

  /**
   * Read actual Calendar occurrences around a due date, including instances
   * of older recurring masters. A shared task-ID lookup alone cannot discover
   * an independently created duplicate series.
   */
  async listOccurrencesInWindow(start: string, end: string): Promise<CalendarEvent[]> {
    const startMs = Date.parse(start);
    const endMs = Date.parse(end);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs)
      throw new Error("Calendar occurrence inventory requires a valid bounded window");
    const query = new URLSearchParams({
      singleEvents: "true",
      showDeleted: "false",
      maxResults: "2500",
      timeMin: start,
      timeMax: end,
    });
    const found = new Map<string, CalendarEvent>();
    const seenTokens = new Set<string>();
    for (let page = 0; page < 20; page += 1) {
      const response = await this.request<{ items?: CalendarEvent[]; nextPageToken?: string }>(
        `/calendars/${encodeURIComponent(this.calendarId)}/events?${query}`,
      );
      if (response.items !== undefined && !Array.isArray(response.items))
        throw new Error("Calendar occurrence inventory returned invalid items");
      for (const event of response.items || []) {
        if (!event || typeof event.id !== "string" || !/^[A-Za-z0-9_.-]{1,1024}$/.test(event.id))
          throw new Error("Calendar occurrence inventory returned an event without an exact ID");
        const previous = found.get(event.id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(event))
          throw new Error("Calendar occurrence inventory changed during pagination");
        found.set(event.id, event);
        if (found.size > 10000) throw new Error("Calendar duplicate discovery exceeded candidate limit");
      }
      const next = response.nextPageToken;
      if (next === undefined) return [...found.values()];
      if (typeof next !== "string" || !next || seenTokens.has(next))
        throw new Error("Calendar occurrence inventory returned repeated/invalid pagination token");
      seenTokens.add(next);
      query.set("pageToken", next);
    }
    throw new Error("Calendar duplicate discovery exceeded page limit");
  }

  async getTimeZone(): Promise<string> {
    const calendar = await this.request<{ timeZone?: string }>(
      `/calendars/${encodeURIComponent(this.calendarId)}`,
    );
    if (!calendar.timeZone) throw new Error("Calendar timezone is missing; cannot determine safe recurrence cutoff");
    try { new Intl.DateTimeFormat("en-GB", { timeZone: calendar.timeZone }); }
    catch { throw new Error("Calendar returned an invalid timezone"); }
    return calendar.timeZone;
  }

  /**
   * Google events.list(singleEvents=false,showDeleted=true) includes explicit
   * recurring overrides, independently of a time-limited instances expansion.
   * An incomplete or oversized calendar inventory fails closed. Only *explicit*
   * instances for this parent are returned.
   */
  async listExplicitSeriesExceptions(masterId: string): Promise<CalendarEvent[]> {
    if (typeof masterId !== "string" || !/^[A-Za-z0-9_.-]{1,1024}$/.test(masterId))
      throw new Error("Calendar exception inventory requires an exact master ID");
    const query = new URLSearchParams({
      singleEvents: "false", showDeleted: "true", maxResults: "2500",
    });
    const found = new Map<string, CalendarEvent>();
    const seenTokens = new Set<string>();
    let examined = 0;
    for (let page = 0; page < 20; page += 1) {
      const result = await this.request<{ items?: CalendarEvent[]; nextPageToken?: string }>(
        `/calendars/${encodeURIComponent(this.calendarId)}/events?${query}`,
      );
      if (result.items !== undefined && !Array.isArray(result.items))
        throw new Error("Calendar exception inventory returned invalid items");
      for (const item of result.items || []) {
        if (++examined > 10000) throw new Error("Calendar exception inventory exceeds safe limit");
        if (!item || typeof item.id !== "string" || !/^[A-Za-z0-9_.-]{1,1024}$/.test(item.id))
          throw new Error("Calendar exception inventory returned an event without an exact ID");
        if (item.recurringEventId !== masterId) continue;
        const previous = found.get(item.id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(item))
          throw new Error("Calendar exception inventory changed during pagination");
        found.set(item.id, item);
      }
      const next = result.nextPageToken;
      if (next === undefined) return [...found.values()];
      if (typeof next !== "string" || !next || seenTokens.has(next))
        throw new Error("Calendar exception inventory returned repeated/invalid pagination token");
      seenTokens.add(next);
      query.set("pageToken", next);
    }
    throw new Error("Calendar exception inventory exceeded page limit");
  }

  async getEvent(eventId: string, calendarId=this.calendarId): Promise<CalendarEvent> {
    return this.request(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`);
  }

  async listInstances(masterEventId: string, after?: string): Promise<CalendarEvent[]> {
    if (typeof masterEventId !== "string" || !/^[A-Za-z0-9_.-]{1,1024}$/.test(masterEventId))
      throw new Error("Calendar instance inventory requires an exact master ID");
    if (after !== undefined && !Number.isFinite(Date.parse(after)))
      throw new Error("Calendar instance inventory requires a valid lower bound");
    const query = new URLSearchParams({ showDeleted: "true", maxResults: "2500" });
    if (after) query.set("timeMin", after);
    const found = new Map<string, CalendarEvent>();
    const seenTokens = new Set<string>();
    for (let page = 0; page < 20; page += 1) {
      const response = await this.request<{ items?: CalendarEvent[]; nextPageToken?: string }>(
        `/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(masterEventId)}/instances?${query}`,
      );
      if (response.items !== undefined && !Array.isArray(response.items))
        throw new Error("Calendar instance inventory returned invalid items");
      for (const event of response.items || []) {
        if (!event || typeof event.id !== "string" || !/^[A-Za-z0-9_.-]{1,1024}$/.test(event.id)
          || event.id === masterEventId || event.recurringEventId !== masterEventId)
          throw new Error("Calendar instance inventory returned an unattributable instance");
        const previous = found.get(event.id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(event))
          throw new Error("Calendar instance inventory changed during pagination");
        found.set(event.id, event);
        if (found.size > 10000) throw new Error("Calendar instance inventory exceeded the safe limit");
      }
      const next = response.nextPageToken;
      if (next === undefined) return [...found.values()];
      if (typeof next !== "string" || !next || seenTokens.has(next))
        throw new Error("Calendar instance inventory returned repeated/invalid pagination token");
      seenTokens.add(next);
      query.set("pageToken", next);
    }
    throw new Error("Calendar instance inventory exceeded the page limit");
  }

  /**
   * Bounded complete instance observation for the #307 recovery audit. Unlike
   * date-windowed normal sync reads, this enumerates every page (including
   * cancellations and exceptions). This audit bound is intentionally larger
   * than the replay marker transaction's alias bound: observation must be able
   * to discover an oversized identity closure before proving it unreleasable.
   * The cap is far below the endpoint's 20-page hard bound and fails closed.
   */
  async listEventInstances(masterId: string, calendarId=this.calendarId): Promise<CalendarEvent[]> {
    if (typeof masterId !== "string" || !/^[A-Za-z0-9_.-]{1,1024}$/.test(masterId))
      throw new Error("Calendar instance inventory requires an exact master ID");
    const query = new URLSearchParams({ showDeleted: "true", maxResults: "2500" });
    const found = new Map<string, CalendarEvent>();
    const seenTokens = new Set<string>();
    for (let page = 0; page < 20; page += 1) {
      const response = await this.request<{ items?: CalendarEvent[]; nextPageToken?: string }>(
        `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(masterId)}/instances?${query}`,
      );
      if (response.items !== undefined && !Array.isArray(response.items))
        throw new Error("Calendar instance inventory returned invalid items");
      for (const event of response.items || []) {
        if (!event || typeof event.id !== "string" || !/^[A-Za-z0-9_.-]{1,1024}$/.test(event.id)
          || event.recurringEventId !== masterId)
          throw new Error("Calendar instance inventory returned an unattributable instance");
        const previous = found.get(event.id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(event))
          throw new Error("Calendar instance inventory changed during pagination");
        found.set(event.id, event);
        if(found.size>1024) {
          const error=new Error("Calendar recurring series exceeds audit inventory bound");
          Object.assign(error,{auditAliasCount:found.size});
          throw error;
        }
      }
      const next = response.nextPageToken;
      if (next === undefined) {
        return [...found.values()];
      }
      if (typeof next !== "string" || !next || seenTokens.has(next))
        throw new Error("Calendar instance inventory returned repeated/invalid pagination token");
      seenTokens.add(next);
      query.set("pageToken", next);
    }
    throw new Error("Calendar instance inventory exceeded page limit");
  }

  /** Bounded instance read: never expand an open-ended recurrence without limits. */
  async listInstancesInWindow(masterId: string, start: string, end: string): Promise<CalendarEvent[]> {
    const startMs = Date.parse(start);
    const endMs = Date.parse(end);
    if (!masterId || !Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs)
      throw new Error("Calendar instance inventory requires an exact master ID and a valid bounded window");
    const query = new URLSearchParams({
      showDeleted: "true", maxResults: "2500", timeMin: start, timeMax: end,
    });
    const found = new Map<string, CalendarEvent>();
    const seenTokens = new Set<string>();
    for (let page = 0; page < 20; page += 1) {
      const result = await this.request<{ items?: CalendarEvent[]; nextPageToken?: string }>(
        `/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(masterId)}/instances?${query}`,
      );
      if (result.items !== undefined && !Array.isArray(result.items))
        throw new Error("Calendar instance inventory returned invalid items");
      for (const item of result.items || []) {
        if (!item || typeof item.id !== "string" || !/^[A-Za-z0-9_.-]{1,1024}$/.test(item.id)
          || item.id === masterId || item.recurringEventId !== masterId)
          throw new Error("Calendar instance inventory returned an unattributable instance");
        const previous = found.get(item.id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(item))
          throw new Error("Calendar instance inventory changed during pagination");
        found.set(item.id, item);
        if (found.size > 10000) throw new Error("Historical instance lookup exceeded the safe limit");
      }
      const next = result.nextPageToken;
      if (next === undefined) return [...found.values()];
      if (typeof next !== "string" || !next || seenTokens.has(next))
        throw new Error("Calendar instance inventory returned repeated/invalid pagination token");
      seenTokens.add(next);
      query.set("pageToken", next);
    }
    throw new Error("Historical instance lookup exceeded the page limit");
  }

  /**
   * An explicitly addressed CREATE avoids duplicate masters after a partial
   * failure. An existing ID is a conflict unless it has the exact approved
   * task identity, rule, DTSTART and history marker.
   */
  async createFutureMasterOnce(event: CalendarEvent, historicalMasterId: string): Promise<CalendarEvent> {
    if (!/^[a-f0-9]{32}$/.test(event.id) || !historicalMasterId) {
      throw new Error("Future master needs a deterministic hexadecimal ID and history marker");
    }
    const valid = (candidate: CalendarEvent): boolean =>
      candidate.id === event.id && candidate.status === "confirmed"
      && candidate.start?.date === event.start?.date
      && JSON.stringify(candidate.recurrence) === JSON.stringify(event.recurrence)
      && candidate.extendedProperties?.shared?.taskId === event.extendedProperties?.shared?.taskId
      && candidate.extendedProperties?.shared?.syncHistoryMasterId === historicalMasterId;
    try {
      const created = await this.request<CalendarEvent>(
        `/calendars/${encodeURIComponent(this.calendarId)}/events`,
        { method: "POST", body: JSON.stringify(this.correlate(event)) },
      );
      if (!valid(created)) throw new Error("Created Calendar master does not match the approved future schedule");
      return this.ensureCorrelation(created);
    } catch (error) {
      if (Number((error as { status?: number }).status) !== 409) throw error;
      const existing = await this.getEvent(event.id);
      if (!valid(existing)) throw new Error("Deterministic Calendar ID belongs to a different series");
      return existing;
    }
  }

  /** Create a deterministic, newly admitted Todoist-owned Phase B master once.
   * A conflict returns the exact persisted identity for independent readback;
   * it never updates or adopts a different event. */
  async createTodoistPhaseBNativeMasterOnce(
    event: CalendarEvent,
  ): Promise<{ event: CalendarEvent; created: boolean }> {
    const shared = event.extendedProperties?.shared;
    const startValue = event.start?.dateTime || event.start?.date;
    const allDay = Boolean(event.start?.date && !event.start?.dateTime);
    if (!/^[a-f0-9]{32}$/.test(event.id) || !startValue || event.recurrence?.length !== 1
      || !shared?.todoistRecurrence || !shared.taskId
      || shared.todoistAnchorStart !== startValue
      || shared.todoistAnchorAllDay !== String(allDay)
      || (!allDay && (!event.start?.timeZone || event.start.timeZone !== shared.todoistAnchorTimeZone
        || !event.end?.dateTime || !event.end.timeZone))
      || shared.todoistPhaseBVersion !== "1") {
      throw new Error("Native recurring master create requires an anchored deterministic identity");
    }
    try {
      const created = await this.request<CalendarEvent>(
        `/calendars/${encodeURIComponent(this.calendarId)}/events`,
        { method: "POST", body: JSON.stringify(this.correlate(event)) },
      );
      return { event: await this.ensureCorrelation(created), created: true };
    } catch (error) {
      if (Number((error as { status?: number }).status) !== 409) throw error;
      return { event: await this.ensureCorrelation(await this.getEvent(event.id)), created: false };
    }
  }

  async upsertEvent(event: CalendarEvent, existingId?: string): Promise<CalendarEvent> {
    if (existingId) return this.patchEventIfUnchanged(event, existingId);
    const path = `/calendars/${encodeURIComponent(this.calendarId)}/events`;
    const correlated = this.correlate(event);
    const result = await this.request<CalendarEvent>(path, { method: "POST", body: JSON.stringify(correlated) });
    return this.ensureCorrelation(result);
  }

  private async patchEventIfUnchanged(event: CalendarEvent, eventId: string, expectedEtag?: string): Promise<CalendarEvent> {
    if (!eventId) throw new Error("Calendar update requires an exact event ID");
    const current = await this.getEvent(eventId);
    if (expectedEtag && current.etag !== expectedEtag) {
      throw Object.assign(new Error("Calendar event changed since it was read"), { status: 412 });
    }
    if (!current.etag) throw new Error("Calendar update readback has no ETag");
    if (current.status === "cancelled") throw Object.assign(new Error("Cannot update a cancelled Calendar event"), { status: 410 });

    const currentExtended = current.extendedProperties || {};
    const incomingExtended = event.extendedProperties || {};
    const currentShared = currentExtended.shared || {};
    const desired = this.correlate({ ...event, id: eventId });
    const incomingShared = desired.extendedProperties?.shared || {};
    const shared: Record<string, string | null> = { ...currentShared, ...incomingShared };
    if (Array.isArray(event.recurrence) && event.recurrence.length === 0 && current.recurrence?.length) {
      for (const property of recurrenceCorrelationKeys) {
        if (currentShared[property] !== undefined) shared[property] = null;
        else delete shared[property];
      }
    }
    // The provider IDs are sufficient correlation. Remove the old static
    // source marker when touching a known managed event.
    if (incomingShared.taskId) {
      for (const key of ["syncSource", "syncRecurrenceOwner", "syncCalendarNative"]) {
        if (currentShared[key] !== undefined) shared[key] = null;
        else delete shared[key];
      }
    }
    const extendedProperties = {
      ...currentExtended,
      ...incomingExtended,
      shared,
    };
    const body: Record<string, unknown> = { extendedProperties };
    for (const field of ["summary", "description", "start", "end", "recurrence"] as const) {
      if (event[field] !== undefined) body[field] = event[field];
    }
    // Google PATCH merges nested objects: omitting the old date/dateTime
    // leaves both representations in place after an all-day/timed conversion.
    // Explicitly clear only the obsolete field when the representation changes.
    // A multi-day all-day span is Calendar-owned duration (#117). Do not let
    // an inferred timed projection collapse it to a short default appointment.
    if (current.start?.date && !current.start.dateTime && current.end?.date
      && event.start?.dateTime && !event.start.date && event.end?.dateTime && !event.end.date) {
      const oldDuration = Date.parse(current.end.date) - Date.parse(current.start.date);
      const newDuration = Date.parse(event.end.dateTime) - Date.parse(event.start.dateTime);
      if (oldDuration > 86_400_000 && (!Number.isFinite(newDuration) || newDuration < oldDuration))
        throw new CalendarDurationConflictError();
    }
    for (const boundary of ["start", "end"] as const) {
      const before = current[boundary];
      const after = event[boundary];
      if (!before || !after) continue;
      if (before.date && !before.dateTime && after.dateTime && !after.date)
        body[boundary] = { ...after, date: null };
      else if (before.dateTime && !before.date && after.date && !after.dateTime)
        body[boundary] = { ...after, dateTime: null };
    }
    return this.request<CalendarEvent>(
      `/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(eventId)}`,
      { method: "PATCH", headers: { "If-Match": current.etag }, body: JSON.stringify(body) },
    );
  }

  /** Retry creation only for a deterministic event ID owned by this repair. */
  /** Patch only metadata on one exact Calendar resource, preserving its schedule and recurrence. */
  async patchEventMetadataIfUnchanged(
    eventId: string,
    etag: string,
    metadata: { summary?: string; description?: string },
  ): Promise<CalendarEvent> {
    if (!eventId || !etag || !Object.keys(metadata).length) throw new Error("Calendar metadata update requires an exact event ID and ETag");
    return this.request(
      `/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(eventId)}`,
      { method: "PATCH", headers: { "If-Match": etag }, body: JSON.stringify(metadata) },
    );
  }

  async createRepairEventOnce(event: CalendarEvent, operationId: string): Promise<CalendarEvent> {
    if (!event.id || !operationId) throw new Error("Repair creation requires a deterministic event ID and operation ID");
    const desired = { ...event, extendedProperties: { ...event.extendedProperties, shared: { ...event.extendedProperties?.shared, syncRepairId: operationId } } };
    try { return await this.upsertEvent(desired); }
    catch (error) {
      if (Number((error as {status?: number}).status) !== 409) throw error;
      const existing = await this.getEvent(event.id);
      if (existing.extendedProperties?.shared?.syncRepairId !== operationId || existing.status === "cancelled") throw new Error("Deterministic repair event ID is owned by another object");
      return existing;
    }
  }

  /**
   * Manual resolution must never fall back to POST or resurrect a deleted
   * event. If it changes after approval, the If-Match update fails.
   */
  async upsertEventIfUnchanged(event: CalendarEvent, existingId: string, etag: string): Promise<CalendarEvent> {
    if (!existingId || !etag) throw new Error("Manual Calendar update requires existing event ID and ETag");
    return this.patchEventIfUnchanged(event, existingId, etag);
  }

  /** Patch only shared identity keys on one exact event or recurring instance. */
  async updateSharedEventPropertiesIfUnchanged(
    eventId: string,
    etag: string,
    shared: Record<string, string | null>,
  ): Promise<CalendarEvent> {
    if (!eventId || !etag || !Object.keys(shared).length) throw new Error("Manual Calendar metadata update requires an exact event ID, ETag, and properties");
    const current = await this.getEvent(eventId);
    if (current.etag !== etag) throw Object.assign(new Error("Calendar event changed before correlation metadata update"), { status: 412 });
    const merged = { ...(current.extendedProperties?.shared || {}) } as Record<string, string | null>;
    for (const [key, value] of Object.entries(shared)) {
      // Calendar PATCH merges extended properties; omission does not delete.
      // Send explicit null for a requested removal, as required by Google.
      merged[key] = value;
    }
    return this.request(
      `/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(eventId)}`,
      {
        method: "PATCH",
        headers: { "If-Match": etag },
        // Some all-day recurring masters fail Google validation when only
        // extendedProperties are patched. Include the exact freshly-read
        // boundaries so the conditional write keeps the resource valid.
        body: JSON.stringify({
          ...(current.start ? { start: current.start } : {}),
          ...(current.end ? { end: current.end } : {}),
          extendedProperties: { shared: merged },
        }),
      },
    );
  }

  async deleteEvent(eventId: string, etag?: string): Promise<void> {
    if (etag) return this.deleteEventIfUnchanged(eventId, etag);
    const current = await this.getEvent(eventId);
    if (current.id !== eventId || !current.etag) throw new Error("Calendar deletion readback did not confirm the exact event and ETag");
    await this.deleteEventIfUnchanged(eventId, current.etag);
  }

  /** Delete only the exact Calendar version approved by a repair preview. */
  async deleteEventIfUnchanged(eventId: string, etag: string): Promise<void> {
    if (!eventId || !etag) throw new Error("Manual Calendar deletion requires an exact event ID and ETag");
    await this.request<void>(`/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(eventId)}`, {
      method: "DELETE", headers: { "If-Match": etag },
    });
  }

  async watch(channelId: string, address: string, token: string): Promise<{ resourceId: string; expiration: string }> {
    return this.request(`/calendars/${encodeURIComponent(this.calendarId)}/events/watch`, {
      method: "POST",
      body: JSON.stringify({ id: channelId, type: "web_hook", address, token }),
    });
  }

  async stopWatch(channelId: string, resourceId: string): Promise<void> {
    await this.request<void>("/channels/stop", {
      method: "POST",
      body: JSON.stringify({ id: channelId, resourceId }),
    });
  }
}

export class Todoist {
  private readonly projectCommentCache = new Map<string, TodoistCommentRecord[]>();
  private readonly pacingKey: string;

  constructor(private readonly token: string,private readonly requestOptions:ProviderRequestOptions={}) {
    this.pacingKey=todoistAccountIdentity(token);
    const interval=this.requestOptions.minRequestIntervalMs||0;
    if(!Number.isSafeInteger(interval)||interval<0)throw new Error("Invalid Todoist request interval");
    if(interval>0) {
      const current=todoistRequestPacing.get(this.pacingKey)||{nextAt:0,intervalMs:0};
      current.intervalMs=Math.max(current.intervalMs,interval);
      todoistRequestPacing.set(this.pacingKey,current);
    }
  }

  private async assertNotCooling(): Promise<void> {
    const local = todoistCooldownUntil.get(this.pacingKey) || 0;
    const store = todoistCooldownStore.getStore();
    const durable = local > Date.now() ? 0 : (await store?.getTodoistCooldown(this.pacingKey)) || 0;
    const until = Math.max(local, durable, todoistCooldownUntil.get(this.pacingKey) || 0);
    if (until > Date.now()) {
      todoistCooldownUntil.set(this.pacingKey, until);
      throw Object.assign(new Error("Todoist account is in a shared rate-limit cooldown"), {
        status: 429, retryAfterMs: until - Date.now(), body: '{"error_tag":"LIMITS_REACHED"}',
        provider: "todoist", todoistAccountIdentity: this.pacingKey, code: "todoist_account_cooldown",
      });
    }
  }

  private async recordRateLimit(error: unknown, requestSent: boolean): Promise<number | undefined> {
    const rateError = error as { retryAfterMs?: number; provider?: string; todoistAccountIdentity?: string; code?: string };
    rateError.provider = "todoist";
    rateError.todoistAccountIdentity = this.pacingKey;
    const store = todoistCooldownStore.getStore();
    const hint = Number(rateError.retryAfterMs);
    const delay = Number.isFinite(hint) && hint > 0 ? Math.ceil(hint) : store && requestSent ? 30_000 : 0;
    if (requestSent && delay > 0) {
      const until = Math.max(todoistCooldownUntil.get(this.pacingKey) || 0, Date.now() + delay);
      todoistCooldownUntil.set(this.pacingKey, until);
      if (store) {
        rateError.retryAfterMs = until - Date.now();
        rateError.code = "todoist_account_cooldown";
        // Persist at the failing credential's boundary before returning to
        // the worker. A persistence failure is visible and must not retry HTTP.
        try { await store.extendTodoistCooldown(this.pacingKey, until); }
        catch (cause) {
          logEvent("todoist_shared_cooldown_persist_failed", { accountId: this.pacingKey.slice(0, 16),
            errorName: cause instanceof Error ? cause.name : "unknown" });
          // Keep the original rate-limit evidence for FIFO deferral.
        }
      }
    }
    return todoistCooldownUntil.get(this.pacingKey);
  }

  private async paceRequest(): Promise<void> {
    await this.assertNotCooling();
    const pacing=todoistRequestPacing.get(this.pacingKey);
    if(!pacing||pacing.intervalMs<=0)return;
    const now = Date.now();
    const startsAt = Math.max(now, pacing.nextAt);
    pacing.nextAt = startsAt + pacing.intervalMs;
    const delay = startsAt - now;
    if (delay > 0) {
      await abortableDelay(delay,this.requestOptions.signal);
      // A different worker can receive 429 while this caller is waiting.
      await this.assertNotCooling();
    }
  }

  private observeRequest(path: string, method: string, retryCount: number, status: number, requestSent: boolean): void {
    const endpointClass = path === "/sync" ? "sync"
      : path.startsWith("/tasks") ? "tasks"
      : path.startsWith("/projects") ? "projects"
      : path.startsWith("/") && path.includes("comments") || path.startsWith("?") ? "comments"
      : "other";
    const profile = profileForTodoistProject(todoistProjectForToken(this.token));
    logEvent("todoist_provider_request", {
      profile: profile || "unknown",
      accountId: this.pacingKey.slice(0, 16),
      endpointClass,
      operation: method.toUpperCase() === "GET" ? "read" : "write",
      retryCount,
      httpStatus: status,
      rateLimited: status === 429,
      requestSent,
    });
  }

  private async request<T>(path: string, init: RequestInit = {}, comments = false): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.token}`);
    if (init.body) headers.set("content-type", "application/json");
    const url = `${comments ? TODOIST_COMMENTS_ROOT : TODOIST_ROOT}${path}`;
    const readOnly = (init.method || "GET").toUpperCase() === "GET";
    const readRetries = this.requestOptions.readRetries ?? 2;
    const rateLimitRetries = this.requestOptions.rateLimitRetries ?? 2;
    const maxRetryDelayMs = this.requestOptions.maxRetryDelayMs ?? 30_000;
    for (let attempt = 0; ; attempt += 1) {
      let observedCooldown: number | undefined;
      let requestSent = false;
      let httpStatus = 0;
      try {
        await this.paceRequest();
        const response = await fetchProvider(url, { ...init, headers },this.requestOptions);
        requestSent = true;
        httpStatus = response.status;
        this.observeRequest(path, init.method || "GET", attempt, httpStatus, requestSent);
        const result = await responseJson<T>(response);
        if (!readOnly && path.startsWith("/tasks")) this.invalidateScopedTaskInventories();
        return result;
      } catch (error) {
        if (!requestSent) this.observeRequest(path, init.method || "GET", attempt,
          Number((error as { status?: number }).status) || httpStatus, false);
        const name=(error as {name?:string})?.name;
        const status = Number((error as { status?: number }).status);
        // An absent status (including a lost response or JSON parse failure) is
        // not a confirmed rejection. Never reuse evidence across uncertain writes.
        if (!readOnly && (!Number.isFinite(status) || status === 0 || status === 408 || status >= 500)) {
          if (comments) this.invalidateScopedCommentInventories();
          else if (path.startsWith("/tasks")) this.invalidateScopedTaskInventories();
        }
        if(name==="AbortError"||name==="TimeoutError")throw error;
        if (status === 429) {
          observedCooldown = await this.recordRateLimit(error, requestSent);
          if (todoistCooldownStore.getStore()) throw error;
        }
        const transient = !status || status === 408 || status === 429 || status >= 500;
        const retryLimit = status === 429 ? rateLimitRetries : readOnly ? readRetries : 0;
        if (!transient || attempt >= retryLimit || (!readOnly && status !== 429)) throw error;
        const delay = waitForRetry(error, attempt, maxRetryDelayMs,
          this.requestOptions.honorFullRetryAfter===true,this.requestOptions.signal);
        if (!delay) throw error;
        await delay;
        if (this.requestOptions.honorFullRetryAfter === true && observedCooldown
          && todoistCooldownUntil.get(this.pacingKey) === observedCooldown)
          todoistCooldownUntil.delete(this.pacingKey);
      }
    }
  }

  private async syncRequest<T>(body: URLSearchParams, maxResponseBytes?: number): Promise<T> {
    const headers = new Headers({ authorization: `Bearer ${this.token}` });
    headers.set("content-type", "application/x-www-form-urlencoded");
    const requestBody = body.toString();
    const readOnly = body.has("resource_types") && !body.has("commands");
    const retryLimit = this.requestOptions.rateLimitRetries ?? 2;
    for (let attempt = 0; ; attempt++) {
      let observedCooldown: number | undefined;
      let requestSent = false;
      let httpStatus = 0;
      try {
        await this.paceRequest();
        const response = await fetchProvider(`${TODOIST_ROOT}/sync`, {
          method: "POST", headers, body: requestBody,
        }, this.requestOptions);
        requestSent = true;
        httpStatus = response.status;
        this.observeRequest("/sync", readOnly ? "GET" : "POST", attempt, httpStatus, requestSent);
        if (maxResponseBytes === undefined || !response.ok) return await responseJson<T>(response);
        return await boundedResponseJson<T>(response, maxResponseBytes);
      } catch (error) {
        if (!requestSent) this.observeRequest("/sync", readOnly ? "GET" : "POST", attempt,
          Number((error as { status?: number }).status) || httpStatus, false);
        if (Number((error as { status?: number }).status) === 429) {
          observedCooldown = await this.recordRateLimit(error, requestSent);
          if (todoistCooldownStore.getStore()) throw error;
        }
        const name = (error as { name?: string })?.name;
        const status = Number((error as { status?: number }).status);
        if (!readOnly && (!Number.isFinite(status) || status === 0 || status === 408 || status >= 500)) {
          this.invalidateScopedTaskInventories();
          this.invalidateScopedCommentInventories();
        }
        if (name === "AbortError" || name === "TimeoutError") throw error;
        const transient = !status || status === 408 || status === 429 || status >= 500;
        const limit = status === 429 ? retryLimit : readOnly ? (this.requestOptions.readRetries ?? 2) : 0;
        if (!transient || attempt >= limit || (!readOnly && status !== 429)) throw error;
        const delay = waitForRetry(error, attempt, this.requestOptions.maxRetryDelayMs ?? 30_000,
          this.requestOptions.honorFullRetryAfter === true, this.requestOptions.signal);
        if (!delay) throw error;
        await delay;
        if (this.requestOptions.honorFullRetryAfter === true && observedCooldown
          && todoistCooldownUntil.get(this.pacingKey) === observedCooldown)
          todoistCooldownUntil.delete(this.pacingKey);
      }
    }
  }

  private async updateScopedComment(comment: TodoistCommentRecord, deleted = false): Promise<void> {
    const scope = todoistInventoryScope.getStore();
    if (!scope) return;
    const prefix = `${this.pacingKey}:`;
    for (const key of scope.mappingIndexes.keys()) if (key.startsWith(prefix)) scope.mappingIndexes.delete(key);
    for (const [key, pending] of scope.comments) {
      if (!key.startsWith(prefix)) continue;
      const comments = await pending;
      const index = comments.findIndex(entry => entry.id === comment.id);
      if (deleted) {
        if (index >= 0) comments.splice(index, 1);
      } else if (index >= 0) comments[index] = { ...comments[index], ...comment };
      else if (comment.project_id && key === `${prefix}${comment.project_id}`)
        comments.push({ ...comment });
      scope.comments.set(key, Promise.resolve(comments));
    }
  }

  private async syncCommand(type: string, args: Record<string, unknown>, commandUuid: string = randomUUID()): Promise<void> {
    const body = new URLSearchParams({
      commands: JSON.stringify([{ type, uuid: commandUuid, args }]),
    });
    const result = await this.syncRequest<{ sync_status?: Record<string, unknown> }>(body);
    const status = result.sync_status?.[commandUuid];
    if (status !== "ok") {
      // Missing/malformed command status cannot establish whether a write applied.
      this.invalidateScopedTaskInventories();
      this.invalidateScopedCommentInventories();
      throw new Error(`Todoist sync command ${type} failed: ${JSON.stringify(status)}`);
    }
    if (type.startsWith("item_")) this.invalidateScopedTaskInventories();
  }

  private invalidateScopedTaskInventories(): void {
    const scope = todoistInventoryScope.getStore();
    if (!scope) return;
    const prefix = `${this.pacingKey}:`;
    for (const key of scope.tasks.keys()) if (key.startsWith(prefix)) scope.tasks.delete(key);
    for (const key of scope.exactTasks.keys()) if (key.startsWith(prefix)) scope.exactTasks.delete(key);
    scope.snapshots.delete(this.pacingKey);
  }

  private invalidateScopedCommentInventories(): void {
    this.projectCommentCache.clear();
    const scope = todoistInventoryScope.getStore();
    if (!scope) return;
    const prefix = `${this.pacingKey}:`;
    for (const key of scope.comments.keys()) if (key.startsWith(prefix)) scope.comments.delete(key);
    for (const key of scope.mappingIndexes.keys()) if (key.startsWith(prefix)) scope.mappingIndexes.delete(key);
    scope.snapshots.delete(this.pacingKey);
  }

  /** Read only the configured account timezone. Never retain or log the user resource. */
  async getTimeZone(): Promise<string> {
    const scope = todoistInventoryScope.getStore();
    const cached = scope?.timeZones.get(this.pacingKey);
    if (cached) return cached;
    const snapshot = scope?.snapshots.get(this.pacingKey);
    const loading = snapshot
      ? snapshot.then(value => value?.timeZone || this.readTimeZone())
      : this.readTimeZone();
    scope?.timeZones.set(this.pacingKey, loading);
    return loading;
  }

  private async readTimeZone(): Promise<string> {
    const body = new URLSearchParams({ sync_token: "*", resource_types: JSON.stringify(["user"]) });
    const result = await this.syncRequest<{ user?: { timezone?: string; tz_info?: { timezone?: string } } }>(body);
    const timeZone = result?.user?.tz_info?.timezone || result?.user?.timezone;
    if (!timeZone) throw new Error("Todoist account timezone is missing");
    try { new Intl.DateTimeFormat("en-GB", { timeZone }); }
    catch { throw new Error("Todoist account timezone is invalid"); }
    return timeZone;
  }

  async listTasks(projectId = todoistProjectForToken(this.token)): Promise<TodoistTask[]> {
    const scope = todoistInventoryScope.getStore();
    if (!scope) return this.readTasks(projectId);
    const scopeKey = `${this.pacingKey}:${projectId || "*"}`;
    let pending = scope.tasks.get(scopeKey);
    if (!pending) {
      pending = (async () => {
        const snapshot = await this.operationSnapshot();
        if (snapshot && (!projectId || snapshot.projectIds.includes(projectId)))
          return snapshot.tasks.filter(task => !projectId || task.project_id === projectId);
        return this.readTasks(projectId);
      })();
      scope.tasks.set(scopeKey, pending);
    }
    return (await pending).map(task => structuredClone(task));
  }

  async getProject(projectId: string): Promise<{ id: string; name: string }> {
    if (typeof projectId !== "string" || !projectId) throw new Error("Todoist project read requires an exact project ID");
    const project = await this.request<{ id?: unknown; name?: unknown }>(`/projects/${encodeURIComponent(projectId)}`);
    if (project.id !== projectId || typeof project.name !== "string" || !project.name.trim()) {
      throw new Error("Todoist project readback did not match the exact configured project");
    }
    return { id: project.id, name: project.name };
  }

  /** Paginate the complete active-task collection for a read-only identity audit. */
  async listAllTasksForErasureAudit(): Promise<TodoistTask[]> {
    return this.readTasks(undefined);
  }

  /** Complete active-task and project inventory without requesting task notes. */
  async listTodoistInventorySnapshot(): Promise<{
    tasks:TodoistTask[];
    projectIds:string[];fullSyncDateUtc:string;timeZone?:string;
  }> {
    // The Sync notes resource includes individual task comments. Request only
    // task/project/user data; project comments have their own REST inventory.
    const body=new URLSearchParams({sync_token:"*",resource_types:JSON.stringify(["items","projects","user"])});
    const snapshot=await this.syncRequest<{full_sync?:unknown;projects?:unknown;items?:unknown;
      user?:{timezone?:unknown;tz_info?:{timezone?:unknown}};sync_token?:unknown;full_sync_date_utc?:unknown}>(body,MAX_TODOIST_INVENTORY_RESPONSE_BYTES);
    if(snapshot.full_sync!==true||typeof snapshot.sync_token!=="string"||!snapshot.sync_token
      ||!Array.isArray(snapshot.items)||!Array.isArray(snapshot.projects)
      ||typeof snapshot.full_sync_date_utc!=="string"
      ||!Number.isFinite(Date.parse(snapshot.full_sync_date_utc)))
      throw new Error("Todoist task inventory full sync was incomplete");
    const tasks=new Map<string,TodoistTask>();
    for(const value of snapshot.items) {
      if(!value||typeof value!=="object")throw new Error("Todoist task full sync returned an invalid item");
      const task=value as TodoistTask;
      if(typeof task.id!=="string"||!task.id)
        throw new Error("Todoist task full sync returned an unidentified item");
      const previous=tasks.get(task.id);
      if(previous&&JSON.stringify(previous)!==JSON.stringify(task))
        throw new Error("Todoist task changed within its full sync snapshot");
      tasks.set(task.id,task);
      if(tasks.size>100000)throw new Error("Todoist task full sync exceeded the audit result limit");
    }
    const projectIds=new Set<string>();
    for(const value of snapshot.projects) {
      if(!value||typeof value!=="object"||typeof (value as {id?:unknown}).id!=="string"
        ||!(value as {id:string}).id)
        throw new Error("Todoist project full sync returned an unidentified project");
      projectIds.add((value as {id:string}).id);
      if(projectIds.size>MAX_ERASURE_AUDIT_PROJECTS)
        throw new Error("Todoist project full sync exceeded the audit project limit");
    }
    if ([...tasks.values()].some(task => typeof task.project_id !== "string" || !projectIds.has(task.project_id)))
      throw new Error("Todoist task full sync omitted exact project scope");
    const rawTimeZone = snapshot.user?.tz_info?.timezone || snapshot.user?.timezone;
    let timeZone: string | undefined;
    if (typeof rawTimeZone === "string") {
      try { new Intl.DateTimeFormat("en-GB", { timeZone: rawTimeZone }); timeZone = rawTimeZone; }
      catch { /* A missing/invalid metadata field uses the exact user read path. */ }
    }
    return {tasks:[...tasks.values()],
      projectIds:[...projectIds],fullSyncDateUtc:snapshot.full_sync_date_utc,...(timeZone?{timeZone}:{})};
  }

  private async readTasks(projectId?:string): Promise<TodoistTask[]> {
    const tasks=new Map<string,TodoistTask>();
    const seenCursors=new Set<string>();
    let cursor:string|undefined;
    for(let pageNumber=0;pageNumber<1000;pageNumber++) {
      const query = new URLSearchParams();
      if (projectId) query.set("project_id", projectId);
      if (cursor) query.set("cursor", cursor);
      const suffix = query.size ? `?${query}` : "";
      const page = await this.request<{ results?: TodoistTask[]; next_cursor?: string }>(`/tasks${suffix}`);
      if(!page||!Array.isArray(page.results))throw new Error("Todoist task inventory returned invalid results");
      for(const task of page.results) {
        if(!task||typeof task.id!=="string"||!task.id)
          throw new Error("Todoist task inventory returned an unidentified task");
        const previous=tasks.get(task.id);
        if(previous&&JSON.stringify(previous)!==JSON.stringify(task))
          throw new Error("Todoist task changed during inventory pagination");
        tasks.set(task.id,task);
        if(tasks.size>100000)throw new Error("Todoist task inventory exceeded the audit result limit");
      }
      const next=page.next_cursor;
      if(next===undefined||next===null||next==="")return [...tasks.values()];
      if(typeof next!=="string"||seenCursors.has(next))
        throw new Error("Todoist task inventory returned a repeated/invalid cursor");
      seenCursors.add(next);cursor=next;
    }
    throw new Error("Todoist task inventory exceeded the page limit");
  }

  private async operationSnapshot(): Promise<Awaited<ReturnType<Todoist["listTodoistInventorySnapshot"]>> | undefined> {
    const scope = todoistInventoryScope.getStore();
    if (!scope) return undefined;
    const pending = scope.snapshots.get(this.pacingKey);
    if (pending) return pending;
    const loading = this.listTodoistInventorySnapshot().then(snapshot => {
      const ageMs = Date.now() - Date.parse(snapshot.fullSyncDateUtc);
      if (ageMs < -60_000 || ageMs > 5 * 60_000)
        return undefined;
      return snapshot;
    }).catch(error => {
      // A known quota cooldown must stop this operation immediately. Other
      // unsupported, inaccessible, incomplete, stale, or oversized snapshots
      // fall back to the complete paginated REST inventories.
      if (Number((error as { status?: number }).status) === 429) throw error;
      return undefined;
    });
    scope.snapshots.set(this.pacingKey, loading);
    return loading;
  }

  /** Default to an independent exact read for mutation and verification callers.
   * Opt in to operation-local evidence only for ordinary comparisons. */
  async getTask(taskId: string, refresh = true): Promise<TodoistTask> {
    const scope = todoistInventoryScope.getStore();
    const key = `${this.pacingKey}:${taskId}`;
    if (!refresh) {
      const pending = scope?.exactTasks.get(key);
      if (pending) return structuredClone(await pending);
    }
    const loading = this.request<TodoistTask & { checked?: unknown }>(`/tasks/${encodeURIComponent(taskId)}`).then(task => {
      if (!task || task.id !== taskId) throw new Error("Todoist task readback did not match the exact task ID");
      // REST v1 calls this field `checked`; the synchronizer's internal model
      // uses `is_completed`. A disagreement is unsafe to interpret as either
      // an active task or a terminal completion.
      if (task.checked !== undefined && typeof task.checked !== "boolean")
        throw new Error("Todoist task readback has an invalid checked field");
      if (typeof task.checked === "boolean" && task.is_completed !== undefined
        && task.is_completed !== task.checked)
        throw new Error("Todoist task readback has conflicting completion fields");
      return typeof task.checked === "boolean" ? { ...task, is_completed: task.checked } : task;
    });
    if (scope) {
      scope.exactTasks.set(key, loading);
      // Only positive evidence and exact HTTP 404 are reusable. Never retain
      // quota, authorization, timeout or transient failures as absence.
      void loading.catch(error => {
        if (Number((error as {status?:number}).status) !== 404
          && scope.exactTasks.get(key) === loading) scope.exactTasks.delete(key);
      });
    }
    return structuredClone(await loading);
  }

  /**
   * Read-only and completely paginated completed-task evidence for #351.
   * GET /tasks/{id} only returns active tasks; a 404 is not proof of completion.
   * The completion window is anchored in independently stored history. A
   * missing/partial/invalid result fails closed in the retirement inspector.
   */
  async findCompletedTaskById(taskId: string, recordedCompletedAt: string): Promise<
    (TodoistTask & { completed_at: string; is_deleted?: boolean }) | undefined
  > {
    const completedAt = Date.parse(recordedCompletedAt);
    if (!Number.isFinite(completedAt)) throw new Error("Completed-task lookup needs a verified completion timestamp");
    const since = new Date(completedAt - 3 * 86400_000).toISOString();
    const until = new Date(completedAt + 3 * 86400_000).toISOString();
    const cursorSet = new Set<string>();
    let cursor: string | undefined;
    let matched: (TodoistTask & { completed_at: string; is_deleted?: boolean }) | undefined;
    for (let page = 0; page < 200; page += 1) {
      const query = new URLSearchParams({ since, until, limit:"200" });
      if (cursor) query.set("cursor",cursor);
      const response = await this.request<{
        items?: Array<TodoistTask & { completed_at: string; is_deleted?: boolean }>;
        next_cursor?: string | null;
      }>("/tasks/completed/by_completion_date?" + query);
      if (!response || !Array.isArray(response.items))
        throw new Error("Todoist completed-task evidence is not a complete page");
      for (const item of response.items) {
        if (!item || typeof item.id !== "string" || !item.id
          || typeof item.completed_at !== "string" || !Number.isFinite(Date.parse(item.completed_at)))
          throw new Error("Todoist completed-task inventory contains an unverified entry");
        if (item.id !== taskId) continue;
        if (matched && JSON.stringify(matched) !== JSON.stringify(item))
          throw new Error("Todoist completed-task evidence changed between pages");
        matched = item;
      }
      const next = response.next_cursor;
      if (next === undefined || next === null || next === "")
        // Membership in the completed-task endpoint is the provider's
        // terminal signal. Normalize it for callers that share the active
        // TodoistTask shape, while keeping the exact completion timestamp.
        return matched ? { ...matched, is_completed: true } : undefined;
      if (typeof next !== "string" || cursorSet.has(next))
        throw new Error("Todoist completed-task inventory repeated an invalid cursor");
      cursorSet.add(next); cursor = next;
    }
    throw new Error("Todoist completed-task inventory exceeded the safe page limit");
  }

  // sourceEventIds is trusted Calendar provenance. A create uses the stable
  // series/master ID as the Sync API command identity so a retry cannot create
  // a second Todoist task for the same Calendar source.
  async upsertTask(task: Omit<TodoistTask, "id">, existingId?: string, sourceEventIds?: readonly string[]): Promise<TodoistTask> {
    if (!existingId && sourceEventIds?.length) {
      const sourceId = sourceEventIds[sourceEventIds.length - 1];
      const projectId = task.project_id || todoistProjectForToken(this.token);
      if (typeof sourceId !== "string" || !sourceId || !projectId)
        throw new Error("Idempotent Todoist task creation requires exact Calendar and project identities");
      const identity = createHash("sha256").update(JSON.stringify([projectId, sourceId])).digest("hex");
      return this.createTaskOnce(task, `calendar-source:${identity}`, sourceEventIds);
    }
    const path = existingId ? `/tasks/${encodeURIComponent(existingId)}` : "/tasks";
    const projectId = todoistProjectForToken(this.token);
    const payload = todoistTaskPayload(existingId ? task : { ...task, ...(task.project_id || !projectId ? {} : { project_id: projectId }) });
    if (existingId) delete payload.project_id;
    return this.request<TodoistTask>(path, { method: "POST", body: JSON.stringify(payload) });
  }

  /** Modify only metadata; including due here could restart Todoist's native recurrence. */
  async updateTaskMetadata(taskId: string, metadata: { content: string; description: string }): Promise<TodoistTask> {
    await this.request(`/tasks/${encodeURIComponent(taskId)}`, {
      method: "POST", body: JSON.stringify(metadata),
    });
    return this.getTask(taskId);
  }

  // Sync command UUIDs are idempotent while Todoist retains successful command
  // records. Deterministic UUIDs and temp_id let retries recover the created ID.
  async createTaskOnce(task: Omit<TodoistTask, "id">, requestKey: string, sourceEventIds?: readonly string[]): Promise<TodoistTask> {
    if (!requestKey) throw new Error("Todoist task creation requires a stable Sync command key");
    const projectId = task.project_id || todoistProjectForToken(this.token);
    if (!projectId) throw new Error("Todoist task creation requires a configured project");
    const commandUuid = stableTodoistCommandUuid(`task-add:${requestKey}`);
    const tempId = stableTodoistCommandUuid(`task-add-temp:${requestKey}`);
    const due = task.due ? {
      ...(task.due.datetime || task.due.date ? { date: task.due.datetime || task.due.date } : {}),
      ...(task.due.timezone ? { timezone: task.due.timezone } : {}),
      ...(task.due.string ? { string: task.due.string } : {}),
      ...(task.due.lang ? { lang: task.due.lang } : {}),
    } : undefined;
    const args = {
      content: task.content,
      description: task.description || "",
      project_id: projectId,
      ...(task.labels ? { labels: task.labels } : {}),
      ...(task.priority !== undefined ? { priority: task.priority } : {}),
      ...(due ? { due } : {}),
    };
    const body = new URLSearchParams({ commands: JSON.stringify([{
      type: "item_add", uuid: commandUuid, temp_id: tempId, args,
    }]) });
    const result = await this.syncRequest<{
      sync_status?: Record<string, unknown>;
      temp_id_mapping?: Record<string, string>;
    }>(body);
    if (result.sync_status?.[commandUuid] !== "ok") {
      this.invalidateScopedTaskInventories();
      this.invalidateScopedCommentInventories();
      throw new Error(`Todoist sync task creation failed: ${JSON.stringify(result.sync_status?.[commandUuid])}`);
    }
    const taskId = result.temp_id_mapping?.[tempId];
    if (typeof taskId !== "string" || !taskId) {
      this.invalidateScopedTaskInventories();
      this.invalidateScopedCommentInventories();
      throw new Error("Todoist sync task creation returned no temporary ID mapping");
    }
    this.invalidateScopedTaskInventories();
    this.invalidateScopedCommentInventories();
    const created = await this.getTask(taskId);
    if (created.id !== taskId || created.project_id !== projectId)
      throw new Error("Todoist sync task creation readback did not match the requested task");
    return created;
  }

  async moveTask(taskId: string, projectId: string): Promise<void> {
    await this.syncCommand("item_move", { id: taskId, project_id: projectId });
  }

  async updateRecurringOccurrence(task: TodoistTask, occurrence: Omit<TodoistTask, "id">): Promise<TodoistTask> {
    const recurrence = task.due;
    const occurrenceDue = occurrence.due;
    const concreteDate = occurrenceDue?.datetime || occurrenceDue?.date;
    if (!recurrence?.is_recurring || !recurrence.string || !concreteDate) {
      throw new Error(`Cannot apply recurring occurrence to Todoist task ${task.id}`);
    }
    const due: Record<string, string> = {
      date: concreteDate,
      string: recurrence.string,
    };
    const timezone = occurrenceDue?.timezone || recurrence.timezone;
    if (timezone) due.timezone = timezone;
    if (recurrence.lang) due.lang = recurrence.lang;
    await this.syncCommand("item_update", {
      id: task.id,
      content: occurrence.content,
      description: occurrence.description || "",
      due,
    });
    return this.getTask(task.id);
  }

  /**
   * Complete the exact live task through Todoist's completion command. The
   * expected due and deterministic command UUID make a lost acknowledgement
   * safe to retry without completing the next recurring occurrence.
   */
  async completeTask(taskId: string, expectedDue: string): Promise<"completed" | "already_completed" | "stale"> {
    if (typeof taskId !== "string" || !taskId) throw new Error("Todoist completion requires an exact task ID");
    if (typeof expectedDue !== "string" || !expectedDue) throw new Error("Todoist completion requires the exact expected due");
    const current = await this.getTask(taskId);
    if (current.id !== taskId) throw new Error("Todoist completion readback returned a different task ID");
    if (current.is_deleted || current.is_completed || current.completed_at) return "already_completed";
    if (current.due?.date !== expectedDue && current.due?.datetime !== expectedDue) return "stale";
    const commandUuid = createHash("sha256").update(`todoist-complete:${taskId}:${expectedDue}`).digest("hex");
    const uuid = `${commandUuid.slice(0,8)}-${commandUuid.slice(8,12)}-${commandUuid.slice(12,16)}-${commandUuid.slice(16,20)}-${commandUuid.slice(20,32)}`;
    await this.syncCommand("item_close", { id: taskId }, uuid);
    return "completed";
  }

  /** Reopen an exact completed task. Used by disposable acceptance fixtures to
   * verify that Todoist uncompletion does not require Calendar progress writes. */
  async reopenTask(taskId: string): Promise<void> {
    if (typeof taskId !== "string" || !taskId) throw new Error("Todoist reopen requires an exact task ID");
    await this.request<void>(`/tasks/${encodeURIComponent(taskId)}/reopen`, { method: "POST" });
  }

  async deleteTask(taskId: string): Promise<void> {
    const projectId = todoistProjectForToken(this.token);
    if (projectId) {
      const current = await this.getTask(taskId);
      if (current.project_id && current.project_id !== projectId) {
        const error = new Error(`Todoist task ${taskId} moved out of the Calendar-backed project`) as Error & { status: number };
        error.status = 404;
        throw error;
      }
    }
    await this.request<void>(`/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" });
  }

  async listProjectComments(projectId: string, refresh = false): Promise<TodoistCommentRecord[]> {
    const scope = todoistInventoryScope.getStore();
    const scopeKey = `${this.pacingKey}:${projectId}`;
    const scoped = scope?.comments.get(scopeKey);
    if (scoped && !refresh) return (await scoped).map(comment => ({ ...comment }));
    // Never fall back to a previous operation's local cache in a scoped read.
    const cached = this.projectCommentCache.get(projectId);
    if (!scope && cached && !refresh) return cached.slice();
    if (refresh) scope?.mappingIndexes.delete(scopeKey);
    const loading = (async () => {
      return listTodoistCommentPages(async cursor=>{
        const query = new URLSearchParams({ project_id: projectId });
        if (cursor) query.set("cursor", cursor);
        return this.request<{ results?: TodoistCommentRecord[]; next_cursor?: string }>(`?${query}`, {}, true);
      },"project");
    })();
    if (scope) scope.comments.set(scopeKey, loading);
    try {
      const comments = await loading;
      this.projectCommentCache.set(projectId, comments.slice());
      return comments.map(comment => ({ ...comment }));
    } catch (error) {
      if (scope?.comments.get(scopeKey) === loading) scope.comments.delete(scopeKey);
      throw error;
    }
  }

  async getProjectMappingIndex(projectId: string): Promise<ReturnType<typeof buildProjectMappingIndex>> {
    const scope = todoistInventoryScope.getStore();
    const key = `${this.pacingKey}:${projectId}`;
    const pending = scope?.mappingIndexes.get(key);
    if (pending) return pending;
    const loading = this.listProjectComments(projectId).then(buildProjectMappingIndex);
    scope?.mappingIndexes.set(key, loading);
    void loading.catch(() => {
      if (scope?.mappingIndexes.get(key) === loading) scope.mappingIndexes.delete(key);
    });
    return loading;
  }

  /**
   * Read project comments across the complete accessible project inventory,
   * including archived personal and workspace projects. Todoist's comments
   * endpoint requires exactly one project_id or task_id, so querying only the
   * configured sync project would miss provenance left after a project move.
   * Inaccessible archived workspace inventories fail closed.
   */
  async listAllProjectCommentsForErasureAudit():Promise<TodoistProjectCommentAudit> {
    const projects=new Map<string,number|null|undefined>();
    const addProject=(value:unknown,workspaceId?:number)=>{
      if(!value||typeof value!=="object")throw new Error("Todoist project audit returned an invalid project");
      const project=value as {id?:unknown;workspace_id?:unknown};
      if(typeof project.id!=="string"||!project.id)
        throw new Error("Todoist project audit returned a project without an ID");
      if(workspaceId!==undefined&&project.workspace_id!==undefined&&project.workspace_id!==workspaceId)
        throw new Error("Todoist archived project disagrees with its workspace inventory");
      const owner=workspaceId??(typeof project.workspace_id==="number"?project.workspace_id:
        project.workspace_id===null?null:undefined);
      const previous=projects.get(project.id);
      if(projects.has(project.id)&&previous!==undefined&&owner!==undefined&&previous!==owner)
        throw new Error("Todoist project audit found conflicting workspace ownership");
      if(!projects.has(project.id)||previous===undefined)projects.set(project.id,owner);
      if(projects.size>MAX_ERASURE_AUDIT_PROJECTS)
        throw new Error("Todoist project audit exceeded its bounded project inventory");
    };
    const readPages=async(path:string,resultKey:"results"|"workspace_projects",workspaceId?:number)=>{
      const seenCursors=new Set<string>();let cursor:string|undefined;
      for(let pageNumber=0;pageNumber<1000;pageNumber++) {
        const query=new URLSearchParams({limit:"200"});
        if(cursor)query.set("cursor",cursor);
        const page=await this.request<Record<string,unknown>>(`${path}?${query}`);
        const items=page?.[resultKey];
        if(!Array.isArray(items))throw new Error("Todoist project audit returned an invalid page");
        for(const project of items) {
          addProject(project,workspaceId);
        }
        const next=page.next_cursor;
        if(next===undefined||next===null||next==="")return;
        if(typeof next!=="string"||seenCursors.has(next))
          throw new Error("Todoist project audit returned a repeated/invalid cursor");
        seenCursors.add(next);cursor=next;
      }
      throw new Error("Todoist project audit exceeded its page limit");
    };

    await readPages("/projects","results");
    await readPages("/projects/archived","results");
    const workspaces=await this.request<unknown>("/workspaces");
    if(!Array.isArray(workspaces))throw new Error("Todoist workspace audit returned an invalid inventory");
    const workspaceIds=new Set<number>();
    for(const workspace of workspaces) {
      if(!workspace||typeof workspace!=="object"
        ||!Number.isSafeInteger((workspace as {id?:unknown}).id)
        ||Number((workspace as {id:number}).id)<=0)
        throw new Error("Todoist workspace audit returned an invalid workspace ID");
      workspaceIds.add(Number((workspace as {id:number}).id));
    }
    for(const workspaceId of workspaceIds)
      await readPages(`/workspaces/${workspaceId}/projects/archived`,"workspace_projects",workspaceId);

    const comments=new Map<string,TodoistCommentRecord>();
    let complete=true,unavailableProjectCommentCount=0;
    for(const projectId of projects.keys()) {
      let projectComments:TodoistCommentRecord[];
      try {projectComments=await this.listProjectComments(projectId,true);}
      catch(error) {
        if(Number((error as {status?:unknown})?.status)!==404)throw error;
        complete=false;unavailableProjectCommentCount++;
        continue;
      }
      for(const comment of projectComments) {
        if(comment.task_id || comment.is_deleted) continue;
        if(comment.project_id!==undefined&&comment.project_id!==projectId)
          throw new Error("Todoist project comment audit returned a comment for another project");
        const normalized={...comment,project_id:projectId};
        const previous=comments.get(comment.id);
        if(previous&&JSON.stringify(previous)!==JSON.stringify(normalized))
          throw new Error("Todoist project comment changed across project inventories");
        comments.set(comment.id,normalized);
        if(comments.size>MAX_ERASURE_AUDIT_COMMENTS)
          throw new Error("Todoist project comment audit exceeded its bounded result limit");
      }
    }
    return {
      projects:[...projects].map(([id,workspaceId])=>({id,...(typeof workspaceId==="number"?{workspaceId}:{})}))
        .sort((left,right)=>left.id.localeCompare(right.id)),
      comments:[...comments.values()],
      complete,unavailableProjectCommentCount,
    };
  }

  async createProjectComment(projectId: string, content: string): Promise<TodoistCommentRecord> {
    const comment = await this.request<TodoistCommentRecord>("", {
      method: "POST",
      body: JSON.stringify({ project_id: projectId, content }),
    }, true);
    const cached = this.projectCommentCache.get(projectId);
    if (cached) cached.push({ ...comment, project_id: projectId, content });
    await this.updateScopedComment({ ...comment, project_id: projectId, content });
    return comment;
  }

  async updateComment(commentId: string, content: string): Promise<TodoistCommentRecord> {
    const comment = await this.request<TodoistCommentRecord>(`/${encodeURIComponent(commentId)}`, {
      method: "POST",
      body: JSON.stringify({ content }),
    }, true);
    for (const comments of this.projectCommentCache.values()) {
      const index = comments.findIndex((entry) => entry.id === commentId);
      if (index >= 0) comments[index] = { ...comments[index], ...comment, content };
    }
    await this.updateScopedComment({ ...comment, content });
    return comment;
  }

  async upsertProjectComment(projectId: string, content: string, existingId?: string): Promise<TodoistCommentRecord> {
    if (existingId) {
      try {
        return await this.updateComment(existingId, content);
      } catch (error) {
        const providerError = error as { status?: number; body?: string };
        if (![400, 404].includes(Number(providerError.status)) || (providerError.status === 400 && !providerError.body?.includes("Comment is not yours"))) throw error;
      }
    }
    return this.createProjectComment(projectId, content);
  }

  private legacyCommentFields(content: string): { eventId: string; calendarUrl?: string } {
    const eventId = content.match(/(?:^|\n)calendarEventId=([^\n\r]+)/)?.[1]?.trim();
    const calendarUrl = content.match(/(?:^|\n)calendarUrl=([^\n\r]*)/)?.[1]?.trim();
    if (!eventId) throw new Error("Mapping comment content is missing calendarEventId");
    return { eventId, ...(calendarUrl ? { calendarUrl } : {}) };
  }

  /**
   * Compatibility surface used by existing synchronizer paths. Despite the
   * historical name this writes only project comments.
   */
  async upsertComment(taskId: string, content: string, existingId?: string, mappingDetails?: Mapping, migrateFromEventId?: string, observedMapping?: Mapping): Promise<{ id: string }> {
    const projectId = todoistProjectForToken(this.token);
    const profile = profileForTodoistProject(projectId);
    if (!projectId || !profile) throw new Error("Todoist mapping project is not configured for this token");
    const { eventId, calendarUrl } = this.legacyCommentFields(content);
    const comments = await this.listProjectComments(projectId);
    const index = buildProjectMappingIndex(comments);
    let existing = findProjectMappingComment(index, { taskId, eventId, projectCommentId: existingId });
    if (!existing && migrateFromEventId) {
      // An approved series split replaces the mapping identity. Updating the
      // same versioned project comment avoids leaving an old-master mapping
      // breadcrumb that would later be discovered as a competing owner.
      const oldCandidates = (index.byTaskId.get(taskId) || []).filter((item) =>
        item.payload.eventId === migrateFromEventId
        && item.payload.profile === profile
        && item.payload.projectId === projectId);
      if (oldCandidates.length > 1 || oldCandidates.some((item) =>
        item.payload.seriesId && item.payload.seriesId !== item.payload.taskId
        || item.payload.completedThroughOriginalStart
        || item.payload.calendarProgressVersion)) {
        throw new Error("Cannot migrate conflicting or completed historical project mapping comment");
      }
      existing = oldCandidates[0];
    }
    if (observedMapping?.projectCommentId && observedMapping.mappingRevision !== undefined
      && (observedMapping.syncedTitle !== undefined || observedMapping.syncedDescription !== undefined)
      && (!existing || existing.comment.id !== observedMapping.projectCommentId
        || existing.payload.mappingRevision !== observedMapping.mappingRevision))
      throw new Error("Observed project mapping revision or identity changed before metadata migration");
    const revision = Math.max(0, existing?.payload.mappingRevision || 0) + 1;
    const baseMapping: Mapping = {
      ...(mappingDetails || {}),
      profile,
      calendarId: profiles[profile].calendarId,
      projectId,
      taskId,
      eventId,
      mappingRevision: revision,
      updatedAt: new Date().toISOString(),
    };
    const mapping = existing && !mappingDetails ? recoverMappingFromProjectComment(baseMapping, existing) : baseMapping;
    const serialized = serializeMappingComment(mapping, projectId, calendarUrl, revision);
    // A failed migration must not fall back to creating a second mapping
    // comment; that would leave conflicting old/new task identities.
    const projectComment = existing && (existing.payload.syncedTitle !== undefined || existing.payload.syncedDescription !== undefined)
      ? await updateLegacyMetadataMappingComment(this, mapping, projectId, existing, serialized,
        { observed: observedMapping ? { ...observedMapping, projectId } : mappingDetails?.projectCommentId
          ? { ...mappingDetails, projectId } : mappingDetails ? { ...mappingDetails, projectId } : mappingFromProjectMappingComment(existing), initialIndex: index })
      : migrateFromEventId && existing?.payload.eventId === migrateFromEventId
        ? await this.updateComment(existing.comment.id, serialized)
        : await this.upsertProjectComment(projectId, serialized, existing?.comment.id);
    return { id: projectComment.id };
  }

  /**
   * Project comments are the only comment source for provider-side discovery.
   */
  async findComment(taskId: string, eventId: string): Promise<{ id: string } | undefined> {
    const projectId = todoistProjectForToken(this.token);
    if (projectId) {
      const index = buildProjectMappingIndex(await this.listProjectComments(projectId));
      const projectComment = findProjectMappingComment(index, { taskId, eventId });
      if (projectComment) return { id: projectComment.comment.id };
    }
    return undefined;
  }

  async getComment(commentId: string): Promise<TodoistCommentRecord> {
    return this.request<TodoistCommentRecord>(`/${encodeURIComponent(commentId)}`, {}, true);
  }

  async deleteComment(commentId: string): Promise<void> {
    await this.request<void>(`/${encodeURIComponent(commentId)}`, { method: "DELETE" }, true);
    for (const comments of this.projectCommentCache.values()) {
      const index = comments.findIndex((entry) => entry.id === commentId);
      if (index >= 0) comments.splice(index, 1);
    }
    await this.updateScopedComment({ id: commentId }, true);
  }
}

export function todoistTaskPayload(task: Omit<TodoistTask, "id">): Record<string, string | null> {
  const payload: Record<string, string | null> = {
    content: task.content,
    description: task.description || "",
  };
  if (task.project_id) payload.project_id = task.project_id;
  if (task.due?.is_recurring && task.due.string) {
    payload.due_string = task.due.string;
    if (task.due.lang) payload.due_lang = task.due.lang;
    // Keep the exact active occurrence alongside the rule. Parsing the rule
    // alone can advance a past-start recurrence to its next future date.
    if (task.due.datetime) {
      payload.due_datetime = task.due.datetime;
      payload.due_timezone = task.due.timezone || "Europe/London";
    } else if (task.due.date) {
      payload.due_date = task.due.date;
    }
    return payload;
  }
  if (task.due?.datetime) {
    payload.due_datetime = task.due.datetime;
    payload.due_timezone = task.due.timezone || "Europe/London";
  } else if (task.due?.date) {
    payload.due_date = task.due.date;
    payload.due_datetime = null;
    payload.due_timezone = null;
  } else {
    payload.due_date = null;
    payload.due_datetime = null;
    payload.due_timezone = null;
  }
  return payload;
}

export function calendarForProfile(credentials: GoogleCredentials, _profile: Profile, calendarId: string): GoogleCalendar {
  return new GoogleCalendar(credentials, calendarId);
}
