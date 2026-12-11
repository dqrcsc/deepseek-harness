/** Composer adapter for one pending tool-approval waterfall, with optional safe prefix memory. */
import { useEffect, useState } from 'react'
import type { ApprovalComposerProps, ApprovalRememberAction } from './contract/slots.ts'

interface ApprovalInspectionResponse {
  readonly canRemember?: boolean
  readonly scopeWorkspaceAvailable?: boolean
  readonly workspaceRoot?: string
  readonly toolName?: string
  readonly matchKind?: 'command-prefix' | 'tool-exact'
  readonly pattern?: string
  readonly displayLabel?: string
  readonly maxSandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
}

function apiUrl(path: string): string {
  return new URL(path, typeof document === 'undefined' ? 'http://localhost/' : document.baseURI).toString()
}

/**
 * Render the shared card using the tool approval's one-shot decision policy,
 * plus optional session/workspace remember choices when Host inspection verifies a safe prefix.
 * @param props Selector-matched request and standard Slot props.
 * @returns The approval composer takeover.
 */
export function ApprovalPanel(props: ApprovalComposerProps) {
  const approval = props.matched
  const [inspection, setInspection] = useState<ApprovalInspectionResponse | null>(null)

  useEffect(() => {
    setInspection(null)
    if (typeof fetch !== 'function' || approval.callId === undefined) return
    let active = true
    const query = new URLSearchParams({
      sessionId: String(approval.sessionId),
      callId: String(approval.callId),
    })
    void fetch(apiUrl(`api/approval.rules/inspect?${query.toString()}`), {
      method: 'GET',
      credentials: 'same-origin',
    })
      .then(async (res) => {
        if (!res.ok) return
        const data = (await res.json()) as ApprovalInspectionResponse
        if (!active) return
        if (data.canRemember === true && typeof data.pattern === 'string' && data.pattern.length > 0) {
          setInspection(data)
        }
      })
      .catch((error: unknown) => {
        // Inspection failure degrades cleanly to the baseline one-shot approval buttons.
        void error
      })
    return () => { active = false }
  }, [approval.key, approval.sessionId, approval.callId])

  const extraActions: ApprovalRememberAction[] = []
  if (inspection?.canRemember === true && typeof inspection.pattern === 'string' && inspection.pattern.length > 0) {
    const pattern = inspection.pattern
    const labelPattern = inspection.displayLabel ?? pattern
    const matchKind = inspection.matchKind ?? 'command-prefix'
    const saveAndAllow = async (scope: 'session' | 'workspace'): Promise<void> => {
      const res = await fetch(apiUrl('api/approval.rules'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope,
          sessionId: String(approval.sessionId),
          ...(scope === 'workspace' && inspection.workspaceRoot !== undefined
            ? { workspaceRoot: inspection.workspaceRoot }
            : {}),
          toolName: inspection.toolName ?? approval.toolName,
          matchKind,
          pattern,
          ...(inspection.maxSandboxMode === undefined ? {} : { maxSandboxMode: inspection.maxSandboxMode }),
        }),
      })
      if (!res.ok) {
        throw new Error('failed to persist approval prefix rule')
      }
      await approval.answer('allowed-once')
    }

    extraActions.push({
      id: 'session',
      label: props.t('rememberSession', { pattern: labelPattern }),
      onSelect: () => saveAndAllow('session'),
    })
    if (inspection.scopeWorkspaceAvailable === true && typeof inspection.workspaceRoot === 'string') {
      extraActions.push({
        id: 'workspace',
        label: props.t('rememberWorkspace', { pattern: labelPattern }),
        onSelect: () => saveAndAllow('workspace'),
      })
    }
  }

  const reason = approval.displayReason === undefined ? approval.reason : props.resolveReason(approval.displayReason)
  return props.renderFactorySlot('conversation.approval.card', {
    requestKey: approval.key,
    title: reason ?? props.t('escalation', { toolName: approval.toolName }),
    ...(approval.callId === undefined ? {} : { callId: approval.callId }),
    canAnswer: () => approval.answerable,
    onAllow: () => approval.answer('allowed-once'),
    onReject: () => approval.answer('rejected'),
    ...(extraActions.length > 0 ? { extraActions } : {}),
  })
}
