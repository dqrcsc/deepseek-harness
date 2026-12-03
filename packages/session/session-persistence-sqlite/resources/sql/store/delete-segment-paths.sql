-- Delete path rows belonging to one orphan leaf Segment.
DELETE FROM segment_paths WHERE segment_id = ?;
