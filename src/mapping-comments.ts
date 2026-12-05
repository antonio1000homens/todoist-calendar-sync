import type { Mapping, MirroredMetadataBaseline, Profile, ProviderSyncBaseline } from "./types.js";
import { mirroredMetadataBaseline } from "./provider-sync-baseline.js";

export const MAPPING_COMMENT_MARKER = "todoist-calendar-sync:mapping:v2";
export const LEGACY_MAPPING_COMMENT_MARKER_V1 = "todoist-calendar-sync:mapping:v1";
/** Short-lived post-erasure marker kept beside the deleted task's project mapping. */
export const DELETION_TOMBSTONE_COMMENT_MARKER = "todoist-calendar-sync:deleted:v1";
/** Cover the four-day FIFO source queue plus its 14-day FIFO DLQ retention. */
export const PROJECT_DELETION_TOMBSTONE_RETENTION_MS = 18 * 24 * 60 * 60 * 1000;
export const LEGACY_MAPPING_COMMENT_MARKER = "gcp-app2-sync:mapping:v1";
const ACCEPTED_MAPPING_COMMENT_MARKERS = new Set([MAPPING_COMMENT_MARKER, LEGACY_MAPPING_COMMENT_MARKER_V1, LEGACY_MAPPING_COMMENT_MARKER]);
const VALID_PROFILES = new Set<Profile>(["home", "antonio", "work"]);

export interface TodoistCommentRecord {
  id: string;
  content?: string;
  project_id?: string;
  task_id?: string;
  is_deleted?: boolean;
  posted_at?: string;
}

export interface ProjectMappingCommentPayload {
  schemaVersion: 1 | 2;
  profile: Profile;
  calendarId?: string;
  projectId: string;
  taskId: string;
  eventId: string;
  calendarUrl?: string;
  /** Legacy read-only field. New comments never write owner labels. */
  recurrenceOwner?: "calendar" | "todoist";
  seriesId?: string;
  masterEventId?: string;
  activeInstanceId?: string;
  originalStart?: string;
  activeEffectiveStart?: string;
  calendarProgressVersion?: 1;
  completedThroughOriginalStart?: string;
  calendarNativeRecurring?: true;
  todoistPhaseBVersion?: 1;
  syncedTitle?: string;
  syncedDescription?: string;
  metadataBaseline?: MirroredMetadataBaseline;
  syncedDue?: string;
  syncBaseline?: ProviderSyncBaseline;
  baselineVersion?: 1;
  mappingRevision: number;
  updatedAt: string;
}

export interface ProjectDeletionTombstonePayload {
  schemaVersion: 1;
  profile: Profile;
  projectId: string;
  taskId: string;
  eventIds: string[];
  createdAt: string;
  expiresAt: string;
}

export function projectDeletionTombstoneExpiry(createdAt: string): string {
  const milliseconds = Date.parse(createdAt);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== createdAt)
    throw new Error("Invalid project deletion tombstone timestamp");
  return new Date(milliseconds + PROJECT_DELETION_TOMBSTONE_RETENTION_MS).toISOString();
}

export interface ParsedMappingComment {
  comment: TodoistCommentRecord;
  payload: ProjectMappingCommentPayload;
}

/** Rehydrate the exact sync pair from a provider-owned project comment. */
export function mappingFromProjectMappingComment(parsed: ParsedMappingComment): Mapping {
  const { payload, comment } = parsed;
  return {
    profile: payload.profile, projectId: payload.projectId, taskId: payload.taskId,
    eventId: payload.eventId, projectCommentId: comment.id,
    ...(payload.calendarId ? { calendarId: payload.calendarId } : {}),
    ...(payload.mappingRevision ? { mappingRevision: payload.mappingRevision } : {}),
    ...(payload.seriesId ? { seriesId: payload.seriesId } : {}),
    ...(payload.masterEventId ? { masterEventId: payload.masterEventId } : {}),
    ...(payload.activeInstanceId ? { activeInstanceId: payload.activeInstanceId } : {}),
    ...(payload.originalStart ? { originalStart: payload.originalStart } : {}),
    ...(payload.activeEffectiveStart ? { activeEffectiveStart: payload.activeEffectiveStart } : {}),
    ...(payload.calendarProgressVersion === 1 ? { calendarProgressVersion: 1 as const } : {}),
    ...(payload.completedThroughOriginalStart ? { completedThroughOriginalStart: payload.completedThroughOriginalStart } : {}),
    ...(payload.todoistPhaseBVersion === 1 ? { todoistPhaseBVersion: 1 as const } : {}),
    ...(payload.syncedTitle !== undefined ? { syncedTitle: payload.syncedTitle } : {}),
    ...(payload.syncedDescription !== undefined ? { syncedDescription: payload.syncedDescription } : {}),
    ...(payload.metadataBaseline ? { metadataBaseline: payload.metadataBaseline } : {}),
    ...(payload.syncedDue !== undefined ? { syncedDue: payload.syncedDue } : {}),
    ...(payload.syncBaseline ? { syncBaseline: payload.syncBaseline } : {}),
    updatedAt: payload.updatedAt,
  };
}

export interface MalformedMappingComment {
  comment: TodoistCommentRecord;
  error: string;
}

export interface ProjectMappingIndex {
  byTaskId: Map<string, ParsedMappingComment[]>;
  byEventId: Map<string, ParsedMappingComment[]>;
  bySeriesId: Map<string, ParsedMappingComment[]>;
  parsed: ParsedMappingComment[];
  malformed: MalformedMappingComment[];
}

export interface ProjectCommentClient {
  listProjectComments(projectId: string, refresh?: boolean): Promise<TodoistCommentRecord[]>;
  upsertProjectComment(projectId: string, content: string, existingId?: string): Promise<TodoistCommentRecord>;
  updateComment(commentId: string, content: string): Promise<TodoistCommentRecord>;
  deleteComment(commentId: string): Promise<void>;
  getComment(commentId: string): Promise<TodoistCommentRecord>;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || nonEmptyString(value);
}

function validDueBaseline(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }
  return /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
}

function validMetadataBaseline(value: unknown): value is MirroredMetadataBaseline {
  if (!value || typeof value !== "object") return false;
  const baseline = value as Partial<MirroredMetadataBaseline>;
  const hash = (item: unknown) => typeof item === "string" && /^[a-f0-9]{64}$/.test(item);
  return baseline.version === 1 && (baseline.title === undefined || hash(baseline.title))
    && (baseline.description === undefined || hash(baseline.description))
    && Boolean(baseline.title || baseline.description);
}

function validSyncBaseline(value: unknown): value is ProviderSyncBaseline {
  if (!value || typeof value !== "object") return false;
  const baseline = value as Partial<ProviderSyncBaseline>;
  const hash = (item: unknown): item is string => typeof item === "string" && /^[a-f0-9]{64}$/.test(item);
  return (baseline.version === 1 || baseline.version === 2) && Boolean(baseline.todoist) && Boolean(baseline.calendar)
    && hash(baseline.todoist?.content) && hash(baseline.todoist?.description) && hash(baseline.todoist?.due)
    && hash(baseline.calendar?.status) && hash(baseline.calendar?.summary)
    && hash(baseline.calendar?.description) && hash(baseline.calendar?.start)
    && (baseline.todoist?.recurrence === undefined || hash(baseline.todoist.recurrence))
    && (baseline.calendar?.recurrence === undefined || hash(baseline.calendar.recurrence))
    && typeof baseline.updatedAt === "string" && Number.isFinite(Date.parse(baseline.updatedAt));
}

function laterLogicalStart(left: string | undefined, right: string | undefined): string | undefined {
  if (!left) return right;
  if (!right) return left;
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) return rightTime > leftTime ? right : left;
  return right.localeCompare(left) > 0 ? right : left;
}

export function mappingProjectId(mapping: Mapping, configuredProjectId: string): string {
  return mapping.projectId || configuredProjectId;
}

export function serializeMappingComment(
  mapping: Mapping,
  projectId: string,
  calendarUrl?: string,
  revision = Math.max(1, mapping.mappingRevision || 1),
): string {
  const metadataBaseline = mirroredMetadataBaseline(mapping);
  const payload: ProjectMappingCommentPayload = {
    schemaVersion: 2,
    profile: mapping.profile,
    ...(mapping.calendarId ? { calendarId: mapping.calendarId } : {}),
    projectId,
    taskId: mapping.taskId,
    eventId: mapping.eventId,
    ...(calendarUrl ? { calendarUrl } : {}),
    ...(mapping.seriesId ? { seriesId: mapping.seriesId } : {}),
    ...(mapping.masterEventId ? { masterEventId: mapping.masterEventId } : {}),
    ...(mapping.activeInstanceId ? { activeInstanceId: mapping.activeInstanceId } : {}),
    ...(mapping.originalStart ? { originalStart: mapping.originalStart } : {}),
    ...(mapping.activeEffectiveStart ? { activeEffectiveStart: mapping.activeEffectiveStart } : {}),
    ...(mapping.calendarProgressVersion === 1 ? { calendarProgressVersion: 1 as const } : {}),
    ...(mapping.completedThroughOriginalStart ? { completedThroughOriginalStart: mapping.completedThroughOriginalStart } : {}),
    ...(mapping.todoistPhaseBVersion === 1 ? { todoistPhaseBVersion: 1 as const } : {}),
    ...(metadataBaseline ? { metadataBaseline } : {}),
    ...(mapping.syncedDue !== undefined ? { syncedDue: mapping.syncedDue } : {}),
    ...(mapping.syncBaseline ? { syncBaseline: {
      version: mapping.syncBaseline.version,
      todoist: {
        content: mapping.syncBaseline.todoist.content,
        description: mapping.syncBaseline.todoist.description,
        due: mapping.syncBaseline.todoist.due,
        ...(mapping.syncBaseline.todoist.recurrence !== undefined ? { recurrence: mapping.syncBaseline.todoist.recurrence } : {}),
      },
      calendar: {
        status: mapping.syncBaseline.calendar.status,
        summary: mapping.syncBaseline.calendar.summary,
        description: mapping.syncBaseline.calendar.description,
        start: mapping.syncBaseline.calendar.start,
        ...(mapping.syncBaseline.calendar.recurrence !== undefined ? { recurrence: mapping.syncBaseline.calendar.recurrence } : {}),
      },
      updatedAt: mapping.syncBaseline.updatedAt,
    } } : {}),
    ...(mapping.syncedDue !== undefined ? { baselineVersion: 1 as const } : {}),
    mappingRevision: revision,
    updatedAt: mapping.updatedAt || new Date().toISOString(),
  };
  return `${MAPPING_COMMENT_MARKER}\n${JSON.stringify(payload)}`;
}

export function serializeDeletionTombstoneComment(input: ProjectDeletionTombstonePayload): string {
  const parsed = parseDeletionTombstoneComment({ id: "candidate", content: `${DELETION_TOMBSTONE_COMMENT_MARKER}\n${JSON.stringify(input)}` });
  if (!parsed) throw new Error("Invalid project deletion tombstone");
  return `${DELETION_TOMBSTONE_COMMENT_MARKER}\n${JSON.stringify({
    ...input,
    eventIds: [...new Set(input.eventIds)].sort(),
  })}`;
}

export function parseDeletionTombstoneComment(comment: TodoistCommentRecord): ProjectDeletionTombstonePayload | undefined {
  if (comment.task_id || comment.is_deleted === true) return undefined;
  const [marker, ...payloadLines] = String(comment.content || "").split(/\r?\n/);
  if (marker !== DELETION_TOMBSTONE_COMMENT_MARKER) return undefined;
  try {
    const value = JSON.parse(payloadLines.join("\n")) as Partial<ProjectDeletionTombstonePayload>;
    const validIso = (date: unknown): date is string => typeof date === "string"
      && Number.isFinite(Date.parse(date)) && new Date(date).toISOString() === date;
    if (value.schemaVersion !== 1 || !VALID_PROFILES.has(value.profile as Profile)
      || !nonEmptyString(value.projectId) || !nonEmptyString(value.taskId)
      || (comment.project_id && comment.project_id !== value.projectId)
      || !Array.isArray(value.eventIds) || value.eventIds.length > 32
      || value.eventIds.some(id => !nonEmptyString(id))
      || new Set(value.eventIds).size !== value.eventIds.length
      || !validIso(value.createdAt) || !validIso(value.expiresAt)
      || Date.parse(value.expiresAt) !== Date.parse(value.createdAt) + PROJECT_DELETION_TOMBSTONE_RETENTION_MS) return undefined;
    return { schemaVersion: 1, profile: value.profile as Profile, projectId: value.projectId,
      taskId: value.taskId, eventIds: value.eventIds as string[], createdAt: value.createdAt,
      expiresAt: value.expiresAt };
  } catch { return undefined; }
}

export function activeProjectDeletionTombstone(
  comments: TodoistCommentRecord[], input: { profile: Profile; projectId: string; taskId?: string; eventIds?: string[] }, now = Date.now(),
): ProjectDeletionTombstonePayload | undefined {
  const events = new Set(input.eventIds || []);
  return comments.map(parseDeletionTombstoneComment).find(value => Boolean(value
    && value.profile === input.profile && value.projectId === input.projectId
    && Date.parse(value.expiresAt) > now
    && ((!input.taskId || value.taskId === input.taskId)
      || [...events].some(id => value!.eventIds.includes(id))))) as ProjectDeletionTombstonePayload | undefined;
}

export function projectDeletionTombstoneExpired(comment: TodoistCommentRecord, now = Date.now()): boolean {
  const value = parseDeletionTombstoneComment(comment);
  return Boolean(value && Date.parse(value.expiresAt) <= now);
}

export async function cleanupExpiredProjectDeletionTombstones(
  client: ProjectCommentClient, profile: Profile, projectId: string,
  options: { apply?: boolean; now?: number } = {},
): Promise<{ eligible: number; deleted: number; skippedChanged: number }> {
  const now = options.now ?? Date.now();
  const comments = await client.listProjectComments(projectId, true);
  const candidates = comments.filter(comment => {
    const value = parseDeletionTombstoneComment(comment);
    return value?.profile === profile && value.projectId === projectId
      && comment.project_id === projectId && !comment.task_id
      && Date.parse(value.expiresAt) <= now;
  });
  let deleted = 0, skippedChanged = 0;
  if (options.apply) for (const candidate of candidates) {
    const expected = parseDeletionTombstoneComment(candidate)!;
    let current: TodoistCommentRecord;
    try { current = await client.getComment(candidate.id); }
    catch (error) {
      if (Number((error as { status?: number }).status) === 404) { skippedChanged++; continue; }
      throw error;
    }
    const fresh = parseDeletionTombstoneComment(current);
    if (!fresh || current.id !== candidate.id || current.project_id !== projectId || current.task_id
      || fresh.profile !== profile || fresh.projectId !== projectId || fresh.taskId !== expected.taskId
      || fresh.createdAt !== expected.createdAt || fresh.expiresAt !== expected.expiresAt
      || JSON.stringify(fresh.eventIds) !== JSON.stringify(expected.eventIds)
      || Date.parse(fresh.expiresAt) > now) { skippedChanged++; continue; }
    await client.deleteComment(current.id);
    try {
      const remaining = await client.getComment(current.id);
      if (remaining.id === current.id) throw new Error("Expired project deletion tombstone remains after deletion readback");
      skippedChanged++;
    } catch (error) {
      if (Number((error as { status?: number }).status) === 404) deleted++;
      else throw error;
    }
  }
  return { eligible: candidates.length, deleted, skippedChanged };
}

/** Historical deletion-tombstone parsing and expiry cleanup remain read-only
 * compatibility for unfinished erasures. The nuclear path never creates one. */
export function parseMappingComment(comment: TodoistCommentRecord): ParsedMappingComment | MalformedMappingComment | undefined {
  if (comment.task_id || comment.is_deleted === true) return undefined;
  const content = String(comment.content || "");
  const [marker, ...payloadLines] = content.split(/\r?\n/);
  if (!ACCEPTED_MAPPING_COMMENT_MARKERS.has(marker)) return undefined;
  try {
    const value = JSON.parse(payloadLines.join("\n")) as Partial<ProjectMappingCommentPayload>;
    if (value.schemaVersion !== 1 && value.schemaVersion !== 2) throw new Error("unsupported schema version");
    if (!nonEmptyString(value.profile) || !VALID_PROFILES.has(value.profile as Profile)) throw new Error("invalid profile");
    if (!nonEmptyString(value.projectId)) throw new Error("missing projectId");
    if (comment.project_id && comment.project_id !== value.projectId) throw new Error("project identity mismatch");
    if (!nonEmptyString(value.taskId)) throw new Error("missing taskId");
    if (!nonEmptyString(value.eventId)) throw new Error("missing eventId");
    if (!Number.isInteger(value.mappingRevision) || Number(value.mappingRevision) < 1) throw new Error("invalid mappingRevision");
    if (!nonEmptyString(value.updatedAt) || !Number.isFinite(Date.parse(value.updatedAt))) throw new Error("invalid updatedAt");
    if (value.recurrenceOwner !== undefined && !["calendar", "todoist"].includes(value.recurrenceOwner)) throw new Error("invalid recurrenceOwner");
    if (value.calendarProgressVersion !== undefined && value.calendarProgressVersion !== 1) throw new Error("invalid calendarProgressVersion");
    if (value.calendarNativeRecurring !== undefined && value.calendarNativeRecurring !== true) throw new Error("invalid calendarNativeRecurring");
    if (value.todoistPhaseBVersion !== undefined && value.todoistPhaseBVersion !== 1) throw new Error("invalid todoistPhaseBVersion");
    for (const field of ["calendarId", "calendarUrl", "seriesId", "masterEventId", "activeInstanceId", "originalStart", "activeEffectiveStart", "completedThroughOriginalStart"] as const) {
      if (!optionalString(value[field])) throw new Error(`invalid ${field}`);
    }
    if (value.syncedTitle !== undefined && typeof value.syncedTitle !== "string") throw new Error("invalid syncedTitle");
    if (value.syncedDescription !== undefined && typeof value.syncedDescription !== "string") throw new Error("invalid syncedDescription");
    if (value.metadataBaseline !== undefined && !validMetadataBaseline(value.metadataBaseline)) throw new Error("invalid metadataBaseline");
    if (value.syncedDue !== undefined && !validDueBaseline(value.syncedDue)) throw new Error("invalid syncedDue");
    if (value.baselineVersion !== undefined && value.baselineVersion !== 1) throw new Error("invalid baselineVersion");
    if (value.syncBaseline !== undefined && !validSyncBaseline(value.syncBaseline)) throw new Error("invalid syncBaseline");
    return { comment, payload: value as ProjectMappingCommentPayload };
  } catch (error) {
    return { comment, error: error instanceof Error ? error.message : String(error) };
  }
}

function addIndex(map: Map<string, ParsedMappingComment[]>, key: string | undefined, parsed: ParsedMappingComment): void {
  if (!key) return;
  const values = map.get(key) || [];
  values.push(parsed);
  map.set(key, values);
}

export function buildProjectMappingIndex(comments: TodoistCommentRecord[]): ProjectMappingIndex {
  const index: ProjectMappingIndex = {
    byTaskId: new Map(),
    byEventId: new Map(),
    bySeriesId: new Map(),
    parsed: [],
    malformed: [],
  };
  for (const comment of comments) {
    if (comment.is_deleted === true || comment.task_id) continue;
    const parsed = parseMappingComment(comment);
    if (!parsed) continue;
    if ("error" in parsed) {
      index.malformed.push(parsed);
      continue;
    }
    index.parsed.push(parsed);
    addIndex(index.byTaskId, parsed.payload.taskId, parsed);
    addIndex(index.byEventId, parsed.payload.eventId, parsed);
    addIndex(index.bySeriesId, parsed.payload.seriesId, parsed);
  }
  return index;
}

function newest(left: ParsedMappingComment, right: ParsedMappingComment): number {
  if (left.payload.mappingRevision !== right.payload.mappingRevision) {
    return right.payload.mappingRevision - left.payload.mappingRevision;
  }
  return Date.parse(right.payload.updatedAt) - Date.parse(left.payload.updatedAt);
}

export function findProjectMappingComment(index: ProjectMappingIndex, mapping: Pick<Mapping, "taskId" | "eventId" | "projectCommentId">): ParsedMappingComment | undefined {
  if (mapping.projectCommentId) {
    const referenced = index.parsed.find((entry) => (
      entry.comment.id === mapping.projectCommentId
      && entry.payload.taskId === mapping.taskId
      && entry.payload.eventId === mapping.eventId
    ));
    if (referenced) return referenced;
  }
  const exact = (index.byTaskId.get(mapping.taskId) || [])
    .filter((entry) => entry.payload.eventId === mapping.eventId)
    .sort(newest);
  return exact[0];
}

/**
 * Recover recurrence metadata from an exact project-comment breadcrumb without
 * allowing an older comment to roll a live mapping backwards. Existing mapping
 * values win, except the completion watermark is merged monotonically.
 */
export function recoverMappingFromProjectComment(mapping: Mapping, parsed: ParsedMappingComment): Mapping {
  const payload = parsed.payload;
  if (payload.profile !== mapping.profile || payload.taskId !== mapping.taskId || payload.eventId !== mapping.eventId) {
    throw new Error("project mapping comment identity does not match mapping");
  }
  const seriesId = mapping.seriesId || payload.seriesId;
  const masterEventId = mapping.masterEventId || payload.masterEventId;
  const calendarSeries = Boolean(seriesId && seriesId !== mapping.taskId);
  const currentMetadata = mirroredMetadataBaseline(mapping);
  const priorMetadata = mirroredMetadataBaseline(payload);
  const mergedMetadata = currentMetadata || priorMetadata ? { version: 1 as const,
    ...(priorMetadata?.title !== undefined ? { title: priorMetadata.title } : {}),
    ...(priorMetadata?.description !== undefined ? { description: priorMetadata.description } : {}),
    ...(currentMetadata?.title !== undefined ? { title: currentMetadata.title } : {}),
    ...(currentMetadata?.description !== undefined ? { description: currentMetadata.description } : {}),
  } : undefined;
  const completedThroughOriginalStart = calendarSeries
    ? laterLogicalStart(mapping.completedThroughOriginalStart, payload.completedThroughOriginalStart)
    : undefined;
  return {
    ...mapping,
    ...(seriesId ? { seriesId } : {}),
    ...(masterEventId ? { masterEventId } : {}),
    ...(mapping.activeInstanceId || payload.activeInstanceId ? { activeInstanceId: mapping.activeInstanceId || payload.activeInstanceId } : {}),
    ...(mapping.originalStart || payload.originalStart ? { originalStart: mapping.originalStart || payload.originalStart } : {}),
    ...(mapping.activeEffectiveStart || payload.activeEffectiveStart ? { activeEffectiveStart: mapping.activeEffectiveStart || payload.activeEffectiveStart } : {}),
    ...(calendarSeries && (mapping.calendarProgressVersion === 1 || payload.calendarProgressVersion === 1)
      ? { calendarProgressVersion: 1 as const }
      : {}),
    ...(completedThroughOriginalStart ? { completedThroughOriginalStart } : {}),
    ...(mapping.calendarId || payload.calendarId ? { calendarId: mapping.calendarId || payload.calendarId } : {}),
    ...(mergedMetadata ? { metadataBaseline: mergedMetadata } : {}),
    ...(mapping.syncedDue !== undefined || payload.syncedDue !== undefined
      ? { syncedDue: mapping.syncedDue ?? payload.syncedDue } : {}),
  };
}

export function attachProjectCommentReference(mapping: Mapping, projectId: string, projectCommentId: string): Mapping {
  const { commentId: _commentId, taskCommentId: _taskCommentId, ...projectOnly } = mapping;
  return { ...projectOnly, projectId, projectCommentId };
}

export function nextProjectCommentMapping(mapping: Mapping, projectId: string, projectCommentId: string, revision: number): Mapping {
  return {
    ...attachProjectCommentReference(mapping, projectId, projectCommentId),
    mappingRevision: revision,
    updatedAt: new Date().toISOString(),
  };
}

export async function loadProjectMappingIndex(client: ProjectCommentClient, projectId: string): Promise<ProjectMappingIndex> {
  return buildProjectMappingIndex(await client.listProjectComments(projectId));
}

export async function resolvePreferredMappingComment(
  client: ProjectCommentClient,
  mapping: Mapping,
  projectId: string,
  index?: ProjectMappingIndex,
): Promise<{ source: "project"; comment: TodoistCommentRecord; parsed: ParsedMappingComment } | undefined> {
  const projectIndex = index || await loadProjectMappingIndex(client, projectId);
  const projectComment = findProjectMappingComment(projectIndex, mapping);
  if (projectComment) return { source: "project", comment: projectComment.comment, parsed: projectComment };

  return undefined;
}

function stableMappingValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableMappingValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => key !== "mappingRevision" && key !== "updatedAt")
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, stableMappingValue(item)]));
}

function semanticallyEqualMappingPayload(left: ProjectMappingCommentPayload, right: ProjectMappingCommentPayload): boolean {
  return JSON.stringify(stableMappingValue(left)) === JSON.stringify(stableMappingValue(right));
}

/** A pre-write refusal is safe to defer for optional metadata-only work.
 * Provider errors and uncertain post-write readback are not deferrals. */
export class MetadataMigrationDeferred extends Error {
  constructor(reason: string) { super(reason); this.name = "MetadataMigrationDeferred"; }
}

function claimIds(mapping: Pick<Mapping, "taskId" | "eventId" | "seriesId" | "masterEventId" | "activeInstanceId">): string[] {
  return [mapping.taskId, mapping.eventId, mapping.seriesId, mapping.masterEventId, mapping.activeInstanceId]
    .filter((id): id is string => Boolean(id));
}
function exactActiveProjectComment(comment: TodoistCommentRecord, id: string, projectId: string, content: string | undefined): boolean {
  return comment.id === id && comment.project_id === projectId && !comment.task_id
    && !comment.is_deleted && comment.content === content;
}
function observedMappingMatches(observed: Mapping, existing: ParsedMappingComment, strictIdentity: boolean): boolean {
  const current = mappingFromProjectMappingComment(existing);
  return observed.projectCommentId === current.projectCommentId
    && observed.mappingRevision === current.mappingRevision
    && observed.profile === current.profile && observed.projectId === current.projectId
    && observed.taskId === current.taskId
    && (!strictIdentity || (observed.eventId === current.eventId && observed.seriesId === current.seriesId
      && observed.masterEventId === current.masterEventId && observed.activeInstanceId === current.activeInstanceId
      && observed.originalStart === current.originalStart && observed.activeEffectiveStart === current.activeEffectiveStart
      && observed.completedThroughOriginalStart === current.completedThroughOriginalStart
      && observed.calendarProgressVersion === current.calendarProgressVersion
      && observed.todoistPhaseBVersion === current.todoistPhaseBVersion
      && observed.calendarId === current.calendarId
      && observed.syncedDue === current.syncedDue
      && observed.updatedAt === current.updatedAt
      && observed.syncedTitle === current.syncedTitle
      && observed.syncedDescription === current.syncedDescription
      && JSON.stringify(stableMappingValue(observed.metadataBaseline)) === JSON.stringify(stableMappingValue(current.metadataBaseline))
      && JSON.stringify(observed.syncBaseline) === JSON.stringify(current.syncBaseline)));
}

/** Rewrite only a verified existing project comment. Ordinary provider updates
 * may retire already-observed, strictly older same-task duplicates, but a
 * metadata-only migration never changes or deletes any competing claim. */
export async function updateLegacyMetadataMappingComment(
  client: ProjectCommentClient, mapping: Mapping, projectId: string,
  existing: ParsedMappingComment, content: string,
  options: { observed: Mapping; metadataOnly?: boolean; initialIndex?: ProjectMappingIndex },
): Promise<TodoistCommentRecord> {
  const defer = (reason: string): never => { throw new MetadataMigrationDeferred(reason); };
  if (!observedMappingMatches(options.observed, existing, Boolean(options.metadataOnly)))
    return defer("Observed project mapping revision or identity changed before metadata migration");
  const ids = new Set([...claimIds(mapping), ...claimIds(existing.payload), ...claimIds(options.observed)]);
  const relatedClaims = (index: ProjectMappingIndex) => index.parsed.filter(entry =>
    claimIds(entry.payload).some(id => ids.has(id)));
  const malformed = (index: ProjectMappingIndex) => index.malformed.some(entry =>
    [...ids].some(id => entry.comment.content?.includes(id)));
  const initial = options.initialIndex;
  const fresh = buildProjectMappingIndex(await client.listProjectComments(projectId, true));
  const related = relatedClaims(fresh);
  const canonical = related.find(entry => entry.comment.id === existing.comment.id);
  if (!canonical || canonical.comment.content !== existing.comment.content
    || malformed(fresh) || related.some(entry => entry.payload.profile !== mapping.profile
      || entry.payload.projectId !== projectId || entry.payload.taskId !== existing.payload.taskId
      || (entry.comment.project_id !== undefined && entry.comment.project_id !== projectId)))
    return defer("Legacy project mapping changed or is ambiguous before metadata migration");
  const duplicates = related.filter(entry => entry.comment.id !== existing.comment.id);
  if (duplicates.length && (options.metadataOnly || !initial || duplicates.some(entry =>
    entry.payload.mappingRevision >= existing.payload.mappingRevision
      || Date.parse(entry.payload.updatedAt) > Date.parse(existing.payload.updatedAt)
      || !initial.parsed.some(old => old.comment.id === entry.comment.id && old.comment.content === entry.comment.content))))
    return defer("Legacy project mapping changed or is ambiguous before metadata migration");
  let direct: TodoistCommentRecord;
  try { direct = await client.getComment(existing.comment.id); }
  catch (error) {
    if ([404, 410].includes(Number((error as {status?:number}).status))) return defer("Legacy project mapping disappeared before metadata migration");
    throw error;
  }
  if (!exactActiveProjectComment(direct, existing.comment.id, projectId, existing.comment.content))
    return defer("Legacy project mapping changed before metadata migration");
  const comment = await client.updateComment(existing.comment.id, content);
  if (comment.id !== existing.comment.id) throw new Error("Metadata migration replaced project mapping identity");
  const verified = await client.getComment(existing.comment.id);
  if (!exactActiveProjectComment(verified, existing.comment.id, projectId, content))
    throw new Error("Migrated project mapping failed exact provider readback");
  if (duplicates.length) {
    const after = buildProjectMappingIndex(await client.listProjectComments(projectId, true));
    const afterClaims = relatedClaims(after);
    if (malformed(after) || afterClaims.length !== duplicates.length + 1
      || !afterClaims.some(entry => entry.comment.id === verified.id && entry.comment.content === content)
      || duplicates.some(duplicate => !afterClaims.some(entry => entry.comment.id === duplicate.comment.id
        && entry.comment.content === duplicate.comment.content)))
      throw new Error("Project mapping claims changed after ordinary update; duplicate retirement deferred");
    for (const duplicate of duplicates) {
      const old = await client.getComment(duplicate.comment.id);
      if (!exactActiveProjectComment(old, duplicate.comment.id, projectId, duplicate.comment.content))
        throw new Error("Stale project mapping changed before duplicate retirement");
      await client.deleteComment(old.id);
    }
    const final = buildProjectMappingIndex(await client.listProjectComments(projectId, true));
    const claims = relatedClaims(final);
    if (malformed(final) || claims.length !== 1 || claims[0].comment.id !== verified.id
      || claims[0].comment.content !== content) throw new Error("Project mapping duplicate retirement did not verify");
  }
  return verified;
}

/** Pure format migration. Never recompute either baseline from live provider
 * state or touch Calendar/task metadata. Preserve the observed timestamp and
 * all authority fields; advance only the comment revision. */
export async function migrateLegacyMetadataComment(client: ProjectCommentClient, observed: Mapping): Promise<Mapping> {
  if (!observed.projectId || !observed.projectCommentId || !observed.mappingRevision)
    throw new MetadataMigrationDeferred("Legacy metadata migration lacks observed project identity");
  const index = buildProjectMappingIndex(await client.listProjectComments(observed.projectId, true));
  const existing = index.parsed.find(entry => entry.comment.id === observed.projectCommentId);
  if (!existing || !observedMappingMatches(observed, existing, true))
    throw new MetadataMigrationDeferred("Observed project mapping revision or identity changed before metadata migration");
  if (existing.payload.syncedTitle === undefined && existing.payload.syncedDescription === undefined)
    return mappingFromProjectMappingComment(existing);
  const source = mappingFromProjectMappingComment(existing);
  const content = serializeMappingComment(source, observed.projectId, existing.payload.calendarUrl,
    existing.payload.mappingRevision + 1);
  const verified = await updateLegacyMetadataMappingComment(client, source, observed.projectId, existing, content,
    { observed, metadataOnly: true, initialIndex: index });
  const parsed = parseMappingComment(verified);
  if (!parsed || "error" in parsed) throw new Error("Migrated project mapping failed parsing");
  return mappingFromProjectMappingComment(parsed);
}

export async function upsertProjectMappingComment(
  client: ProjectCommentClient,
  mapping: Mapping,
  projectId: string,
  calendarUrl?: string,
  index?: ProjectMappingIndex,
  observed: Mapping = mapping,
): Promise<Mapping> {
  const projectIndex = index || await loadProjectMappingIndex(client, projectId);
  const stableSeries = mapping.seriesId || mapping.masterEventId;
  const sameTask = (entries: ParsedMappingComment[]) => entries.filter(entry =>
    entry.payload.profile === mapping.profile && entry.payload.projectId === projectId
      && entry.payload.taskId === mapping.taskId).sort(newest);
  const taskEntries = sameTask(projectIndex.parsed);
  const seriesEntries = stableSeries
    ? projectIndex.parsed.filter(entry => entry.payload.profile === mapping.profile
      && entry.payload.projectId === projectId
      && (entry.payload.seriesId === stableSeries || entry.payload.masterEventId === stableSeries)).sort(newest)
    : [];
  // Prefer the stable series comment, but reuse an exact same-task comment
  // when a recreated counterpart has a new Calendar ID. This replaces stale
  // machine metadata in place instead of leaving multiple apparent owners.
  const existing = seriesEntries[0] || taskEntries[0] || findProjectMappingComment(projectIndex, mapping);
  if (observed.projectCommentId && observed.mappingRevision !== undefined
    && (observed.syncedTitle !== undefined || observed.syncedDescription !== undefined)
    && (!existing || existing.comment.id !== observed.projectCommentId || existing.payload.mappingRevision !== observed.mappingRevision))
    throw new MetadataMigrationDeferred("Observed project mapping revision or identity changed before metadata migration");
  if (existing?.payload.schemaVersion === 2) {
    const desired = parseMappingComment({
      id: existing.comment.id,
      content: serializeMappingComment(mapping, projectId, calendarUrl, existing.payload.mappingRevision),
    });
    if (desired && !("error" in desired)
      && semanticallyEqualMappingPayload(existing.payload, desired.payload)) {
      return verifyAndRetireDuplicateTaskMappings(client, mapping, projectId,
        projectIndex, existing, desired.payload);
    }
  }
  const revision = Math.max(mapping.mappingRevision || 0, existing?.payload.mappingRevision || 0) + 1;
  const draft: Mapping = { ...mapping, projectId, mappingRevision: revision, updatedAt: new Date().toISOString() };
  const content = serializeMappingComment(draft, projectId, calendarUrl, revision);
  const validated = parseMappingComment({ id: existing?.comment.id || "candidate", project_id: projectId, content });
  if (!validated || "error" in validated) throw new Error("Invalid project mapping payload before write");
  let comment: TodoistCommentRecord;
  if (existing && (existing.payload.syncedTitle !== undefined || existing.payload.syncedDescription !== undefined) && observed.projectCommentId) {
    comment = await updateLegacyMetadataMappingComment(client, mapping, projectId, existing, content,
      { observed: { ...observed, projectId }, initialIndex: projectIndex });
  } else if (existing && (existing.payload.syncedTitle !== undefined || existing.payload.syncedDescription !== undefined)) {
    throw new MetadataMigrationDeferred("Legacy metadata rewrite lacks caller-observed revision");
  } else {
    comment = await client.upsertProjectComment(projectId, content, existing?.comment.id);
  }
  const migrated = nextProjectCommentMapping(draft, projectId, comment.id, revision);
  const expected = parseMappingComment({
    id: comment.id,
    content: serializeMappingComment(migrated, projectId, calendarUrl, revision),
  });
  if (!expected || "error" in expected) throw new Error("Unable to build expected provider mapping readback");
  return verifyAndRetireDuplicateTaskMappings(client, mapping, projectId,
    projectIndex, undefined, expected.payload, comment.id);
}

async function verifyAndRetireDuplicateTaskMappings(
  client: ProjectCommentClient,
  mapping: Mapping,
  projectId: string,
  initialIndex: ProjectMappingIndex,
  unchanged: ParsedMappingComment | undefined,
  expected: ProjectMappingCommentPayload,
  preferredCommentId?: string,
): Promise<Mapping> {
  // A single canonical entry in the operation's complete inventory is a
  // read-only no-op. Actual writes and duplicate retirement require independent
  // provider evidence, never the write-through inventory.
  if (unchanged && sameTaskMappingEntries(initialIndex, mapping, projectId).length === 1)
    return mappingFromProjectMappingComment(unchanged);
  let current = buildProjectMappingIndex(await client.listProjectComments(projectId, true));
  const matching = current.parsed.filter(entry => entry.payload.profile === mapping.profile
    && entry.payload.projectId === projectId && entry.payload.taskId === mapping.taskId
    && semanticallyEqualMappingPayload(entry.payload, expected));
  const canonical = matching.find(entry => entry.comment.id === (preferredCommentId || unchanged?.comment.id))
    || (!preferredCommentId ? matching.sort(newest)[0] : undefined);
  if (!canonical) throw new Error("Todoist project mapping write was not visible on provider readback");

  const duplicates = sameTaskMappingEntries(current, mapping, projectId)
    .filter(entry => entry.comment.id !== canonical.comment.id);
  if (duplicates.length) {
    for (const duplicate of duplicates) await client.deleteComment(duplicate.comment.id);
    current = buildProjectMappingIndex(await client.listProjectComments(projectId, true));
  }
  const remaining = sameTaskMappingEntries(current, mapping, projectId);
  if (remaining.length !== 1 || remaining[0].comment.id !== canonical.comment.id
    || !semanticallyEqualMappingPayload(remaining[0].payload, expected)) {
    throw new Error("Todoist project mapping did not verify as the unique current task link");
  }
  // Keep the supplied index useful to callers that share it across sequential
  // writes, while treating the provider readback above as authoritative.
  if (initialIndex !== current) {
    initialIndex.parsed = current.parsed;
    initialIndex.malformed = current.malformed;
    initialIndex.byTaskId.clear(); initialIndex.byEventId.clear(); initialIndex.bySeriesId.clear();
    for (const entry of current.parsed) {
      addIndex(initialIndex.byTaskId, entry.payload.taskId, entry);
      addIndex(initialIndex.byEventId, entry.payload.eventId, entry);
      addIndex(initialIndex.bySeriesId, entry.payload.seriesId, entry);
    }
  }
  return mappingFromProjectMappingComment(remaining[0]);
}

function sameTaskMappingEntries(
  index: ProjectMappingIndex,
  mapping: Mapping,
  projectId: string,
): ParsedMappingComment[] {
  return index.parsed.filter(entry => entry.payload.profile === mapping.profile
    && entry.payload.projectId === projectId && entry.payload.taskId === mapping.taskId);
}

/** Only project-native mapping comments participate in cleanup. Legacy task
 * references are inert, even if persisted in historical mapping records. */
export async function deleteMappingComments(client: ProjectCommentClient, mapping: Mapping): Promise<number> {
  const projectId = mapping.projectId;
  if (!projectId) return 0;
  let deleted = 0;
  // In production discover IDs through a fresh project-only inventory. Do
  // not fetch historical commentId or taskCommentId values by ID.
  const candidates = client.listProjectComments
    ? await client.listProjectComments(projectId, true)
    : mapping.projectCommentId ? [{ id: mapping.projectCommentId, project_id: projectId,
        content: serializeMappingComment(mapping, projectId) }] : [];
  for (const candidate of candidates) {
    if (candidate.project_id !== projectId || candidate.task_id || candidate.is_deleted) continue;
    const parsed = parseMappingComment(candidate);
    if (!parsed || "error" in parsed || parsed.payload.profile !== mapping.profile
      || parsed.payload.projectId !== projectId || parsed.payload.taskId !== mapping.taskId
      || parsed.payload.eventId !== mapping.eventId) continue;
    let current: TodoistCommentRecord;
    try { current = await client.getComment(candidate.id); }
    catch (error) { if (Number((error as {status?:number}).status) === 404) continue; throw error; }
    const verified = parseMappingComment(current);
    if (!verified || "error" in verified || current.project_id !== projectId || current.task_id
      || current.id !== candidate.id || verified.payload.profile !== mapping.profile
      || verified.payload.projectId !== projectId || verified.payload.taskId !== mapping.taskId
      || verified.payload.eventId !== mapping.eventId) continue;
    await client.deleteComment(current.id);
    deleted++;
  }
  return deleted;
}

/** Delete every exact app-owned project mapping for a task, and require provider confirmation. */
export async function deleteExactTaskProjectMappingComments(
  client: ProjectCommentClient,
  comments: TodoistCommentRecord[],
  identity: { profile: Profile; projectId: string; taskId: string; eventIds?: readonly string[];
    onBeforeDelete?: (comment:TodoistCommentRecord)=>Promise<void>|void;
    onDeleted?: (comment:TodoistCommentRecord)=>Promise<void>|void },
): Promise<number> {
  const candidates = comments.flatMap(comment => {
    const parsed = parseMappingComment(comment);
    return parsed && !("error" in parsed)
      && comment.project_id === identity.projectId && !comment.task_id
      && parsed.payload.profile === identity.profile
      && parsed.payload.projectId === identity.projectId
      && parsed.payload.taskId === identity.taskId
      && (!identity.eventIds||identity.eventIds.includes(parsed.payload.eventId))
      ? [{comment, payload: parsed.payload}] : [];
  });
  let deleted = 0;
  for (const {comment: candidate, payload} of candidates) {
    let current: TodoistCommentRecord;
    try { current = await client.getComment(candidate.id); }
    catch (error) {
      if (Number((error as { status?: number }).status) === 404) continue;
      throw error;
    }
    if (current.id === candidate.id && current.is_deleted === true) continue;
    const parsed = parseMappingComment(current);
    if (!parsed || "error" in parsed || current.id !== candidate.id
      || current.project_id !== identity.projectId || current.task_id
      || parsed.payload.profile !== identity.profile
      || parsed.payload.projectId !== identity.projectId
      || parsed.payload.taskId !== identity.taskId
      || identity.eventIds&&!identity.eventIds.includes(parsed.payload.eventId)
      || parsed.payload.eventId !== payload.eventId) {
      throw new Error(`Todoist project mapping comment ${candidate.id} changed before task deletion cleanup`);
    }
    await identity.onBeforeDelete?.(current);
    await client.deleteComment(current.id);
    let confirmedDeleted = false;
    try {
      const remaining = await client.getComment(current.id);
      // Todoist's comments API soft-deletes comments and can continue to serve
      // the record by ID with is_deleted=true. Treat that provider state as a
      // verified deletion; an active record still fails closed.
      if (remaining.id !== current.id || remaining.is_deleted !== true)
        throw new Error(`Todoist project mapping comment ${current.id} remains after deletion`);
      confirmedDeleted = true;
    } catch (error) {
      if (![404, 410].includes(Number((error as { status?: number }).status))) throw error;
      confirmedDeleted = true;
    }
    if (confirmedDeleted) {
      await identity.onDeleted?.(current);
      deleted++;
    }
  }
  return deleted;
}
