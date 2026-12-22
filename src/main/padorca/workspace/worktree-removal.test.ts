import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Paddock } from '@paddockai/server'
import { expect, test } from 'vitest'
import { z } from 'zod'
import type { RuntimeContext } from '../context'
import { initSessions } from '../sessions/access'
import {
  listSessionInventory,
  requireWorkspace,
  reveal,
  closeSessionTab
} from '../sessions/inventory'
import { listWorkspaceHistory } from '../sessions/workspace-history'
import { initWorkspace } from './index'
import { repositoryCalls } from './repositories'
import { resolveRepositoryCheckout } from './catalog'

function fixture(root: string, db: DatabaseSync) {
  const agentId = 'agt_fixture'
  const sessions: unknown[] = []
  const terminals: unknown[] = []
  function command(cwd: string, [exe, ...args]: string[], env: Record<string, string> = {}) {
    const dir = resolve(root, cwd)
    if (dir !== root && !dir.startsWith(`${root}${sep}`)) {
      throw new Error('Test command outside fixture')
    }
    const result = spawnSync(exe, args, {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', ...env }
    })
    if (result.error) {
      throw result.error
    }
    return {
      exitCode: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      signal: result.signal
    }
  }
  const git = (...args: string[]) => {
    const result = command('.', [
      'git',
      '-C',
      'repo',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=git@example.invalid',
      ...args
    ])
    if (result.exitCode) {
      throw new Error(result.stderr)
    }
    return result.stdout.trim()
  }
  const paddock = new Paddock({
    baseUrl: 'https://paddock.invalid',
    credential: 'synthetic',
    maxRetries: 0,
    fetch: async (url, options) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/exec')) {
        const request = z
          .object({
            cwd: z.string(),
            command: z.array(z.string()),
            env: z.record(z.string(), z.string())
          })
          .parse(JSON.parse(String(options?.body)))
        return Response.json(command(request.cwd, request.command, request.env))
      }
      if (options?.method === 'GET' && path.endsWith('/sessions')) {
        return Response.json({ data: sessions, nextCursor: null, watchCursor: 'start' })
      }
      if (options?.method === 'GET' && path.endsWith('/terminals')) {
        return Response.json({ data: terminals })
      }
      if (options?.method === 'GET' && path.endsWith('/sessions/ses_fixture')) {
        return Response.json(sessions[0])
      }
      throw new Error(`Unexpected SDK request: ${path}`)
    }
  })
  const ctx: RuntimeContext = {
    agentId,
    userId: 'owner',
    projectId: 'project',
    db,
    paddock,
    agent: paddock.agent(agentId),
    signal: new AbortController().signal,
    authorize: async () => {}
  }
  const call = (method: string, value: unknown) => repositoryCalls[method](ctx, value)
  initWorkspace(db)
  initSessions(db)
  command('.', ['git', 'init', '-b', 'main', 'repo'])
  writeFileSync(join(root, 'repo', '.gitignore'), '.env\n')
  git('add', '.gitignore')
  git('commit', '-m', 'first')
  return { call, ctx, git, sessions, terminals }
}

test.skipIf(process.platform !== 'linux')(
  'a reviewed worktree removal preserves branches, working files and session history',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'padorca-worktree-'))
    const db = new DatabaseSync(':memory:')
    try {
      const { call, ctx, git, sessions, terminals } = fixture(root, db)
      const {
        repo: { id: repo }
      } = z
        .object({ repo: z.object({ id: z.string() }) })
        .parse(await call('repo.add', { path: 'repo' }))
      const tree = z.object({
        worktree: z.object({
          id: z.string(),
          path: z.string(),
          cwd: z.string(),
          branch: z.string(),
          head: z.string()
        })
      })
      const create = async (args: object) =>
        tree.parse(await call('worktree.create', { repo, ...args })).worktree
      const initial = git('rev-parse', 'HEAD')
      git('branch', 'feature/test')
      git('commit', '--allow-empty', '-m', 'second')
      const reuse = {
        branchIntent: 'open-existing-v2',
        name: 'label',
        branchNameOverride: 'feature/test',
        baseBranch: 'main'
      }
      git('remote', 'add', 'custom', 'https://fixture.invalid/repo')
      git('update-ref', 'refs/remotes/custom/fix/remote', initial)
      const remoteRef = 'refs/remotes/custom/fix/remote'
      expect(
        await call('repo.searchRefs', { repo, query: 'remote', namespace: 'remote' })
      ).toMatchObject({
        refDetails: [{ refName: remoteRef, localBranchName: 'fix/remote' }]
      })
      const remote = await create({
        ...reuse,
        baseBranch: remoteRef,
        branchNameOverride: 'fix/remote'
      })
      expect(remote).toMatchObject({ branch: 'refs/heads/fix/remote', head: initial })
      expect(git('-C', remote.path, 'rev-parse', '--symbolic-full-name', '@{upstream}')).toBe(
        remoteRef
      )
      await expect(
        call('worktree.rm', { worktree: remote.id, force: true })
      ).resolves.toMatchObject({ removed: true })
      const parent = await create(reuse)
      expect(parent).toMatchObject({ branch: 'refs/heads/feature/test', head: initial })
      await expect(create(reuse)).rejects.toThrow('already checked out')
      await expect(create({ name: 'main', branchIntent: 'create-exact' })).rejects.toThrow(
        'already exists'
      )
      const second = await create({ name: 'main', branchIntent: 'create-new' })
      expect(second.branch).toBe('refs/heads/main-2')
      await expect(
        call('worktree.rm', { worktree: `${repo}::${root}/repo`, force: true })
      ).rejects.toThrow('main checkout')
      const target = { worktree: `id:${parent.id}`, force: true }
      await expect(call('worktree.rm', { ...target, force: false })).rejects.toThrow('Confirm')
      await expect(call('worktree.rm', { ...target, hostId: 'runtime:elsewhere' })).rejects.toThrow(
        'another host'
      )
      const childPath = join(parent.path, 'child')
      git('worktree', 'add', '-b', 'child', childPath)
      const preview = () => call('worktree.previewNestedRemoval', { worktree: target.worktree })
      const approvedNestedWorktrees = await preview()
      expect(approvedNestedWorktrees).toMatchObject([{ path: childPath }, { path: parent.path }])
      const remove = (approved: unknown) =>
        call('worktree.rm', { ...target, approvedNestedWorktrees: approved })
      await expect(call('worktree.rm', target)).rejects.toThrow('another registered worktree')
      git('-C', childPath, 'commit', '--allow-empty', '-m', 'after review')
      await expect(remove(approvedNestedWorktrees)).rejects.toThrow('changed')
      const reviewed = await preview()
      for (const path of [
        join(parent.path, '.env'),
        join(parent.path, 'untracked'),
        join(childPath, '.env')
      ]) {
        writeFileSync(path, 'local')
        await expect(remove(reviewed)).rejects.toThrow('local changes')
        rmSync(path)
      }
      writeFileSync(join(childPath, '.gitignore'), 'change\n')
      await expect(remove(reviewed)).rejects.toThrow('local changes')
      git('-C', childPath, 'add', '.gitignore')
      await expect(remove(reviewed)).rejects.toThrow('local changes')
      git('-C', childPath, 'restore', '--source=HEAD', '--worktree', '--staged', '.gitignore')
      git('worktree', 'lock', childPath)
      await expect(remove(reviewed)).rejects.toThrow('locked')
      git('worktree', 'unlock', childPath)
      terminals.push({ state: 'running', cwd: childPath })
      await expect(remove(reviewed)).rejects.toThrow('terminals')
      terminals.pop()
      const summary = {
        running: false,
        queued: 0,
        pendingQuestions: [],
        background: { threads: [], tasks: [] },
        turns: 1,
        lastActivityAt: '2026-01-01T00:00:00Z'
      }
      const session = {
        id: 'ses_fixture',
        agentId: ctx.agentId,
        cwd: parent.cwd,
        harness: 'codex',
        createdAt: summary.lastActivityAt,
        config: {},
        metadata: {},
        summary
      }
      for (const busy of [
        { running: true },
        { queued: 1 },
        { pendingQuestions: [{}] },
        { background: { threads: null, tasks: [] } },
        { background: { threads: [], tasks: [{ count: 1 }] } }
      ]) {
        sessions[0] = { ...session, summary: { ...summary, ...busy } }
        await expect(remove(reviewed)).rejects.toThrow(/work/)
      }
      sessions[0] = session
      expect(await remove(reviewed)).toEqual({
        removed: true,
        branchDeleted: false,
        branchDeleteOutcome: 'skipped'
      })
      expect(git('rev-parse', 'feature/test')).toBe(initial)
      expect(git('branch', '--list', 'child')).toBe('child')
      await expect(resolveRepositoryCheckout(ctx, target.worktree)).rejects.toThrow('not found')
      const history = (await listSessionInventory(ctx)).workspaces.find(
        (row) => row.cwd === parent.cwd
      )
      expect(history?.unavailable).toBe(true)
      await closeSessionTab(ctx, session.id)
      const result = await listWorkspaceHistory(ctx, { scopePaths: [parent.path], scopeOnly: true })
      expect(result.sessions.map((row) => row.structuredSession)).toEqual([
        { sessionId: session.id, workspaceId: history?.id }
      ])
      expect(await reveal(ctx, session.id)).toMatchObject({ workspaceId: history?.id })
      await expect(call('worktree.activate', { worktree: history?.id })).resolves.toMatchObject({
        activated: true
      })
      const [saved] = await ctx.agent.sessions.list().all()
      await expect(requireWorkspace(ctx, saved)).rejects.toThrow('read-only')
      git('worktree', 'add', '-b', 'replacement', parent.path)
      sessions.push({ ...session, id: 'ses_replacement' })
      const restored = await listSessionInventory(ctx)
      expect(restored.tabs.get(history!.id)?.map((row) => row.sessionId)).toEqual(['ses_fixture'])
      expect(restored.tabs.get(parent.id)?.map((row) => row.sessionId)).toEqual(['ses_replacement'])
      await expect(requireWorkspace(ctx, saved)).rejects.toThrow('read-only')
    } finally {
      db.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
)
