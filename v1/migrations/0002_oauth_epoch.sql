-- FLEETLY_DB only. Not for the update-send database.
-- oauth_epoch moves only when the license key is rotated, revoked, or
-- restored. Deactivating one AI connection does not move it.
-- The shared migrator applies this same ALTER when the Worker boots, so a
-- database created before the column existed picks it up without this file.

ALTER TABLE licenses ADD COLUMN oauth_epoch INTEGER NOT NULL DEFAULT 0;
