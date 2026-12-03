-- Allows deleting orphan Segments and their events after their owning Session row is removed, while preserving
-- append-only and ancestry-immutability protection for every Segment still referenced by an existing Session.
DROP TRIGGER IF EXISTS paths_no_delete;

CREATE TRIGGER paths_no_delete BEFORE DELETE ON segment_paths
WHEN EXISTS (SELECT 1 FROM sessions WHERE head_segment_id = OLD.segment_id)
  OR EXISTS (SELECT 1 FROM segments WHERE parent_id = OLD.segment_id)
BEGIN SELECT RAISE(ABORT, 'segment ancestry is immutable'); END;

DROP TRIGGER IF EXISTS events_no_delete;

CREATE TRIGGER events_no_delete BEFORE DELETE ON events
WHEN EXISTS (
  SELECT 1 FROM sessions s
  JOIN segment_paths p ON p.segment_id = s.head_segment_id
  WHERE p.member_id = OLD.segment_id
)
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
