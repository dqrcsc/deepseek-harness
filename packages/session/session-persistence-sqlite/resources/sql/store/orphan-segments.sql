-- List Segments no longer referenced by any remaining Session, with parent link and optional cold archive filename.
SELECT s.segment_id, s.parent_id, c.archive
FROM segments s
LEFT JOIN cold_segments c ON c.segment_id = s.segment_id
WHERE s.segment_id NOT IN (
  SELECT p.member_id FROM sessions n JOIN segment_paths p ON p.segment_id = n.head_segment_id
)
ORDER BY s.segment_id DESC;
