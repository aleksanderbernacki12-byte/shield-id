-- Token-rotation lease lock for the Fortnox OAuth refresh.
--
-- Fortnox refresh tokens are SINGLE-USE: a successful refresh rotates the
-- refresh_token, so two requests that refresh the same tenant concurrently race
-- and one invalidates the other's token. We serialise the rotation with a lease
-- claimed atomically inside an RPC (SELECT ... FOR UPDATE pins the row for the
-- function's single transaction). The Node client holds the lease across the
-- whole Fortnox HTTP call and releases it in a finally block; the lease also
-- auto-expires (token_locked_until in the past) so a crashed holder can never
-- deadlock the tenant.

ALTER TABLE platform_integrations
  ADD COLUMN IF NOT EXISTS token_locked_until TIMESTAMPTZ;

-- Atomically claims the refresh lease for one (tenant, platform). FOR UPDATE
-- pins the row so concurrent callers serialise here: the first wins
-- (acquired = true) and gets the lease; the rest get acquired = false. The
-- current token state is always returned so the winner can decide whether a
-- refresh is actually needed and a loser can reuse a token that was just rotated.
CREATE OR REPLACE FUNCTION acquire_fortnox_token_lock(
  p_tenant_id UUID,
  p_platform TEXT,
  p_lease_seconds INT
)
RETURNS TABLE (
  found BOOLEAN,
  acquired BOOLEAN,
  access_token TEXT,
  refresh_token TEXT,
  token_expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
DECLARE
  rec platform_integrations%ROWTYPE;
BEGIN
  SELECT * INTO rec
  FROM platform_integrations
  WHERE tenant_id = p_tenant_id AND platform = p_platform
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, FALSE, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Someone else holds an unexpired lease — report the current tokens but do
  -- not grant the lease.
  IF rec.token_locked_until IS NOT NULL AND rec.token_locked_until > now() THEN
    RETURN QUERY SELECT TRUE, FALSE, rec.access_token, rec.refresh_token, rec.token_expires_at;
    RETURN;
  END IF;

  UPDATE platform_integrations
  SET token_locked_until = now() + make_interval(secs => p_lease_seconds)
  WHERE id = rec.id;

  RETURN QUERY SELECT TRUE, TRUE, rec.access_token, rec.refresh_token, rec.token_expires_at;
END;
$$;

-- Releases the lease unconditionally (called from the Node client's finally
-- block). Idempotent: clearing an already-null lease is a no-op.
CREATE OR REPLACE FUNCTION release_fortnox_token_lock(
  p_tenant_id UUID,
  p_platform TEXT
)
RETURNS VOID
LANGUAGE sql
AS $$
  UPDATE platform_integrations
  SET token_locked_until = NULL
  WHERE tenant_id = p_tenant_id AND platform = p_platform;
$$;
