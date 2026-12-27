-- "Kurz weg" keeps the spot a vehicle gave up for its return. A collected or cancelled
-- vehicle does not return: closing it now clears the reference, this does so for those
-- closed before. Otherwise the spot could never be deleted, and ending the pause put the
-- closed vehicle back on it. No amount depends on this column.
UPDATE vehicle_pauses vp SET prev_spot_id = NULL, updated_at = now()
  FROM vehicles v
 WHERE v.id = vp.vehicle_id AND vp.prev_spot_id IS NOT NULL
   AND v.status IN ('collected', 'cancelled');
