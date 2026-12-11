/**
 * Pure, fail-closed shell command prefix extraction and matching for scoped approval rules.
 * Rejects shell chaining, redirection, subshells, substitutions, path-relative binaries,
 * dangerous environment overrides, and high-risk executables or subcommands.
 * @module @deepseek-ai/dsh-user-approval/command-prefix
 */

/** Result returned when a command yields a safe reusable approval prefix. */
export interface SafeCommandPrefix {
  /** Normalized match pattern (e.g. `"python3"`, `"git status"`, `"pnpm test"`). */
  readonly pattern: string
  /** Concise display label shown in approval buttons and rule tables. */
  readonly displayLabel: string
  /** Resolved executable name without directory prefix. */
  readonly executable: string
  /** Optional safe subcommand for multi-command CLIs (e.g. `"status"` in `"git status"`). */
  readonly subcommand?: string
}

/** Diagnostic result explaining whether a command can safely be remembered as a prefix rule. */
export type CommandPrefixAssessment =
  | { readonly safe: true; readonly prefix: SafeCommandPrefix }
  | { readonly safe: false; readonly reason: string }

/** High-risk executables that must never be auto-approved via prefix rules. */
const BLOCKED_EXECUTABLES = new Set<string>([
  'rm',
  'rmdir',
  'sudo',
  'su',
  'doas',
  'sudoedit',
  'dd',
  'mkfs',
  'fdisk',
  'parted',
  'diskutil',
  'mount',
  'umount',
  'chmod',
  'chown',
  'chgrp',
  'kill',
  'killall',
  'pkill',
  'curl',
  'wget',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'telnet',
  'ftp',
  'eval',
  'exec',
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'pwsh',
  'powershell',
  'cmd',
  'cmd.exe',
  'env',
  'printenv',
  'xargs',
  'osascript',
  'launchctl',
  'systemctl',
  'crontab',
  'shutdown',
  'reboot',
])

/** Multi-subcommand CLIs whose rules must bind to `<executable> <subcommand>`. */
const SUBCOMMAND_EXECUTABLES = new Set<string>([
  'git',
  'pnpm',
  'npm',
  'yarn',
  'bun',
  'uv',
  'pip',
  'pip3',
  'docker',
  'kubectl',
  'gh',
  'cargo',
  'go',
])

/** Subcommands explicitly forbidden from prefix allowlisting per CLI. */
const BLOCKED_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(['push', 'reset', 'clean', 'checkout', 'rebase', 'filter-branch', 'remote', 'config', 'submodule', 'gc']),
  pnpm: new Set(['publish', 'dlx', 'exec', 'config', 'login', 'logout']),
  npm: new Set(['publish', 'exec', 'config', 'login', 'logout', 'token']),
  yarn: new Set(['publish', 'dlx', 'exec', 'config', 'login']),
  bun: new Set(['publish', 'x', 'pm']),
  docker: new Set(['run', 'exec', 'rm', 'rmi', 'system', 'volume', 'cp']),
  kubectl: new Set(['delete', 'apply', 'exec', 'patch', 'edit', 'replace']),
  gh: new Set(['auth', 'secret', 'variable']),
}

/** Sensitive environment variable names whose inline assignment disables safe prefix extraction. */
const BLOCKED_ENV_NAMES = new Set<string>([
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'BASH_ENV',
  'ENV',
  'IFS',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
])

const SAFE_ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=([A-Za-z0-9_./:@-]*)$/
const SAFE_TOKEN_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/
const SAFE_EXECUTABLE_PATH = /^\/[A-Za-z0-9_./+-]+$/

type TokenizeResult =
  | { readonly ok: true; readonly tokens: readonly string[] }
  | { readonly ok: false; readonly reason: string }

/**
 * Tokenize a single simple command while rejecting any shell control operator,
 * redirection, subshell, command/parameter substitution, or multiline input.
 */
function tokenizeSimpleCommand(raw: string): TokenizeResult {
  const command = raw.trim()
  if (command.length === 0) return { ok: false, reason: 'empty command' }
  if (/[\r\n\0]/.test(command)) return { ok: false, reason: 'multiline or NUL command is not allowed' }

  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let hasCurrent = false

  for (let i = 0; i < command.length; i += 1) {
    const ch = command.charAt(i)
    const next = command[i + 1]

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (quote === '"') {
      if (ch === '\\' && next !== undefined) {
        current += next
        i += 1
        continue
      }
      if (ch === '`') return { ok: false, reason: 'backtick command substitution is not allowed' }
      if (ch === '$' && (next === '(' || next === '{')) {
        return { ok: false, reason: 'shell substitution inside quotes is not allowed' }
      }
      if (ch === '"') {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (ch === ' ' || ch === '\t') {
      if (hasCurrent) {
        tokens.push(current)
        current = ''
        hasCurrent = false
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      hasCurrent = true
      continue
    }

    if (ch === '\\') {
      if (next === undefined) return { ok: false, reason: 'trailing escape is not allowed' }
      current += next
      hasCurrent = true
      i += 1
      continue
    }

    // Unquoted shell operators, chaining, redirection, subshells, and substitutions.
    if (
      ch === '&'
      || ch === '|'
      || ch === ';'
      || ch === '>'
      || ch === '<'
      || ch === '`'
      || ch === '('
      || ch === ')'
      || (ch === '$' && (next === '(' || next === '{'))
    ) {
      return { ok: false, reason: `shell metacharacter "${ch}" is not allowed` }
    }

    current += ch
    hasCurrent = true
  }

  if (quote !== null) return { ok: false, reason: 'unterminated quote' }
  if (hasCurrent) tokens.push(current)
  if (tokens.length === 0) return { ok: false, reason: 'empty command' }
  return { ok: true, tokens }
}

type ExecutableResult =
  | { readonly ok: true; readonly executable: string }
  | { readonly ok: false; readonly reason: string }

/** Normalize an executable token into its safe lowercase basename, or reject relative/unsafe executables. */
function normalizeExecutable(token: string): ExecutableResult {
  let name = token
  if (token.includes('/') || token.includes('\\')) {
    if (!SAFE_EXECUTABLE_PATH.test(token)) {
      return { ok: false, reason: 'relative or unsafe executable path cannot be remembered' }
    }
    const parts = token.split('/')
    name = parts[parts.length - 1] ?? ''
  }
  const normalized = name.toLowerCase()
  if (!SAFE_TOKEN_NAME.test(normalized)) {
    return { ok: false, reason: 'executable name contains unsupported characters' }
  }
  return { ok: true, executable: normalized }
}

/**
 * Assess whether a shell command can safely be summarized into a reusable approval prefix.
 * Compound commands, redirects, substitutions, relative scripts, dangerous env vars, and
 * high-risk binaries/subcommands always return `{ safe: false }`.
 * @param command - raw command string from a tool call.
 * @returns either `{ safe: true, prefix }` or `{ safe: false, reason }`.
 */
export function assessCommandPrefix(command: string): CommandPrefixAssessment {
  const tokenized = tokenizeSimpleCommand(command)
  if (!tokenized.ok) return { safe: false, reason: tokenized.reason }

  let index = 0
  while (index < tokenized.tokens.length) {
    const token = tokenized.tokens[index]
    if (token === undefined) break
    const envMatch = SAFE_ENV_ASSIGNMENT.exec(token)
    if (envMatch === null) break
    const envName = envMatch[1] ?? ''
    if (BLOCKED_ENV_NAMES.has(envName.toUpperCase()) || envName.toUpperCase().startsWith('DYLD_')) {
      return { safe: false, reason: `sensitive environment override "${envName}" is not allowed` }
    }
    index += 1
  }

  const execToken = tokenized.tokens[index]
  if (execToken === undefined) return { safe: false, reason: 'missing executable after environment assignments' }
  const normalizedExec = normalizeExecutable(execToken)
  if (!normalizedExec.ok) return { safe: false, reason: normalizedExec.reason }

  const executable = normalizedExec.executable
  if (BLOCKED_EXECUTABLES.has(executable)) {
    return { safe: false, reason: `high-risk executable "${executable}" cannot be remembered` }
  }

  if (SUBCOMMAND_EXECUTABLES.has(executable)) {
    const nextToken = tokenized.tokens[index + 1]
    if (nextToken === undefined) {
      return { safe: false, reason: `subcommand required for "${executable}"` }
    }
    if (nextToken.startsWith('-')) {
      return { safe: false, reason: `flags before subcommand for "${executable}" cannot be remembered` }
    }
    const subcommand = nextToken.toLowerCase()
    if (!SAFE_TOKEN_NAME.test(subcommand)) {
      return { safe: false, reason: `unsafe subcommand "${nextToken}"` }
    }
    if (BLOCKED_SUBCOMMANDS[executable]?.has(subcommand) === true) {
      return { safe: false, reason: `high-risk subcommand "${executable} ${subcommand}" cannot be remembered` }
    }
    const pattern = `${executable} ${subcommand}`
    return {
      safe: true,
      prefix: {
        pattern,
        displayLabel: pattern,
        executable,
        subcommand,
      },
    }
  }

  return {
    safe: true,
    prefix: {
      pattern: executable,
      displayLabel: executable,
      executable,
    },
  }
}

/**
 * Extract a safe approval command prefix or return `undefined` when the command is unsafe.
 * @param command - raw command string.
 * @returns extracted {@link SafeCommandPrefix}, or `undefined` when rejected.
 */
export function extractSafeCommandPrefix(command: string): SafeCommandPrefix | undefined {
  const result = assessCommandPrefix(command)
  return result.safe ? result.prefix : undefined
}

/**
 * Validate a user- or API-supplied command prefix pattern before persisting it as a rule.
 * Ensures even direct HTTP rule creation cannot register blacklisted or compound patterns.
 * @param pattern - candidate prefix pattern (e.g. `"python3"` or `"git status"`).
 * @returns normalized pattern string, or `undefined` when invalid/blocked.
 */
export function validateCommandPrefixPattern(pattern: string): string | undefined {
  const trimmed = pattern.trim()
  if (trimmed.length === 0 || trimmed.length > 96) return undefined
  const assessed = assessCommandPrefix(trimmed)
  if (!assessed.safe) return undefined
  // Reject extra arguments beyond the canonical prefix pattern itself.
  if (assessed.prefix.pattern !== trimmed.toLowerCase()) return undefined
  return assessed.prefix.pattern
}

/**
 * Check whether a live tool call's command safely matches an approved prefix pattern.
 * Always re-runs {@link assessCommandPrefix} on the full command so chaining or injection
 * can never bypass an existing rule.
 * @param command - full runtime command string.
 * @param pattern - persisted safe prefix pattern.
 * @returns `true` only when the command is safe and its extracted prefix equals `pattern`.
 */
export function matchesCommandPrefix(command: string, pattern: string): boolean {
  const safe = extractSafeCommandPrefix(command)
  if (safe === undefined) return false
  return safe.pattern === pattern
}
