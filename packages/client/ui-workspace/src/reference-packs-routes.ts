/**
 * Authenticated Host HTTP routes reading and updating read-only Workspace
 * reference directory packs (`ctx.workspaceReferencePacks`).
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { WorkspaceReferencePackInput } from '@deepseek-ai/dsh-workspace/reference-packs'

/** Authenticated GET/PUT route reading or saving reference directories for one Workspace. */
export const WORKSPACE_REFERENCE_PACKS_PATH = '/api/workspace.referencePacks'

function jsonNoStore(payload: unknown, status = 200): Response {
  return Response.json(payload, { status, headers: { 'cache-control': 'no-store' } })
}

function parseEntryInputs(raw: unknown): WorkspaceReferencePackInput[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const result: WorkspaceReferencePackInput[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return undefined
    const candidate = item as Record<string, unknown>
    if (typeof candidate.path !== 'string') return undefined
    result.push({
      ...(typeof candidate.id === 'string' ? { id: candidate.id } : {}),
      path: candidate.path,
      ...(typeof candidate.label === 'string' ? { label: candidate.label } : {}),
      ...(typeof candidate.description === 'string' ? { description: candidate.description } : {}),
    })
  }
  return result
}

/**
 * Mount authenticated Workspace reference-pack HTTP routes inside `ctx.connection.fetch`.
 * @param ctx - Host context carrying `connection` and optional `workspaceReferencePacks`.
 */
export function registerWorkspaceReferencePackRoutes(ctx: Context): void {
  ctx.connection.fetch.register({
    path: WORKSPACE_REFERENCE_PACKS_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const service = ctx.get('workspaceReferencePacks')
      if (service === undefined) {
        return jsonNoStore({ available: false, entries: [] }, request.method === 'GET' ? 200 : 503)
      }
      if (request.method === 'GET') {
        const workspacePath = new URL(request.url).searchParams.get('workspacePath')
        if (!workspacePath) return jsonNoStore({ error: 'Missing workspacePath.' }, 400)
        try {
          const entries = await service.inspectForWorkspace(workspacePath)
          return jsonNoStore({ available: true, workspacePath, entries })
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          const isValidation = error instanceof Error && error.name === 'WorkspaceReferencePackError'
          return jsonNoStore({ error: message }, isValidation ? 400 : 500)
        }
      }

      let body: unknown
      try {
        body = await request.json()
      } catch (error: unknown) {
        void error
        return jsonNoStore({ error: 'Invalid JSON request body.' }, 400)
      }
      if (typeof body !== 'object' || body === null) {
        return jsonNoStore({ error: 'Expected JSON object.' }, 400)
      }
      const record = body as Record<string, unknown>
      const workspacePath = typeof record.workspacePath === 'string' ? record.workspacePath : ''
      const entries = parseEntryInputs(record.entries)
      if (workspacePath === '' || entries === undefined) {
        return jsonNoStore({ error: 'Expected workspacePath and entries array.' }, 400)
      }
      try {
        const updated = await service.setForWorkspace(workspacePath, entries)
        return jsonNoStore({ available: true, workspacePath, entries: updated })
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        const isValidation = error instanceof Error && error.name === 'WorkspaceReferencePackError'
        return jsonNoStore({ error: message }, isValidation ? 400 : 500)
      }
    },
  })
}
