/**
 * Authenticated Host HTTP routes serving persistent artifact snapshots,
 * revision diffs, historical blob reads, and safe restore with pre-restore backup.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace-changes/artifact-snapshots'

/** Authenticated GET route listing artifact revisions for a Session (and optional file path). */
export const ARTIFACTS_REVISIONS_PATH = '/api/artifacts.revisions'

/** Authenticated GET route streaming raw bytes of one historical artifact revision. */
export const ARTIFACTS_BLOB_PATH = '/api/artifacts.blob'

/** Authenticated GET route returning unified text diff between two revisions (or revision vs `'current'`). */
export const ARTIFACTS_DIFF_PATH = '/api/artifacts.diff'

/** Authenticated POST route restoring a historical revision after creating a pre-restore backup. */
export const ARTIFACTS_RESTORE_PATH = '/api/artifacts.restore'

function jsonNoStore(payload: unknown, status = 200): Response {
  return Response.json(payload, { status, headers: { 'cache-control': 'no-store' } })
}

/**
 * Mount the artifact-snapshot HTTP routes inside Connection's authentication fence.
 * Routes degrade cleanly with 503 when `artifactSnapshots` is not mounted in a composition.
 * @param ctx - Host context carrying `connection` and optional `artifactSnapshots`.
 */
export function registerArtifactSnapshotRoutes(ctx: Context): void {
  ctx.connection.fetch.register({
    path: ARTIFACTS_REVISIONS_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const snapshots = ctx.get('artifactSnapshots')
      if (snapshots === undefined) return jsonNoStore({ files: [], revisions: [] })
      const query = new URL(request.url).searchParams
      const sessionId = query.get('sessionId')
      if (!sessionId) return new Response('Missing sessionId.', { status: 400 })
      const filePath = query.get('path')
      if (filePath !== null && filePath !== '') {
        const revisions = await snapshots.listRevisions(sessionId as SessionId, filePath)
        return jsonNoStore({ revisions })
      }
      const files = await snapshots.listFiles(sessionId as SessionId)
      return jsonNoStore({ files })
    },
  })

  ctx.connection.fetch.register({
    path: ARTIFACTS_BLOB_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const snapshots = ctx.get('artifactSnapshots')
      if (snapshots === undefined) return new Response('Artifact snapshots unavailable.', { status: 503 })
      const query = new URL(request.url).searchParams
      const sessionId = query.get('sessionId')
      const revisionId = query.get('revisionId')
      if (!sessionId || !revisionId) return new Response('Missing sessionId or revisionId.', { status: 400 })
      const data = await snapshots.readRevisionBytes(sessionId as SessionId, revisionId)
      if (data === undefined) return new Response('Artifact revision unavailable.', { status: 404 })
      const fileName = data.revision.path.split('/').at(-1) ?? 'artifact'
      const body = new Uint8Array(data.bytes)
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': data.revision.binary ? 'application/octet-stream' : 'text/plain; charset=utf-8',
          'content-disposition': `attachment; filename="${fileName.replace(/["\\\r\n]/g, '_')}"`,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        },
      })
    },
  })

  ctx.connection.fetch.register({
    path: ARTIFACTS_DIFF_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const snapshots = ctx.get('artifactSnapshots')
      if (snapshots === undefined) return new Response('Artifact snapshots unavailable.', { status: 503 })
      const query = new URL(request.url).searchParams
      const sessionId = query.get('sessionId')
      const fromId = query.get('from')
      const toId = query.get('to') ?? 'current'
      if (!sessionId || !fromId) return new Response('Missing sessionId or from revision.', { status: 400 })
      const diff = await snapshots.diffRevisions(sessionId as SessionId, fromId, toId)
      if (diff === undefined) return new Response('Artifact revision diff unavailable.', { status: 404 })
      return jsonNoStore(diff)
    },
  })

  ctx.connection.fetch.register({
    path: ARTIFACTS_RESTORE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const snapshots = ctx.get('artifactSnapshots')
      if (snapshots === undefined) return new Response('Artifact snapshots unavailable.', { status: 503 })
      let payload: unknown
      try {
        payload = await request.json()
      } catch (error: unknown) {
        // Malformed JSON request body returns 400 cleanly.
        void error
        return new Response('Invalid JSON body.', { status: 400 })
      }
      if (typeof payload !== 'object' || payload === null) return new Response('Invalid restore payload.', { status: 400 })
      const record = payload as Record<string, unknown>
      if (typeof record.sessionId !== 'string' || typeof record.revisionId !== 'string'
        || record.sessionId === '' || record.revisionId === '') {
        return new Response('Missing sessionId or revisionId.', { status: 400 })
      }
      try {
        const result = await snapshots.restoreRevision(record.sessionId as SessionId, record.revisionId)
        return jsonNoStore(result)
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        return jsonNoStore({ error: message }, 409)
      }
    },
  })
}
