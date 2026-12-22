import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Paddock, type ExecRequest } from '@paddockai/server'
import { afterEach, expect, test } from 'vitest'
import type { RuntimeContext } from '../context'
import { observeChanges } from '../bootstrap/tab-changes'
import { checkouts, initCatalog, register } from './catalog'
import { gitCalls, gitStreams } from './git'

const url = 'https://github.com/example/fixture.git'
const cleanup: (() => void)[] = []

afterEach(() => {
  for (const release of cleanup.splice(0)) {
    release()
  }
})

function fixture(
  intercept?: (command: string[], signal?: AbortSignal | null) => Promise<Response> | undefined
) {
  const base = mkdtempSync(join(tmpdir(), 'padorca-git-'))
  const root = join(base, 'workspace')
  const bare = join(base, 'remote.git')
  const db = new DatabaseSync(':memory:')
  cleanup.push(() => {
    db.close()
    rmSync(base, { recursive: true, force: true })
  })
  initCatalog(db)
  mkdirSync(root)
  const env = {
    PATH: '/usr/bin:/bin',
    LC_ALL: 'C',
    HOME: base,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file'
  }
  const exec = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  const paddock = new Paddock({
    baseUrl: 'https://paddock.invalid',
    credential: 'synthetic',
    fetch: async (_url, init) => {
      if (init?.method === 'GET') {
        return Response.json({
          data: [{ type: 'directory', path: 'fixture/.git' }],
          nextCursor: null
        })
      }
      const request: ExecRequest = JSON.parse(String(init?.body))
      const [program, ...args] = request.command
      const intercepted = intercept?.(request.command, init?.signal)
      if (intercepted) {
        return intercepted
      }
      const cwd = join(root, request.cwd ?? '.')
      if (program === 'git' && args.some((arg) => ['clone', 'fetch', 'push'].includes(arg))) {
        // The synthetic transport rewrites this one URL to the private fixture and denies every network protocol.
        args.unshift('-c', `url.file://${bare}.insteadOf=${url}`)
      }
      const result = spawnSync(program, args, {
        cwd,
        encoding: 'utf8',
        env: { ...env, ...request.env, GIT_ALLOW_PROTOCOL: 'file' },
        input: request.stdin ?? ''
      })
      const exit = { exitCode: result.status, signal: result.signal, durationMs: 1 }
      if (new Headers(init?.headers).get('accept') === 'text/event-stream') {
        return new Response(
          `event: stderr\ndata: ${JSON.stringify({ data: result.stderr })}\n\nevent: exit\ndata: ${JSON.stringify(exit)}\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } }
        )
      }
      return Response.json({
        ...exit,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: false
      })
    }
  })
  const ctx: RuntimeContext = {
    agent: paddock.agent('host'),
    agentId: 'host',
    userId: 'tester',
    projectId: 'project',
    db,
    paddock,
    signal: new AbortController().signal,
    authorize: async () => {}
  }
  const setup = async (folder: string) => {
    const repo = await register(ctx, root, folder, 'git')
    const [worktree] = await checkouts(ctx, repo)
    return (method: string, args: Record<string, unknown> = {}) =>
      gitCalls[`git.${method}`]!(ctx, { worktree: worktree.id, ...args })
  }
  return { root, bare, exec, setup, ctx }
}

const sandboxTest = test.runIf(process.platform === 'linux')

sandboxTest(
  'staging literal paths cannot stage other changes or follow links, including before the first commit',
  async () => {
    const { root, exec, setup, ctx } = fixture()
    exec(root, 'init', '-b', 'main')
    const call = await setup('.')
    const changed: string[] = []
    const stop = observeChanges(ctx, (event) => {
      if (event !== 'tabs') {
        changed.push(event.type)
      }
    })
    cleanup.push(stop)
    writeFileSync(join(root, ':(glob)*'), 'literal')
    writeFileSync(join(root, '-another'), 'other')
    symlinkSync('/dev/null', join(root, 'link'))
    await expect(call('stage', { filePath: '../outside' })).rejects.toMatchObject({
      code: 'invalid_params'
    })
    await expect(call('bulkStage', { filePaths: ['link', '-another'] })).rejects.toMatchObject({
      code: 'invalid_params'
    })
    await call('stage', { filePath: ':(glob)*' })
    expect(exec(root, 'ls-files')).toBe(':(glob)*')
    await call('unstage', { filePath: ':(glob)*' })
    expect(exec(root, 'ls-files')).toBe('')
    rmSync(join(root, 'link'))
    await expect(call('bulkStage', { filePaths: [], scope: 'all' })).resolves.toEqual({
      stagedScope: 'all'
    })
    await call('bulkUnstage', { filePaths: ['-another'] })
    expect(exec(root, 'ls-files')).toBe(':(glob)*')
    await expect(call('commit', { message: 'first' })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('user.email')
    })
    exec(root, 'config', '--global', 'user.name', 'Fixture')
    exec(root, 'config', '--global', 'user.email', 'global@example.invalid')
    exec(root, 'config', 'user.email', 'local@example.invalid')
    const hook = join(root, '.git/hooks/pre-commit')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    await expect(call('commit', { message: '--amend\n\n$(touch injected)' })).resolves.toEqual({
      success: true
    })
    expect(exec(root, 'log', '-1', '--format=%an %ae %B')).toBe(
      'Fixture local@example.invalid --amend\n\n$(touch injected)'
    )
    expect(existsSync(join(root, 'injected'))).toBe(false)
    expect(changed).toContain('gitStatusChanged')
    rmSync(join(root, ':(glob)*'))
    await call('bulkStage', { filePaths: [], scope: 'tracked' })
    expect(exec(root, 'diff', '--cached', '--name-status')).toBe('D\t:(glob)*')
  }
)

sandboxTest('clone, fetch, fast-forward and publish only target the validated remote', async () => {
  const { root, bare, exec, setup, ctx } = fixture()
  exec(root, 'config', '--global', 'user.name', 'Fixture')
  exec(root, 'config', '--global', 'user.email', 'test@example.invalid')
  exec(root, 'init', '--bare', '-b', 'main', bare)
  exec(root, 'clone', bare, 'seed')
  const seed = join(root, 'seed')
  writeFileSync(join(seed, 'readme'), 'one')
  exec(seed, 'add', 'readme')
  exec(seed, 'commit', '-m', 'initial')
  exec(seed, 'push', 'origin', 'main')
  const target = { url, destination: '~' }
  expect(await gitCalls['repo.checkCloneTarget']!(ctx, target)).toEqual({
    target: { status: 'free', folderName: 'fixture' }
  })
  const operationId = randomUUID()
  const controller = new AbortController()
  const events: unknown[] = []
  const watch = gitStreams['repo.cloneProgress']!(
    { ...ctx, signal: controller.signal },
    { operationId },
    (event) => events.push(event),
    () => {}
  )
  await gitCalls['repo.cloneCancellable']!(ctx, { ...target, operationId })
  controller.abort()
  await watch
  expect(events).toContainEqual({ phase: 'Receiving objects', percent: 100 })
  expect(await gitCalls['repo.checkCloneTarget']!(ctx, target)).toMatchObject({
    target: { status: 'taken', suggestedFolderName: 'fixture-example' }
  })
  const cwd = join(root, 'fixture')
  const call = await setup('fixture')
  writeFileSync(join(seed, 'readme'), 'two')
  exec(seed, 'commit', '-am', 'second')
  exec(seed, 'push', 'origin', 'main')
  await call('fetch')
  expect(await call('upstreamStatus')).toMatchObject({ hasUpstream: true, behind: 1 })
  await call('pull', { afterFetch: true })
  expect(exec(cwd, 'log', '-1', '--format=%s')).toBe('second')
  writeFileSync(join(cwd, 'readme'), 'three')
  await call('stage', { filePath: 'readme' })
  expect(await call('commit', { message: 'third' })).toEqual({ success: true })
  await call('push')
  expect(exec(bare, 'log', '-1', '--format=%s')).toBe('third')
  exec(cwd, 'checkout', '-b', 'topic')
  await call('push', { publish: true })
  expect(exec(cwd, 'rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/topic')
  exec(cwd, 'config', 'remote.origin.pushurl', 'https://github.com/other/repo')
  await expect(call('push')).rejects.toMatchObject({ code: 'unsupported' })
})

sandboxTest(
  'a hidden transport, executable filter or unsafe clone destination cannot trigger a write',
  async () => {
    const { root, exec, setup, ctx } = fixture()
    exec(root, 'init', '-b', 'main')
    const call = await setup('.')
    const target = { url, destination: '~' }
    for (const bad of [
      'https://token@github.com/org/repo',
      'https://github.com.evil.invalid/a/b',
      'https://github.com/a/b?token=x',
      'file:///tmp/repo',
      'ext::fake'
    ]) {
      await expect(gitCalls['repo.clone']!(ctx, { ...target, url: bad })).rejects.toMatchObject({
        code: 'invalid_params'
      })
    }
    symlinkSync(tmpdir(), join(root, 'link'))
    await expect(
      gitCalls['repo.clone']!(ctx, { ...target, destination: 'link' })
    ).rejects.toMatchObject({ code: 'invalid_params' })
    exec(root, 'remote', 'add', 'origin', url)
    exec(root, 'config', 'url.file:///tmp/.insteadOf', url)
    await expect(call('fetch')).rejects.toMatchObject({ code: 'unsupported' })
    exec(root, 'config', '--unset', 'url.file:///tmp/.insteadOf')
    exec(root, 'config', 'filter.risky.clean', 'touch injected')
    writeFileSync(join(root, '.gitattributes'), 'readme filter=risky\n')
    writeFileSync(join(root, 'readme'), 'test')
    await expect(call('stage', { filePath: 'readme' })).rejects.toMatchObject({
      code: 'unsupported'
    })
    expect(existsSync(join(root, 'injected'))).toBe(false)
  }
)

sandboxTest('clone cancellation terminates only the selected owner operation', async () => {
  const started = Promise.withResolvers<void>()
  const { ctx } = fixture((command, signal) => {
    if (!command.includes('clone')) {
      return undefined
    }
    started.resolve()
    return new Promise((_resolve, reject) =>
      signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
    )
  })
  const operationId = randomUUID()
  const clone = gitCalls['repo.cloneCancellable']!(ctx, { url, destination: '~', operationId })
  await started.promise
  expect(
    await gitCalls['repo.cloneCancel']!({ ...ctx, userId: 'other' }, { operationId })
  ).toMatchObject({ cancelled: false })
  await gitCalls['repo.cloneCancel']!(ctx, { operationId })
  await expect(clone).resolves.toEqual({ cancelled: true })
  expect(ctx.db.prepare('SELECT count(*) AS total FROM padorca_repos').get()).toEqual({ total: 0 })
})
