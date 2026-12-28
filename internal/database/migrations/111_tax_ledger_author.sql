-- Deleting an account clears its reference on the rows it entered (ON DELETE SET NULL).
-- The tax ledger refused that update, so an account that had entered an expense or a
-- receipt could not be deleted. Payments, invoices and handover protocols already allow
-- it. Here only the clearing itself is allowed: the account must be gone, which it is
-- within the statement that deletes it, and every other column must stay as it is.
CREATE OR REPLACE FUNCTION public.parkrr_guard_tax_ledger() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF parkrr_purge_allowed() THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.created_by IS NOT NULL AND NEW.created_by IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.users WHERE id = OLD.created_by) THEN
        OLD.created_by := NULL;
        -- The whole row is compared, so a column added later is protected as well.
        IF NEW IS NOT DISTINCT FROM OLD THEN
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION '% rows are immutable: create a reversal instead', TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
END;
$$;
