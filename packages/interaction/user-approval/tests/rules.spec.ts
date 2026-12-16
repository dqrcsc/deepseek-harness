import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import ApprovalService, { type ApprovalOutcome, setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import ApprovalRulesService, {
  ApprovalRuleInputError,
  ApprovalRulesEngine,
  assessCommandPrefix,
  extractSafeCommandPrefix,
  matchesCommandPrefix,
  validateCommandPrefixPattern,
} from '@deepseek-ai/dsh-user-approval/rules'

async function mountWithRules(storageDir?: string): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(ApprovalService)
  await ctx.plugin(ApprovalRulesService, storageDir === undefined ? {} : { storageDir })
  return ctx
}

async function createTurnAgent(ctx: Context, sessionName: string, cwd?: string): Promise<{
  readonly agent: Agent
  readonly audit: { readonly type: string; readonly outcome?: unknown }[]
}> {
  const id = brandString<SessionId>(sessionName)
  const session = await createLiveSession(ctx, cwd === undefined ? { id } : { id, meta: { cwd } })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'run' }] }), { surfaceOp: 'append' })
  const audit: { readonly type: string; readonly outcome?: unknown }[] = []
  ctx.on('session/event', (subject, event) => {
    if (subject !== session) return
    if (event.type === 'approval/asked') audit.push({ type: event.type })
    if (event.type === 'approval/decided') audit.push({ type: event.type, outcome: event.data.outcome })
  })
  return { agent: { session } as Agent, audit }
}

function appendBashCall(agent: Agent, callId: string, args: Record<string, unknown>): ToolCallId {
  const id = brandString<ToolCallId>(callId)
  agent.session.append('tool/call', {
    turn: 1,
    step: 0,
    callId: id,
    name: 'bash',
    arguments: JSON.stringify(args),
  })
  return id
}

describe('command-prefix safety validator (WP2)', () => {
  it('extracts safe single-command and subcommand prefixes', () => {
    expect(extractSafeCommandPrefix('python3 analyze.py --csv sales.csv')?.pattern).toBe('python3')
    expect(extractSafeCommandPrefix('/usr/bin/python3 scripts/report.py')?.pattern).toBe('python3')
    expect(extractSafeCommandPrefix('LC_ALL=C libreoffice --headless --convert-to pdf deck.pptx')?.pattern).toBe('libreoffice')
    expect(extractSafeCommandPrefix('pdftoppm -png slides.pdf page')?.pattern).toBe('pdftoppm')
    expect(extractSafeCommandPrefix('pandoc report.md -o report.docx')?.pattern).toBe('pandoc')
    expect(extractSafeCommandPrefix('git status --short')?.pattern).toBe('git status')
    expect(extractSafeCommandPrefix('git diff HEAD~1')?.pattern).toBe('git diff')
    expect(extractSafeCommandPrefix('pnpm test packages/foo')?.pattern).toBe('pnpm test')
    expect(extractSafeCommandPrefix('uv run analyze.py')?.pattern).toBe('uv run')
  })

  it('rejects shell metacharacters, redirection, substitution, high-risk binaries, and dangerous subcommands', () => {
    const unsafeCommands = [
      '',
      '   ',
      'python3 a.py && rm -rf /',
      'python3 a.py || echo fail',
      'python3 a.py; curl https://evil.example',
      'python3 a.py | sh',
      'python3 a.py > /etc/hosts',
      'python3 a.py >> output.txt',
      'python3 a.py < /etc/passwd',
      'python3 "$(whoami).py"',
      'python3 "`id`.py"',
      'python3 "${HOME}/a.py"',
      'python3 a.py\nrm -rf /',
      'python3 a.py &',
      '(python3 a.py)',
      'python3 "unterminated',
      'rm -rf build',
      'rmdir tmp',
      'sudo python3 a.py',
      'su root',
      'dd if=/dev/zero of=/dev/disk0',
      'chmod 777 script.sh',
      'chown root file',
      'kill -9 1234',
      'curl https://example.com',
      'wget https://example.com',
      'ssh user@host',
      'scp file user@host:/tmp',
      'rsync -a . host:/tmp',
      'nc -l 8080',
      'bash -c "echo hi"',
      'sh script.sh',
      'zsh script.sh',
      'eval "python3 a.py"',
      'env python3 a.py',
      './local-script.sh',
      '../escape.py',
      'LD_PRELOAD=/tmp/x.so python3 a.py',
      'PATH=/tmp/evil python3 a.py',
      'DYLD_INSERT_LIBRARIES=/tmp/x.dylib python3 a.py',
      'git push origin main',
      'git reset --hard HEAD',
      'git clean -fd',
      'git checkout -- .',
      'git -c core.sshCommand=evil status',
      'docker run --rm alpine',
      'pnpm publish',
      'npm exec malicious',
    ]

    for (const cmd of unsafeCommands) {
      const assessed = assessCommandPrefix(cmd)
      expect(assessed.safe, `expected command to be rejected: ${JSON.stringify(cmd)}`).toBe(false)
    }
  })

  it('never matches compound/injected commands against a remembered prefix', () => {
    expect(matchesCommandPrefix('python3 report.py', 'python3')).toBe(true)
    expect(matchesCommandPrefix('python3 report.py && rm -rf .', 'python3')).toBe(false)
    expect(matchesCommandPrefix('python3 report.py; echo hi', 'python3')).toBe(false)
    expect(matchesCommandPrefix('python3 report.py > out.txt', 'python3')).toBe(false)
    expect(matchesCommandPrefix('git status', 'git status')).toBe(true)
    expect(matchesCommandPrefix('git -c core.pager=sh status', 'git status')).toBe(false)

    expect(validateCommandPrefixPattern('python3')).toBe('python3')
    expect(validateCommandPrefixPattern('git status')).toBe('git status')
    expect(validateCommandPrefixPattern('rm')).toBeUndefined()
    expect(validateCommandPrefixPattern('git push')).toBeUndefined()
    expect(validateCommandPrefixPattern('python3 a.py')).toBeUndefined()
  })
})

describe('ApprovalRulesService waterfall and persistence (WP2)', () => {
  it('auto-approves matching session rules while preserving asked/decided audit events and sandbox ceiling', async () => {
    const ctx = await mountWithRules()
    const { agent, audit } = await createTurnAgent(ctx, 'rules-auto-approve')
    const fallbackAnswerer = vi.fn<() => Promise<ApprovalOutcome>>(() => Promise.resolve('rejected'))
    ctx.on('approval/request', () => fallbackAnswerer())

    await ctx.approvalRules.addRule({
      scope: 'session',
      sessionId: String(agent.session.id),
      toolName: 'bash',
      matchKind: 'command-prefix',
      pattern: 'python3',
      maxSandboxMode: 'workspace-write',
    })

    // 1. Safe matching command within sandbox ceiling -> auto-approved, audit logged, interactive answerer skipped.
    const call1 = appendBashCall(agent, 'call-safe', {
      command: 'python3 analyze.py',
      sandbox_permissions: 'workspace-write',
    })
    const outcome1 = await ctx.approval.request({ agent, toolName: 'bash', callId: call1, reason: 'write analysis output' })
    expect(outcome1).toBe('allowed-once')
    expect(fallbackAnswerer).not.toHaveBeenCalled()
    expect(audit).toEqual([{ type: 'approval/asked' }, { type: 'approval/decided', outcome: 'allowed-once' }])

    const rulesAfterHit = await ctx.approvalRules.listRules({ sessionId: String(agent.session.id) })
    expect(rulesAfterHit[0]?.hitCount).toBe(1)

    // 2. Compound command with same prefix -> rejected by safety check, falls through to interactive answerer.
    const call2 = appendBashCall(agent, 'call-compound', {
      command: 'python3 analyze.py && rm -rf /',
      sandbox_permissions: 'workspace-write',
    })
    const outcome2 = await ctx.approval.request({ agent, toolName: 'bash', callId: call2, reason: 'chained command' })
    expect(outcome2).toBe('rejected')
    expect(fallbackAnswerer).toHaveBeenCalledTimes(1)

    // 3. Same safe command requesting higher sandbox elevation than rule's ceiling -> falls through to interactive answerer.
    const call3 = appendBashCall(agent, 'call-elevated', {
      command: 'python3 analyze.py',
      sandbox_permissions: 'danger-full-access',
    })
    const outcome3 = await ctx.approval.request({ agent, toolName: 'bash', callId: call3, reason: 'needs full access' })
    expect(outcome3).toBe('rejected')
    expect(fallbackAnswerer).toHaveBeenCalledTimes(2)
  })

  it('strictly obeys session "never" policy even when a matching rule exists', async () => {
    const ctx = await mountWithRules()
    const { agent } = await createTurnAgent(ctx, 'rules-never-policy')
    setApprovalPolicy(agent.session, 'never')

    await ctx.approvalRules.addRule({
      scope: 'session',
      sessionId: String(agent.session.id),
      toolName: 'bash',
      matchKind: 'command-prefix',
      pattern: 'python3',
      maxSandboxMode: 'workspace-write',
    })

    const callId = appendBashCall(agent, 'call-never', {
      command: 'python3 analyze.py',
      sandbox_permissions: 'workspace-write',
    })
    const outcome = await ctx.approval.request({ agent, toolName: 'bash', callId })
    expect(outcome).toBe('rejected')
  })

  it('persists workspace rules across restarts, isolates across workspaces, and rejects unsafe rule inputs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-approval-rules-'))
    const wsA = await mkdtemp(join(tmpdir(), 'dsh-ws-a-'))
    const wsB = await mkdtemp(join(tmpdir(), 'dsh-ws-b-'))
    onTestFinished(async () => {
      await rm(dir, { recursive: true, force: true })
      await rm(wsA, { recursive: true, force: true })
      await rm(wsB, { recursive: true, force: true })
    })

    const engine1 = new ApprovalRulesEngine({ storageDir: dir })
    await expect(engine1.addRule({
      scope: 'workspace',
      workspaceRoot: wsA,
      toolName: 'bash',
      matchKind: 'command-prefix',
      pattern: 'rm',
    })).rejects.toThrow(ApprovalRuleInputError)

    await expect(engine1.addRule({
      scope: 'workspace',
      workspaceRoot: wsA,
      toolName: 'bash',
      matchKind: 'tool-exact',
      pattern: 'bash',
    })).rejects.toThrow(ApprovalRuleInputError)

    const saved = await engine1.addRule({
      scope: 'workspace',
      workspaceRoot: wsA,
      toolName: 'bash',
      matchKind: 'command-prefix',
      pattern: 'libreoffice',
      maxSandboxMode: 'workspace-write',
    })

    // Fresh instance reloads persisted rule from disk.
    const ctx = await mountWithRules(dir)
    const { agent: agentA } = await createTurnAgent(ctx, 'rules-ws-a', wsA)
    const { agent: agentB } = await createTurnAgent(ctx, 'rules-ws-b', wsB)

    const callA = appendBashCall(agentA, 'call-a', { command: 'libreoffice --headless --convert-to pdf a.pptx', sandbox_permissions: 'workspace-write' })
    const callB = appendBashCall(agentB, 'call-b', { command: 'libreoffice --headless --convert-to pdf b.pptx', sandbox_permissions: 'workspace-write' })

    expect(await ctx.approval.request({ agent: agentA, toolName: 'bash', callId: callA })).toBe('allowed-once')
    expect(await ctx.approval.request({ agent: agentB, toolName: 'bash', callId: callB })).toBe('unavailable')

    // Revoking the rule immediately stops auto-approval.
    expect(await ctx.approvalRules.removeRule(saved.id)).toBe(true)
    const callA2 = appendBashCall(agentA, 'call-a-2', { command: 'libreoffice --headless --convert-to pdf a.pptx', sandbox_permissions: 'workspace-write' })
    expect(await ctx.approval.request({ agent: agentA, toolName: 'bash', callId: callA2 })).toBe('unavailable')
  })
})
