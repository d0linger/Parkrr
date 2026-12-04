-- Leave earlier unowned events unattributed rather than assuming the present
-- holder owned the vehicle throughout its history. The primary audit stays intact.
ALTER TABLE audit_log ADD COLUMN vehicle_owner_id BIGINT;
ALTER TABLE audit_log ADD COLUMN vehicle_previous_owner_id BIGINT;
CREATE INDEX idx_audit_vehicle_owner ON audit_log(vehicle_owner_id) WHERE vehicle_owner_id IS NOT NULL;
CREATE INDEX idx_audit_vehicle_previous_owner ON audit_log(vehicle_previous_owner_id) WHERE vehicle_previous_owner_id IS NOT NULL;

CREATE FUNCTION parkrr_vehicle_audit_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.changes #>> '{person_id,old}' IS NOT NULL THEN
        NEW.vehicle_previous_owner_id := (NEW.changes #>> '{person_id,old}')::bigint;
    END IF;
    IF NEW.changes #>> '{person_id,new}' IS NOT NULL THEN
        NEW.vehicle_owner_id := (NEW.changes #>> '{person_id,new}')::bigint;
    ELSE
        SELECT person_id INTO NEW.vehicle_owner_id FROM vehicles WHERE id = NEW.entity_id FOR SHARE;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER capture_vehicle_audit_owner BEFORE INSERT ON audit_log
    FOR EACH ROW WHEN (NEW.entity = 'vehicle' AND NEW.entity_id IS NOT NULL)
    EXECUTE FUNCTION parkrr_vehicle_audit_owner();

-- These export sections also carry dated, free-text or binary information.
-- Capture ownership at creation, serialized with reassignment.
CREATE FUNCTION parkrr_vehicle_record_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    SELECT person_id INTO STRICT NEW.owner_person_id FROM vehicles WHERE id = NEW.vehicle_id FOR SHARE;
    RETURN NEW;
END;
$$;
DO $$
DECLARE
    relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['vehicle_photos', 'vehicle_status_history', 'service_task_log',
                                    'vehicle_pauses', 'vehicle_rate_changes', 'contract_end_notices']
    LOOP
        EXECUTE format('ALTER TABLE %I ADD COLUMN owner_person_id BIGINT', relation);
        EXECUTE format('CREATE INDEX ON %I (owner_person_id) WHERE owner_person_id IS NOT NULL', relation);
        EXECUTE format('CREATE TRIGGER capture_vehicle_record_owner BEFORE INSERT ON %I
            FOR EACH ROW EXECUTE FUNCTION parkrr_vehicle_record_owner()', relation);
    END LOOP;
END;
$$;

-- Handover photos have an independent, recorded historical owner.
UPDATE vehicle_photos p SET owner_person_id = h.person_id
  FROM handover_protocols h WHERE h.id = p.handover_id AND h.person_id IS NOT NULL;
