/**
 * Schema version 3 to 4: replaces `paths_no_delete` and `events_no_delete` so
 * unreferenced orphan Segments may be cleaned up after their Session row is
 * deleted, while keeping every Segment referenced by an existing Session immutable. @module
 */
import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './types.ts'

const V3_TABLES = ['events', 'segment_paths', 'segments', 'sessions', 'cold_segments']

/** Upgrades a version 3 Segment database to version 4 in place. */
export const orphanDelete: Migration = {
  from: 3,
  to: 4,
  apply(db: DatabaseSync, { sql }): void {
    const present = new Set(db.prepare(sql.text('upgrade/3-to-4/table-names')).all().map(row => row.name))
    if (!V3_TABLES.every(name => present.has(name))) {
      throw new Error('schema version 3 is stored without the cold-storage tables')
    }
    db.exec(sql.text('upgrade/3-to-4/allow-orphan-delete'))
  },
}
