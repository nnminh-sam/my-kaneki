-- Migration 013: Telegram agent links, webhook idempotency, and native calendar events
create table if not exists telegram_links (
  owner_id text primary key default '',
  telegram_user_id bigint not null unique,
  telegram_chat_id bigint not null,
  timezone text not null default 'Asia/Ho_Chi_Minh',
  ollama_model text not null default '',
  brief_topics jsonb not null default '["tech & AI news","S&P 500, NVDA, BTC market update"]'::jsonb,
  daily_brief_enabled boolean not null default true,
  updated_at timestamptz not null default now()
);

create table if not exists telegram_processed_updates (
  update_id bigint primary key,
  chat_id bigint not null,
  processed_at timestamptz not null default now()
);

create index if not exists telegram_processed_updates_age_idx
  on telegram_processed_updates (processed_at);

create table if not exists calendar_events (
  id bigserial primary key,
  owner_id text not null default '',
  title text not null,
  starts_at timestamptz not null,
  ends_at timestamptz,
  notes text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists calendar_events_owner_time_idx
  on calendar_events (owner_id, starts_at asc);
