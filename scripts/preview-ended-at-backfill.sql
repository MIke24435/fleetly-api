-- Read-only preview of the licenses the shared migration would stamp.
-- The migration sets ended_at to the time it runs, only where ended_at is
-- null and status is not active. The sweeper then shreds that license 90
-- days after ended_at. This statement does not write.
-- Review the rows before the production migration.

SELECT id, status, created_at, ended_at, shred_state
FROM licenses
WHERE ended_at IS NULL AND status != 'active'
ORDER BY created_at, id
