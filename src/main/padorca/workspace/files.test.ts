import { spawnSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Paddock } from '@paddockai/server'
import { afterEach, describe, expect, test } from 'vitest'
import type { RuntimeContext } from '../context'
import { initCatalog, register } from './catalog'
import { execResponse } from './exec.test-fixture'
import { program } from './file-sandbox'
import { fileCalls } from './files'

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
})

async function fixture() {
  const db = new DatabaseSync(':memory:')
  const root = mkdtempSync(join(tmpdir(), 'padorca-files-'))
  cleanups.push(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const tree = join(root, 'project')
  mkdirSync(tree)
  const paddock = new Paddock({
    baseUrl: 'https://paddock.invalid',
    credential: 'test',
    maxRetries: 0,
    fetch: async (url, req) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/files/project/existing') && req?.method === 'GET') {
        return new Response(readFileSync(join(tree, 'existing')))
      }
      if (path.endsWith('/files') && req?.method === 'GET') {
        return Response.json({
          data: readdirSync(tree, { withFileTypes: true }).map((entry) => ({
            path: `/home/user/workspace/project/${entry.name}`,
            type: entry.isDirectory() ? 'directory' : 'file'
          })),
          nextCursor: null
        })
      }
      if (!path.endsWith('/exec')) {
        throw new Error('Unexpected SDK request')
      }
      const { command, stdin, cwd } = JSON.parse(String(req?.body))
      if (
        (cwd !== '.' && cwd !== 'project') ||
        !(
          ['pwd', 'realpath', 'stat'].includes(command[0]) ||
          JSON.stringify(command) ===
            JSON.stringify(['/usr/bin/python3', '-I', '-S', '-c', program])
        )
      ) {
        throw new Error('Unexpected command')
      }
      const child = spawnSync(command[0], command.slice(1), {
        cwd: join(root, cwd),
        input: stdin,
        timeout: 5000,
        encoding: 'utf8',
        env: { LC_ALL: 'C', PATH: '/usr/bin:/bin', HOME: root }
      })
      if (child.error) {
        throw child.error
      }
      return execResponse(child)
    }
  })
  const agentId = 'agt_fixture'
  const ctx: RuntimeContext = {
    db,
    paddock,
    agentId,
    agent: paddock.agent(agentId),
    userId: 'user',
    projectId: 'project',
    authorize: async () => {},
    signal: new AbortController().signal
  }
  initCatalog(db)
  const repo = await register(ctx, root, 'project', 'folder')
  const worktree = `id:${repo.id}::${tree}`
  const call = (method: string, input: object) =>
    fileCalls[`files.${method}`](ctx, { worktree, ...input })
  return { ctx, root, tree, call }
}

describe.skipIf(
  process.platform !== 'linux' || !existsSync('/usr/bin/python3') || !existsSync('/usr/bin/rg')
)('sandbox file boundaries', () => {
  test('an occupied destination and stale save preserve source and destination; only explicit recursive deletion removes a directory', async () => {
    const { tree, call } = await fixture()
    writeFileSync(join(tree, 'existing'), 'newer on disk')
    await call('createDir', { relativePath: 'source' })
    writeFileSync(join(tree, 'source', '- $(literal)'), 'original', { mode: 0o755 })
    await call('copy', { sourceRelativePath: 'source', destinationRelativePath: 'clone' })
    await call('rename', { oldRelativePath: 'clone/- $(literal)', newRelativePath: 'moved' })
    await expect(
      call('rename', { oldRelativePath: 'moved', newRelativePath: 'existing' })
    ).rejects.toMatchObject({ code: 'file_write_refused' })
    await expect(
      call('copy', { sourceRelativePath: 'moved', destinationRelativePath: 'existing' })
    ).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(
      call('writeIfUnchanged', {
        relativePath: 'existing',
        content: 'stale save',
        diskPrecondition: { expectedSignature: 'stale' }
      })
    ).resolves.toEqual({ ok: false, diskConflict: 'changed' })
    await expect(call('delete', { relativePath: 'source' })).rejects.toThrow(
      'Confirm directory deletion'
    )
    expect(readFileSync(join(tree, 'source', '- $(literal)'), 'utf8')).toBe('original')
    await call('delete', { relativePath: 'source', recursive: true })
    expect(existsSync(join(tree, 'source'))).toBe(false)
    expect(readFileSync(join(tree, 'moved'), 'utf8')).toBe('original')
    expect(readFileSync(join(tree, 'existing'), 'utf8')).toBe('newer on disk')
  })

  test('a link, checkout, protected subtree or separately registered workspace prevents the entire destructive operation', async () => {
    const { root, tree, call, ctx } = await fixture()
    writeFileSync(join(root, 'external'), 'outside')
    mkdirSync(join(tree, 'parent', 'nested'), { recursive: true })
    const safe = join(tree, 'parent', 'safe')
    writeFileSync(safe, 'keep')
    const removeParent = () => call('delete', { relativePath: 'parent', recursive: true })
    symlinkSync(root, join(tree, 'parent', 'escape'))
    await expect(removeParent()).rejects.toThrow()
    await expect(call('delete', { relativePath: 'parent/escape/external' })).rejects.toThrow()
    rmSync(join(tree, 'parent', 'escape'))
    linkSync(join(root, 'external'), join(tree, 'parent', 'link'))
    await expect(removeParent()).rejects.toThrow()
    rmSync(join(tree, 'parent', 'link'))
    const marker = join(tree, 'parent', 'nested', '.git')
    writeFileSync(marker, 'gitdir: outside')
    await expect(removeParent()).rejects.toThrow()
    await expect(
      call('copy', { sourceRelativePath: 'parent', destinationRelativePath: 'copy' })
    ).rejects.toThrow()
    rmSync(marker)
    await register(ctx, root, 'project/parent/nested', 'folder')
    await expect(removeParent()).rejects.toThrow()
    for (const relativePath of ['.', '../external', '/external', '.paddock', 'parent/../parent']) {
      await expect(call('delete', { relativePath, recursive: true })).rejects.toThrow()
    }
    await expect(
      call('delete', { relativePath: 'parent/safe', expectedExecutionHostId: 'ssh:other' })
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(readFileSync(safe, 'utf8')).toBe('keep')
    expect(readFileSync(join(root, 'external'), 'utf8')).toBe('outside')
    expect(existsSync(join(tree, 'copy'))).toBe(false)
  })

  test('text and name results stay inside the workspace even with an inclusive glob, with UTF-16 columns and bounded replies', async () => {
    const { root, tree, call } = await fixture()
    for (const folder of ['.git', '.paddock', 'nested/.git', '.ssh']) {
      mkdirSync(join(tree, folder), { recursive: true })
      writeFileSync(join(tree, folder, 'secret.ts'), 'Needle')
    }
    writeFileSync(join(tree, 'nested', 'other.ts'), 'Needle')
    writeFileSync(join(root, 'outside.ts'), 'Needle')
    symlinkSync(join(root, 'outside.ts'), join(tree, 'sym.ts'))
    linkSync(join(root, 'outside.ts'), join(tree, 'hard.ts'))
    writeFileSync(join(tree, 'binary.ts'), 'Needle\0')
    writeFileSync(join(tree, 'main.ts'), '前😀 Needle needle Needles\n')
    writeFileSync(join(tree, 'omit.ts'), 'Needle')
    const result = await call('search', {
      query: 'N[e]+dle',
      useRegex: true,
      caseSensitive: true,
      wholeWord: true,
      includePattern: '*',
      excludePattern: 'omit.ts'
    })
    expect(result).toMatchObject({
      files: [
        {
          relativePath: 'main.ts',
          filePath: join(tree, 'main.ts'),
          matches: [{ line: 1, column: 5, matchLength: 6 }]
        }
      ],
      totalMatches: 1,
      truncated: false
    })
    await expect(
      call('search', { query: 'needle', includePattern: 'main.ts', maxResults: 1 })
    ).resolves.toMatchObject({ totalMatches: 1, truncated: true })
    await expect(call('search', { query: '[', useRegex: true })).rejects.toThrow('pattern')
    await expect(call('searchPaths', { query: 'main', mode: 'quick-open' })).resolves.toMatchObject(
      { files: [{ relativePath: 'main.ts' }], totalCount: 1 }
    )
    await expect(
      call('listAll', { candidatePaths: ['main.ts', 'nested/other.ts', 'hard.ts', 'sym.ts'] })
    ).resolves.toEqual(['main.ts'])
    await expect(call('readDir', { relativePath: '' })).resolves.toMatchObject(
      ['nested', 'binary.ts', 'hard.ts', 'main.ts', 'omit.ts', 'sym.ts'].map((name) => ({ name }))
    )
  })
})
