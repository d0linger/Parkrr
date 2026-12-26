-- "Kurz weg" with the spot given up: how large the plan drew the vehicle when it left (its own
-- length and width, else its tariff's, else its type's). If it is not that large any more when it
-- comes back, it is not put back on that spot by itself: the spot still has the former size, and
-- whether the new one fits there, between walls and areas, only the plan can tell.
-- NULL: nobody noted it, the pause began under an older version.
ALTER TABLE vehicle_pauses
    ADD COLUMN IF NOT EXISTS prev_length_m NUMERIC(6,2),
    ADD COLUMN IF NOT EXISTS prev_width_m  NUMERIC(6,2);

-- Pauses that run while this version arrives: the size of today. What changed before cannot be
-- told any more, what changes from now on can. A vehicle with neither a size of its own nor one of
-- its tariff stays unknown.
UPDATE vehicle_pauses p
   SET prev_length_m = COALESCE(v.length_m, c.default_length_m),
       prev_width_m  = COALESCE(v.width_m, c.default_width_m)
  FROM vehicles v
  JOIN categories c ON c.id = v.category_id
 WHERE v.id = p.vehicle_id AND NOT p.ended AND p.prev_spot_id IS NOT NULL;
