-- A photo can be added after a vehicle transfer. Protocol photos belong to
-- the signed handover, while gallery photos follow the vehicle at upload.
DROP TRIGGER capture_vehicle_record_owner ON vehicle_photos;
CREATE TRIGGER capture_vehicle_record_owner BEFORE INSERT ON vehicle_photos
    FOR EACH ROW WHEN (NEW.handover_id IS NULL)
    EXECUTE FUNCTION parkrr_vehicle_record_owner();

CREATE FUNCTION parkrr_handover_photo_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    SELECT person_id INTO STRICT NEW.owner_person_id FROM handover_protocols
      WHERE id = NEW.handover_id AND vehicle_id = NEW.vehicle_id;
    RETURN NEW;
END;
$$;
CREATE TRIGGER capture_handover_photo_owner BEFORE INSERT ON vehicle_photos
    FOR EACH ROW WHEN (NEW.handover_id IS NOT NULL)
    EXECUTE FUNCTION parkrr_handover_photo_owner();

UPDATE vehicle_photos p SET owner_person_id = h.person_id
  FROM handover_protocols h WHERE h.id = p.handover_id AND h.vehicle_id = p.vehicle_id
    AND p.owner_person_id IS DISTINCT FROM h.person_id;
