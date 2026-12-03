-- Delete cold archive tracking belonging to one orphan Segment.
DELETE FROM cold_segments WHERE segment_id = ?;
