import { posix } from 'node:path'
import type { ExecResult, FileEntry } from '@paddockai/server'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { toRuntimeExecutionHostId } from '../../../shared/execution-host/execution-host'
import { RuntimeError, type RuntimeContext } from '../context'

export function scope(ctx: RuntimeContext): string {
  ctx.signal.throwIfAborted()
  if (!ctx.agentId || ctx.agent.id !== ctx.agentId || !ctx.userId || !ctx.projectId) {
    throw new RuntimeError('forbidden', 'Invalid workspace owner.')
  }
  return JSON.stringify([ctx.userId, ctx.projectId, ctx.agentId])
}

export function invalid(message = 'Invalid workspace parameters.'): never {
  throw new RuntimeError('invalid_params', message)
}

export function unsupported(message: string): never {
  throw new RuntimeError('unsupported', message)
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    invalid()
  }
  return parsed.data
}

export function params(ctx: RuntimeContext, value: unknown): Record<string, unknown> {
  scope(ctx)
  const input = parse(z.record(z.string(), z.unknown()), value ?? {})
  for (const key of ['expectedExecutionHostId', 'executionHostId', 'hostId', 'repoHostId']) {
    const host = input[key]
    if (host != null && host !== 'local' && host !== toRuntimeExecutionHostId(ctx.agentId)) {
      throw new RuntimeError('forbidden', 'This request targets another host.')
    }
  }
  if (
    (input.agentId != null && input.agentId !== ctx.agentId) ||
    input.expectedSshTargetId != null ||
    input.expectedSshConnectionGeneration != null ||
    input.connectionId != null
  ) {
    throw new RuntimeError('forbidden', 'This request targets another agent.')
  }
  return input
}

export const selector = lazyZodSchema(() => z.string().min(1).max(4400))

export function relativePath(value: string, allowRoot = false): string {
  if (allowRoot && (value === '' || value === '.')) {
    return '.'
  }
  const parts = value.split('/')
  if (
    value.length > 4096 ||
    parts.length > 96 ||
    /[\p{Cc}\\]|^[a-zA-Z]:|:\/\//u.test(value) ||
    parts.some(
      (part) => !part || part === '.' || part === '..' || part === '.git' || part === '.paddock'
    )
  ) {
    invalid('Path is outside the accessible workspace.')
  }
  return value
}

export function inside(root: string, path: string): string {
  if (path === root) {
    return '.'
  }
  if (!path.startsWith(`${root}/`)) {
    invalid('Path is outside the workspace.')
  }
  return relativePath(path.slice(root.length + 1))
}

export function directoryInput(root: string, value: string): string {
  if (value === '~' || value === '~/') {
    return '.'
  }
  if (posix.isAbsolute(value)) {
    return inside(root, value.replace(/\/$/, ''))
  }
  return relativePath(value.replace(/^~\//, '').replace(/\/$/, ''), true)
}

export async function run(
  ctx: RuntimeContext,
  cwd: string,
  command: string[],
  ignorePaths?: string
): Promise<ExecResult> {
  scope(ctx)
  const result = await ctx.agent.exec.run(
    {
      cwd: relativePath(cwd, true),
      command,
      ...(ignorePaths === undefined ? {} : { stdin: ignorePaths }),
      timeoutSeconds: 30,
      env: {
        LC_ALL: 'C',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_LAZY_FETCH: '1',
        // check-ignore rejects literal pathspec magic; its validated stdin entries all start with ./.
        GIT_LITERAL_PATHSPECS: ignorePaths === undefined ? '1' : '0'
      }
    },
    { signal: ctx.signal }
  )
  if (result.truncated) {
    throw new RuntimeError('result_too_large', 'Sandbox command output exceeded its limit.')
  }
  if (result.signal || result.exitCode == null) {
    throw new RuntimeError('command_failed', 'Sandbox command did not finish.')
  }
  return result
}

export function git(
  ctx: RuntimeContext,
  cwd: string,
  args: readonly string[],
  ignorePaths?: string
): Promise<ExecResult> {
  const command = [
    'git',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'protocol.allow=never',
    ...args
  ]
  return run(ctx, cwd, command, ignorePaths)
}

export function stdout(result: ExecResult, error: string): string {
  if (result.exitCode !== 0) {
    throw new RuntimeError('command_failed', error)
  }
  return result.stdout
}

export async function sandboxRoot(ctx: RuntimeContext): Promise<string> {
  const root = stdout(
    await run(ctx, '.', ['pwd', '-P']),
    'Cannot locate the agent workspace.'
  ).replace(/\n$/, '')
  if (
    root === '/' ||
    !posix.isAbsolute(root) ||
    posix.normalize(root) !== root ||
    /[\p{Cc}\\]/u.test(root)
  ) {
    throw new RuntimeError('unavailable', 'The agent has no usable workspace root.')
  }
  return root
}

// The SDK also accepts absolute sandbox paths; only issue workspace-relative requests after checking the physical path.
export async function verifyPaths(
  ctx: RuntimeContext,
  root: string,
  paths: string[]
): Promise<void> {
  const distinct = [...new Set(paths)].filter((path) => path !== '.')
  if (!distinct.length) {
    return
  }
  const result = await run(ctx, '.', ['realpath', '-e', '--', '.', ...distinct])
  if (result.exitCode !== 0) {
    if (result.stderr.endsWith('No such file or directory\n')) {
      throw new RuntimeError('not_found', 'Workspace path not found.')
    }
    throw new RuntimeError('command_failed', 'Cannot inspect the workspace path.')
  }
  const expected = [root, ...distinct.map((path) => posix.join(root, path))]
  if (result.stdout !== `${expected.join('\n')}\n`) {
    invalid('Workspace symlinks are not supported.')
  }
}

export async function statPath(ctx: RuntimeContext, path: string) {
  const result = await run(ctx, '.', ['stat', '--printf=%f:%s:%Y:%Z:%h\\n', '--', path])
  if (result.exitCode !== 0 && result.stderr.endsWith('No such file or directory\n')) {
    return null
  }
  const [mode, size, mtime, ctime, links] = stdout(result, 'Cannot inspect the workspace path.')
    .trim()
    .split(':')
  const kind = Number.parseInt(mode, 16) & 0xf000
  if (kind !== 0x4000 && (kind !== 0x8000 || Number(links) !== 1)) {
    invalid('Workspace links and special files are not supported.')
  }
  return {
    isDirectory: kind === 0x4000,
    size: Number(size),
    mtime: Number(mtime) * 1000,
    ctime: Number(ctime) * 1000
  }
}

export async function fileTarget(
  ctx: RuntimeContext,
  root: string,
  cwd: string,
  raw: unknown,
  allowRoot = false
) {
  const path = relativePath(parse(z.string(), raw), allowRoot)
  const location = posix.join(cwd, path)
  if (path !== '.') {
    await verifyPaths(ctx, root, [posix.dirname(location)])
  }
  const stat = await statPath(ctx, location)
  return { path, location, stat }
}

export async function gitIdentity(ctx: RuntimeContext, root: string, cwd: string): Promise<string> {
  const [top, gitDir, common] = stdout(
    await git(ctx, cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']),
    'Cannot verify the Git checkout.'
  ).split('\n')
  if (!top || !common || top !== posix.join(root, cwd)) {
    invalid('Not a Git checkout root.')
  }
  const commonDir = posix.resolve(top, common)
  const main = inside(root, posix.dirname(commonDir))
  if (
    posix.basename(commonDir) !== '.git' ||
    (gitDir !== commonDir && !gitDir.startsWith(`${commonDir}/worktrees/`))
  ) {
    invalid('The checkout has an unsupported Git directory.')
  }
  return main
}

export async function readEntries(
  ctx: RuntimeContext,
  cwd: string
): Promise<{ name: string; type: FileEntry['type'] }[]> {
  scope(ctx)
  const entries: { name: string; type: FileEntry['type'] }[] = []
  for await (const { path, type } of ctx.agent.files.list(
    { ...(cwd === '.' ? {} : { path: relativePath(cwd) }), limit: 200 },
    { signal: ctx.signal }
  )) {
    if (entries.length >= 50000) {
      throw new RuntimeError('result_too_large', 'Too many files to list.')
    }
    entries.push({ name: posix.basename(path), type })
  }
  return entries
}

export function childPath(cwd: string, path: string): string | undefined {
  if (cwd !== '.' && !path.startsWith(`${cwd}/`)) {
    return undefined
  }
  const child = cwd === '.' ? path : path.slice(cwd.length + 1)
  try {
    return relativePath(child)
  } catch {
    return undefined
  }
}

// A stale checkout cannot make the other repositories or their sessions disappear.
export async function scan<T, R>(inputs: T[], visit: (item: T) => Promise<R[]>): Promise<R[]> {
  const results: R[] = []
  for (let offset = 0; offset < inputs.length; offset += 4) {
    const batch = await Promise.all(
      inputs.slice(offset, offset + 4).map(async (item) => {
        try {
          return await visit(item)
        } catch (error) {
          if (
            error instanceof RuntimeError &&
            ['invalid_params', 'not_found', 'command_failed'].includes(error.code)
          ) {
            return []
          }
          if (error instanceof Error && 'status' in error && error.status === 404) {
            return []
          }
          throw error
        }
      })
    )
    results.push(...batch.flat())
  }
  return results
}
