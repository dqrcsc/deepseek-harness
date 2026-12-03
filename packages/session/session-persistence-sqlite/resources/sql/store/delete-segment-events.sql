-- Delete events belonging to one orphan Segment.
DELETE FROM events WHERE segment_id = ?;
