-- Delete one orphan leaf Segment that has no remaining child Segment.
DELETE FROM segments WHERE segment_id = ?;
