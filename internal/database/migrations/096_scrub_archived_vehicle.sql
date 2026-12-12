-- A vehicle that is archived AFTER its owner was anonymised loses its identifiers
-- as well (label, plate, notes, gallery photos and history notes written while an
-- anonymised person owned it). The erasure itself handles vehicles that are already
-- archived; active vehicles keep label and plate because they still stand in the
-- hall. Every archive path (settlement, closure, agreements, manual) goes through
-- this trigger, so none of them can skip it.
CREATE OR REPLACE FUNCTION parkrr_scrub_archived_vehicle() RETURNS trigger AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM persons WHERE id = NEW.person_id AND anonymized) THEN
        NEW.label := 'Anonymisiert';
        NEW.license_plate := '';
        NEW.notes := '';
    END IF;
    DELETE FROM vehicle_photos
     WHERE vehicle_id = NEW.id AND handover_id IS NULL
       AND owner_person_id IN (SELECT id FROM persons WHERE anonymized);
    UPDATE vehicle_status_history SET note = ''
     WHERE vehicle_id = NEW.id AND note <> ''
       AND owner_person_id IN (SELECT id FROM persons WHERE anonymized);
    UPDATE vehicle_pauses SET note = ''
     WHERE vehicle_id = NEW.id AND note <> ''
       AND owner_person_id IN (SELECT id FROM persons WHERE anonymized);
    UPDATE service_task_log SET note = ''
     WHERE vehicle_id = NEW.id AND note <> ''
       AND owner_person_id IN (SELECT id FROM persons WHERE anonymized);
    RETURN NEW;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_scrub_archived_vehicle ON vehicles;
CREATE TRIGGER trg_scrub_archived_vehicle
    BEFORE UPDATE OF archived ON vehicles
    FOR EACH ROW WHEN (NEW.archived AND NOT OLD.archived)
    EXECUTE FUNCTION parkrr_scrub_archived_vehicle();
