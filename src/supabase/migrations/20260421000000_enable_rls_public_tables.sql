-- :lock: Enable RLS on public tables
--
-- Resolves Supabase `rls_disabled_in_public` security warning by enabling
-- Row-Level Security on every table in the public schema.
--
-- The indexer authenticates with the service-role key, which bypasses RLS,
-- so writes continue to work with no code changes.
--
-- The frontend authenticates with the anon key and only runs SELECT queries
-- against `chains`, `slashing_events`, `blocks`, and `validators`. Each of
-- those tables gets a permissive SELECT policy so anon/authenticated reads
-- keep returning data.
--
-- `sync_statuses` is internal indexer state with no external consumer, so
-- it has RLS enabled but no policy.
ALTER TABLE public.chains ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.slashing_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sync_statuses ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.blocks ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.validators ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Public read access" ON public.chains FOR
SELECT
  TO anon,
  authenticated USING (true);

CREATE POLICY "Public read access" ON public.slashing_events FOR
SELECT
  TO anon,
  authenticated USING (true);

CREATE POLICY "Public read access" ON public.blocks FOR
SELECT
  TO anon,
  authenticated USING (true);

CREATE POLICY "Public read access" ON public.validators FOR
SELECT
  TO anon,
  authenticated USING (true);
