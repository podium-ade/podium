-- memory_retains is what finished turns said that the shared memory could not take yet: the
-- engine was starting, or down. A row is handed over when the engine answers and then deleted.
-- item is the conductor's memory.Item; its document id is the turn's, so handing one over twice
-- replaces what was there rather than remembering it twice.
create table if not exists memory_retains (
  turn_id    text        primary key,
  item       jsonb       not null,
  next_at    timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists memory_retains_due_idx on memory_retains (next_at);
