import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { config } from "../lib/config";

// Service-role client: bypasses RLS, so EVERY query must filter by tenant_id
// explicitly (RLS is only a backstop — see CLAUDE.md §8).
export const supabase: SupabaseClient = createClient(
  config.supabase.url,
  config.supabase.serviceRoleKey,
  {
    auth: { persistSession: false, autoRefreshToken: false },
  },
);

/** Postgres unique-violation error code, surfaced by PostgREST. */
export const UNIQUE_VIOLATION = "23505";
