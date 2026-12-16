-- FLEETLY_DB only. Not for the update-send database.
-- oauth_epoch moves only when the license key is rotated, revoked, or
-- restored. Deactivating one AI connection does not move it.
-- The shared migrator applies this same ALTER when SHARED_VERSION moves,
-- so a database that already recorded an older version still gains the column.
-- Sign-in tokens are not tied to a fleet connection, so deactivating one AI
-- does not revoke OAuth refresh tokens.

ALTER TABLE licenses ADD COLUMN oauth_epoch INTEGER NOT NULL DEFAULT 0;
