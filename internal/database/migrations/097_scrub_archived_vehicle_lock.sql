-- 096's scrub read persons.anonymized without a lock. Under READ COMMITTED an
-- anonymisation that had updated the person but not yet committed was invisible,
-- and that anonymisation's own sweep of archived vehicles did not see the archive
-- either, so the vehicle kept its identifiers. Every person the scrub decides on
-- (the current owner and the recorded owners of the vehicle's gallery photos and
-- history) is now locked FOR SHARE first, whether anonymised or not: the archive
-- waits for a concurrent anonymisation and then reads its committed result.
CREATE OR REPLACE FUNCTION parkrr_scrub_archived_vehicle() RETURNS trigger AS $$
BEGIN
    PERFORM 1 FROM persons
     WHERE id = NEW.person_id
        OR id IN (SELECT owner_person_id FROM vehicle_photos WHERE vehicle_id = NEW.id AND handover_id IS NULL)
        OR id IN (SELECT owner_person_id FROM vehicle_status_history WHERE vehicle_id = NEW.id)
        OR id IN (SELECT owner_person_id FROM vehicle_pauses WHERE vehicle_id = NEW.id)
        OR id IN (SELECT owner_person_id FROM service_task_log WHERE vehicle_id = NEW.id)
     ORDER BY id
       FOR SHARE;
    IF COALESCE((SELECT anonymized FROM persons WHERE id = NEW.person_id), FALSE) THEN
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
