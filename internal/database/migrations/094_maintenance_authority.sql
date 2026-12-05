-- A transaction setting expresses intent. Only the maintenance identity (the
-- table owner or a role that inherits its privileges) can exercise either
-- exception. The invoker is checked even after a --no-privileges restore.
CREATE OR REPLACE FUNCTION public.parkrr_purge_allowed() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT current_setting('parkrr.purge', true) = 'on'
       AND pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid='public.invoices'::regclass), 'USAGE');
$$;

ALTER FUNCTION public.parkrr_guard_invoices() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.parkrr_guard_invoice_items() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.parkrr_guard_payments() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.parkrr_guard_handovers() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.parkrr_guard_tax_ledger() SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION public.audit_log_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF TG_OP = 'DELETE' AND current_setting('parkrr.allow_audit_prune', true) = 'on'
       AND pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid=TG_RELID), 'USAGE') THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'audit_log is append-only (% not permitted)', TG_OP;
END;
$$;

-- Each call commits a bounded batch through its caller's transaction. Keep the
-- exemptions and short-window allowlist in the database with the delete.
CREATE OR REPLACE FUNCTION public.parkrr_prune_audit_batch(cutoff timestamptz, short_tier boolean) RETURNS bigint
LANGUAGE plpgsql STRICT SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    deleted bigint;
    previous_prune text := current_setting('parkrr.allow_audit_prune', true);
BEGIN
    IF cutoff >= statement_timestamp() THEN
        RAISE EXCEPTION 'audit retention cutoff must be in the past';
    END IF;
    -- Set custom parameters inside the transaction. A non-superuser owner
    -- cannot attach an unregistered custom parameter to the function DDL.
    PERFORM set_config('parkrr.allow_audit_prune', 'on', true);
    DELETE FROM public.audit_log WHERE id IN (
        SELECT id FROM public.audit_log WHERE created_at < cutoff
           AND CASE WHEN short_tier THEN action IN ('login', 'logout', 'backup', 'remind', 'import')
                    ELSE entity NOT IN ('invoice', 'payment', 'billing', 'flatrate', 'recurring_charge') END
        LIMIT 20000);
    GET DIAGNOSTICS deleted = ROW_COUNT;
    PERFORM set_config('parkrr.allow_audit_prune', COALESCE(previous_prune, ''), true);
    RETURN deleted;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.parkrr_prune_audit_batch(timestamptz, boolean) FROM PUBLIC;
