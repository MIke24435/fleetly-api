-- FLEETLY_DB only. Additive column for the cap used by each headless claim.
-- Not for the update-send database (binding DB).
-- The worker also adds this column when SHARED_VERSION moves to 14.

ALTER TABLE headless_usage_claims ADD COLUMN cap INTEGER;
