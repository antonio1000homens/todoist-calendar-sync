export type Profile = "home" | "antonio" | "work";
export type CutoverMode = "aws";
export type DeliveryKind = "calendar" | "todoist" | "orphan" | "reconcile" | "manual" | "repair";
export type ReconciliationReason = "manual" | "scheduled";
export type CalendarWatchStatus = "active" | "replaced" | "missing";

export interface CalendarWatchState {
  profile: Profile;
  channelId: string;
  resourceId: string;
  expiration: string;
  callbackUrl: string;
  generation: string;
  createdAt: string;
  renewedAt: string;
  lastNotificationAt?: string;
  status: CalendarWatchStatus;
}

/**
 * Ordering is isolated by sync profile. Work that can mutate one profile must
 * always use the same FIFO message group so webhook processing and repair work
 * cannot overlap for that profile. Worker concurrency remains 1 until
 * cross-profile Todoist moves have explicit coordination.
 */
export function syncMessageGroupId(profile: Profile): string {
  return `sync:${profile}`;
}

export type ManualCommand =
  | "help"
  | "invalid_request"
  | "confirm_legacy_action"
  | "cancel_confirmation"
  | "reconcile_now"
  | "show_status"
  | "list_conflicts"
  | "inspect_mapping"
  | "resume_pending_reconciliation"
  | "resume_decision"
  | "list_policies"
  | "set_policy"
  | "clear_policy";

export interface ManualPolicyControl {
  decisionType: string;
  scope: "global" | "profile" | "series";
  mode?: "off" | "observe" | "prompt" | "auto";
  defaultAction?: string;
  seriesId?: string;
}

export interface ManualControlDelivery {
  decisionId?: string;
  action?: string;
  command?: ManualCommand;
  targetType?: "task" | "event" | "decision" | "profile" | "policy";
  targetId?: string;
  slackUserId?: string;
  slackChannelId?: string;
  slackMessageTs?: string;
  slackThreadTs?: string;
  slackDecisionId?: string;
  message?: string;
  policy?: ManualPolicyControl;
}

/** Versioned, secret-minimized event accepted only from the authenticated Slack ingress. */
export interface SlackInteractionEnvelope {
  schemaVersion: 1;
  type: "slash_command" | "block_action";
  userId: string;
  command: "/sync";
  commandText?: string;
  actionId?: string;
  value?: Record<string, unknown>;
  channelId?: string;
  messageTs?: string;
  requestTimestamp: string;
}

export interface ReconciliationContinuation {
  sequence: number;
  phase: "mapped" | "unmapped" | "calendar";
  /** Last Todoist task id processed in mapped/unmapped phases. Candidates are sorted before applying this cursor. */
  afterTaskId?: string;
  /** Last Calendar event id processed in Calendar snapshot recovery. Events are sorted before applying this cursor. */
  afterEventId?: string;
  recurrence?: RecurrenceReconciliationSummary;
  /** Budget renewals are bounded across the generation, not reset by normal chunks. */
  budgetResumes?: number;
  /** Consecutive budget stops without advancing a candidate cursor. */
  budgetStalls?: number;
  /** Incomplete unmapped task may have acquired a mapping during a partial write. */
  retryTaskId?: string;
}

export type RecurrenceReconciliationOutcome = "converged" | "repaired" | "unsupported" | "excluded" | "blocked" | "stale" | "unverified";
export interface RecurrenceReconciliationSummary {
  total: number;
  converged: number;
  repaired: number;
  unsupported: number;
  excluded: number;
  blocked: number;
  stale: number;
  unverified: number;
  /** Bounded reason counters for acceptance diagnostics; never contains entity identities. */
  diagnostics?: Record<string, number>;
  /** Bounded, run-scoped item details for informational recurrence outcomes. */
  details?: Array<{ category: "unsupported" | "excluded"; provider: "todoist" | "calendar"; id: string;
    title?: string; recurrence?: string; reason: string; url?: string; counterpartUrl?: string }>;
}

export interface Delivery {
  id: string;
  kind: DeliveryKind;
  profile: Profile;
  mode: CutoverMode;
  receivedAt: string;
  /** Sanitized provider metadata only. Never persist auth/signature headers. */
  headers: Record<string, string>;
  body: string;
  /** Profile erasure epoch assigned under the durable admission lease. */
  erasureEpoch?: number;
  orphan?: { eventId: string; taskId: string; attempt: 2 };
  reconcile?: {
    reason: ReconciliationReason;
    generation: string;
    continuation?: ReconciliationContinuation;
    slackChannelId?: string;
    slackMessageTs?: string;
    slackThreadTs?: string;
    slackDecisionId?: string;
    pendingRefreshRefs?: Array<{ profile:Profile; side:"todoist"|"calendar"; id:string; pendingRefreshAt:string }>;
  };
  manual?: ManualControlDelivery;
  slackInteraction?: SlackInteractionEnvelope;
  repair?: { operationId:string };
  /** Internal durable incremental Calendar sync request. */
  calendarSync?: { generation: number };
  /** @deprecated Compatibility for any pre-deployment queued reconcile message. */
  reconcileProfiles?: readonly Profile[];
}

export interface GoogleOAuthCredentials {
  client_id: string;
  client_secret: string;
  refresh_token: string;
}

export interface GoogleServiceAccountCredentials {
  type: "service_account";
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export type GoogleCredentials = GoogleOAuthCredentials | GoogleServiceAccountCredentials;

export interface TodoistDue {
  date?: string;
  datetime?: string;
  timezone?: string;
  string?: string;
  lang?: string;
  is_recurring?: boolean;
}

export interface TodoistTask {
  id: string;
  content: string;
  description?: string;
  /** Provider metadata preserved across sync updates but not used as sync identity. */
  labels?: string[];
  priority?: number;
  project_id?: string;
  due?: TodoistDue | null;
  url?: string;
  updated_at?: string;
  /** Set by Todoist provider reads that expose retained completion evidence. */
  completed_at?: string;
  is_completed?: boolean;
  is_deleted?: boolean;
}

export interface TodoistWebhookPayload {
  event_name?: string;
  event_data?: TodoistTask;
  event_data_extra?: {
    old_item?: TodoistTask;
    update_intent?: string;
  };
}

export interface CalendarEvent {
  id: string;
  organizer?: { email?: string; self?: boolean };
  /** Provider ETag for conditional, update-only manual ownership changes. */
  etag?: string;
  /** Provider modification timestamp retained for repair version fences. */
  updated?: string;
  status?: string;
  summary?: string;
  description?: string;
  colorId?: string;
  location?: string;
  visibility?: string;
  transparency?: string;
  attendees?: Array<Record<string, unknown>>;
  reminders?: { useDefault?: boolean; overrides?: Array<{ method: string; minutes: number }> };
  guestsCanInviteOthers?: boolean;
  guestsCanModify?: boolean;
  guestsCanSeeOtherGuests?: boolean;
  conferenceData?: Record<string, unknown>;
  source?: Record<string, unknown>;
  attachments?: Array<Record<string, unknown>>;
  htmlLink?: string;
  start?: { date?: string; dateTime?: string; timeZone?: string };
  end?: { date?: string; dateTime?: string; timeZone?: string };
  recurrence?: string[];
  recurringEventId?: string;
  iCalUID?: string;
  originalStartTime?: { date?: string; dateTime?: string; timeZone?: string };
  extendedProperties?: { shared?: Record<string, string>; private?: Record<string, string> };
}

export interface Mapping {
  profile: Profile;
  /** Configured Google Calendar ID; repeated in provider-native correlation metadata. */
  calendarId?: string;
  eventId: string;
  taskId: string;
  projectId?: string;
  /** Canonical Todoist-side breadcrumb from the project comment index. */
  projectCommentId?: string;
  /** Explicit legacy task comment retained only for migration/fallback/cleanup. */
  taskCommentId?: string;
  /** @deprecated Legacy task-comment mapping field. Read for migration compatibility only. */
  commentId?: string;
  /** Monotonic revision stored in the versioned project mapping comment. */
  mappingRevision?: number;
  recurrenceId?: string;
  /** The authoritative recurrence system. Calendar-owned series use one Todoist mirror; supported Todoist-owned rules use a Calendar RRULE master. */
  recurrenceOwner?: "calendar" | "todoist";
  /** Calendar iCalUID for Calendar-owned series, or the Todoist task ID for Todoist-owned recurrence projections. */
  seriesId?: string;
  /** Owning Google recurring master when one exists. */
  masterEventId?: string;
  /** Current projected occurrence for rolling recurrence models or the active Google instance for a Todoist-owned RRULE. */
  activeInstanceId?: string;
  /** Immutable logical occurrence identity (`originalStartTime` for Google instances). */
  originalStart?: string;
  /** Actual scheduled start of the active occurrence after Calendar exceptions have been applied. */
  activeEffectiveStart?: string;
  /** Legacy read compatibility only; new mappings do not persist completion progress. */
  calendarProgressVersion?: 1;
  /** Legacy read compatibility only; new mappings do not persist a completion cursor. */
  completedThroughOriginalStart?: string;
  /** Legacy raw baseline, read for compatibility; never persisted in new project comments. */
  syncedTitle?: string;
  syncedDescription?: string;
  /** Fingerprints of the last mirrored title and description (master metadata for a series). */
  metadataBaseline?: MirroredMetadataBaseline;
  syncedDue?: string;
  /** Last mutually observed provider state, stored beside the provider correlation. */
  syncBaseline?: ProviderSyncBaseline;
  /** True when the Calendar-owned mirror is one native recurring Todoist task. */
  calendarNativeRecurring?: boolean;
  /** Versioned marker for a verified Todoist-owned native Phase B Calendar master. */
  todoistPhaseBVersion?: 1;
  updatedAt: string;
}

/** A shared-field baseline is distinct from the two provider snapshots:
 * an outstanding occurrence can advance while a metadata edit is pending.
 * The description fingerprint preserves significant line breaks. */
export interface MirroredMetadataBaseline {
  version: 1;
  title?: string;
  description?: string;
}

export interface ProviderSyncBaseline {
  version: 1 | 2;
  todoist: { content: string; description: string; due: string; recurrence?: string };
  calendar: { status: string; summary: string; description: string; start: string; recurrence?: string };
  updatedAt: string;
}

export interface CompletedCalendarProjection {
  profile: Profile;
  taskId: string;
  eventId: string;
  completedAt: string;
  /** @deprecated Read-only compatibility for existing completed rows. New rows infer recurrence from exact IDs. */
  recurrenceOwner?: "calendar" | "todoist";
  /** Only set true after direct evidence that the final recurring occurrence completed and no active successor exists. */
  terminalVerified?: true;
  seriesId?: string;
  masterEventId?: string;
  originalStart?: string;
  /** Caller verified exact provider occurrence + master identity before enriching a legacy completion marker. */
  verifyLegacyOccurrence?: true;
  /** Set when an exact active-task read proves this completion was reopened. */
  reopenedAt?: string;
  /** Legacy DynamoDB TTL timestamp; newly captured completion proof is non-expiring. */
  expiresAt?: number;
}

export interface RecurrenceLink {
  profile: Profile;
  owner: "calendar" | "todoist";
  seriesId: string;
  masterEventId?: string;
  activeInstanceId?: string;
  originalStart?: string;
  activeEffectiveStart?: string;
  /** Legacy read compatibility only; new recurrence links omit completion progress. */
  calendarProgressVersion?: 1;
  /** Legacy read compatibility only; new recurrence links omit a completion cursor. */
  completedThroughOriginalStart?: string;
  /** Legacy raw baseline, read for compatibility; never persisted in new project comments. */
  syncedTitle?: string;
  syncedDescription?: string;
  /** Fingerprints of the last mirrored title and description (master metadata for a series). */
  metadataBaseline?: MirroredMetadataBaseline;
  /** True when the Calendar-owned mirror is one native recurring Todoist task. */
  calendarNativeRecurring?: boolean;
  taskId: string;
  eventId: string;
  updatedAt: string;
}
