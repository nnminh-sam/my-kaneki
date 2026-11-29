import { getDb, type Row } from "@/lib/db";
import { getAuditContext, type AuditActor } from "@/lib/audit";

export interface TelegramLink {
  ownerId: string;
  telegramUserId: string;
  telegramChatId: string;
  timezone: string;
  ollamaModel: string;
  briefTopics: string[];
  dailyBriefEnabled: boolean;
  updatedAt: string;
}

export interface CalendarEvent {
  id: string;
  ownerId: string;
  title: string;
  startsAt: string;
  endsAt: string | null;
  notes: string;
  createdAt: string;
}

export interface CreateCalendarEventInput {
  title: string;
  startsAt: string;
  endsAt?: string | null;
  notes?: string;
}

function parseBriefTopics(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item)).filter(Boolean);
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item)).filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return [];
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return value ? String(value) : "";
}

function rowToTelegramLink(row: Row): TelegramLink {
  return {
    ownerId: String(row.owner_id ?? ""),
    telegramUserId: String(row.telegram_user_id),
    telegramChatId: String(row.telegram_chat_id),
    timezone: String(row.timezone || "Asia/Ho_Chi_Minh"),
    ollamaModel: String(row.ollama_model ?? ""),
    briefTopics: parseBriefTopics(row.brief_topics),
    dailyBriefEnabled: Boolean(row.daily_brief_enabled),
    updatedAt: toIsoString(row.updated_at),
  };
}

function rowToCalendarEvent(row: Row): CalendarEvent {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id ?? ""),
    title: String(row.title ?? ""),
    startsAt: toIsoString(row.starts_at),
    endsAt: row.ends_at ? toIsoString(row.ends_at) : null,
    notes: String(row.notes ?? ""),
    createdAt: toIsoString(row.created_at),
  };
}

/** Looks up a linked Kaneki owner by numeric Telegram user id. */
export async function getTelegramLinkByUserId(
  userId: number | string,
): Promise<TelegramLink | null> {
  const rows = await getDb().query(
    `select owner_id, telegram_user_id, telegram_chat_id, timezone, ollama_model,
            brief_topics, daily_brief_enabled, updated_at
     from telegram_links
     where telegram_user_id = $1::bigint`,
    [String(userId)],
  );
  if (!rows.length) return null;
  return rowToTelegramLink(rows[0]);
}

/** Lists all Telegram links that have daily morning briefs enabled. */
export async function listBriefEnabledLinks(): Promise<TelegramLink[]> {
  const rows = await getDb().query(
    `select owner_id, telegram_user_id, telegram_chat_id, timezone, ollama_model,
            brief_topics, daily_brief_enabled, updated_at
     from telegram_links
     where daily_brief_enabled = true
     order by owner_id asc`,
  );
  return rows.map(rowToTelegramLink);
}

/** Updates the preferred Ollama model override for an owner's Telegram link. */
export async function updateLinkModel(
  ownerId: string,
  model: string,
): Promise<TelegramLink | null> {
  const rows = await getDb().query(
    `update telegram_links
     set ollama_model = $2, updated_at = now()
     where owner_id = $1
     returning owner_id, telegram_user_id, telegram_chat_id, timezone, ollama_model,
               brief_topics, daily_brief_enabled, updated_at`,
    [ownerId, model.trim()],
  );
  if (!rows.length) return null;
  return rowToTelegramLink(rows[0]);
}

/**
 * Atomically claims a Telegram `update_id` to guarantee webhook idempotency.
 * Returns `true` the first time this update is seen, `false` on duplicate retries.
 */
export async function claimUpdateId(
  updateId: number | string,
  chatId: number | string,
): Promise<boolean> {
  const rows = await getDb().query(
    `insert into telegram_processed_updates (update_id, chat_id)
     values ($1::bigint, $2::bigint)
     on conflict (update_id) do nothing
     returning update_id`,
    [String(updateId), String(chatId)],
  );
  return rows.length > 0;
}

/** Lists calendar events for an owner inside `[fromIso, toIso]` ordered chronologically. */
export async function listCalendarEvents(
  ownerId: string,
  fromIso: string,
  toIso: string,
): Promise<CalendarEvent[]> {
  const rows = await getDb().query(
    `select id, owner_id, title, starts_at, ends_at, notes, created_at
     from calendar_events
     where owner_id = $1
       and starts_at >= $2::timestamptz
       and starts_at <= $3::timestamptz
     order by starts_at asc, id asc`,
    [ownerId, fromIso, toIso],
  );
  return rows.map(rowToCalendarEvent);
}

/** Creates a calendar event and writes a `calendar.create` audit entry atomically. */
export async function createCalendarEvent(
  ownerId: string,
  input: CreateCalendarEventInput,
  actor: AuditActor = "ai-agent",
): Promise<CalendarEvent> {
  const title = input.title.trim();
  if (!title) {
    throw new Error("Calendar event title cannot be empty.");
  }
  const startsAt = new Date(input.startsAt);
  if (Number.isNaN(startsAt.getTime())) {
    throw new Error("Invalid startsAt timestamp.");
  }
  const endsAt = input.endsAt ? new Date(input.endsAt) : null;
  if (endsAt && Number.isNaN(endsAt.getTime())) {
    throw new Error("Invalid endsAt timestamp.");
  }
  const notes = (input.notes ?? "").trim();
  const ctx = getAuditContext();

  const results = await getDb().transaction([
    {
      text: `with ins as (
               insert into calendar_events (owner_id, title, starts_at, ends_at, notes)
               values ($1, $2, $3::timestamptz, $4::timestamptz, $5)
               returning id, owner_id, title, starts_at, ends_at, notes, created_at
             ),
             aud as (
               insert into audit_log (action, entity_type, entity_id, actor, payload)
               select 'calendar.create', 'calendar_event', id::text, $6,
                      jsonb_strip_nulls(jsonb_build_object(
                        'owner_id', $1::text,
                        'ownerId', $1::text,
                        'sessionId', $7::text,
                        'toolCallId', $8::text,
                        'toolName', $9::text,
                        'after', jsonb_build_object(
                          'title', title,
                          'starts_at', starts_at,
                          'ends_at', ends_at,
                          'notes', notes
                        )
                      ))
               from ins
             )
             select id, owner_id, title, starts_at, ends_at, notes, created_at from ins`,
      params: [
        ownerId,
        title,
        startsAt.toISOString(),
        endsAt ? endsAt.toISOString() : null,
        notes,
        actor,
        ctx?.sessionId ?? null,
        ctx?.toolCallId ?? null,
        ctx?.toolName ?? null,
      ],
    },
  ]);

  const row = results[0]?.[0];
  if (!row) {
    throw new Error("Failed to create calendar event.");
  }
  return rowToCalendarEvent(row);
}
