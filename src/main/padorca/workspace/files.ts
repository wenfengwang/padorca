import { isUtf8 } from 'node:buffer'
import { posix } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { sortDirEntries } from '../../../shared/file-listing/file-name-sort'
import { isBinaryBuffer } from '../../../shared/file-preview/binary-buffer'
import {
  filePreviewForPath,
  isDocumentPreview
} from '../../../shared/file-preview/file-preview-kind'
import { compareDiskWritePrecondition } from '../../../shared/file-write/file-write-disk-precondition'
import { publishClientEvent } from '../bootstrap/tab-changes'
import { RuntimeError, type RuntimeCall, type RuntimeContext } from '../context'
import { resolveCheckout } from './catalog'
import {
  childPath,
  directoryInput,
  fileTarget,
  invalid,
  params,
  parse,
  readEntries,
  run,
  sandboxRoot,
  selector,
  statPath,
  stdout,
  unsupported,
  verifyPaths
} from './sandbox'

const maxFileBytes = 8 * 1024 * 1024
function notFound(): never {
  throw new RuntimeError('ENOENT', 'No such file or directory')
}

async function directory(ctx: RuntimeContext, cwd: string, markGitRepos = false) {
  const listed = await readEntries(ctx, cwd)
  const entries: { name: string; isDirectory: boolean; isSymlink: boolean; isGitRepo?: true }[] =
    listed.flatMap((entry) => {
      const name = childPath(cwd, entry.path)
      if (!name || name.includes('/')) {
        return []
      }
      return [
        { name, isDirectory: entry.type === 'directory', isSymlink: entry.type === 'symlink' }
      ]
    })
  if (markGitRepos) {
    for (const entry of entries) {
      if (!entry.isDirectory) {
        continue
      }
      const marker = await statPath(ctx, posix.join(cwd, entry.name, '.git'))
      if (marker) {
        entry.isGitRepo = true
      }
    }
  }
  return {
    entries: sortDirEntries(entries),
    ...(markGitRepos
      ? { isGitRepo: listed.some((entry) => entry.path === posix.join(cwd, '.git')) }
      : {})
  }
}

async function target(ctx: RuntimeContext, input: unknown, allowRoot = false) {
  const p = params(ctx, input)
  const { root, worktree } = await resolveCheckout(ctx, p.worktree)
  const file = await fileTarget(ctx, root, worktree.cwd, p.relativePath, allowRoot)
  return { ...file, p, worktree }
}

export async function readBytes(
  ctx: RuntimeContext,
  location: string,
  size: number
): Promise<Buffer> {
  if (size > maxFileBytes) {
    throw new RuntimeError('file_too_large', 'file_too_large')
  }
  const file = await ctx.agent.files.read(location, {}, { signal: ctx.signal })
  if (file.size !== size || file.data.byteLength !== size) {
    throw new RuntimeError('file_changed', 'File changed while it was being read.')
  }
  return Buffer.from(file.data)
}

async function read(ctx: RuntimeContext, value: unknown, preview: boolean) {
  const { p, path, location, stat } = await target(ctx, value)
  if (!stat) {
    notFound()
  }
  if (stat.isDirectory) {
    invalid('Expected a file.')
  }
  const bytes = await readBytes(ctx, location, stat.size)
  const binary = isBinaryBuffer(bytes) || !isUtf8(bytes)
  if (preview) {
    const media = filePreviewForPath(path)
    if (media && isDocumentPreview(media)) {
      return {
        content: bytes.toString('base64'),
        isBinary: true,
        isImage: true,
        mimeType: media.mimeType
      }
    }
    return binary
      ? { isBinary: true, content: '' }
      : { isBinary: false, content: bytes.toString('utf8') }
  }
  if (binary) {
    unsupported('Cannot read this file as text.')
  }
  return {
    worktree: p.worktree,
    relativePath: path,
    content: bytes.toString('utf8'),
    byteLength: bytes.length,
    truncated: false
  }
}

const precondition = lazyZodSchema(() =>
  z.object({
    expectedSignature: z.string().min(1).max(64),
    allowMissing: z.boolean().optional(),
    requireLosslessUtf8: z.boolean().optional(),
    createMode: z.int().min(0).max(0o777).optional()
  })
)

function write(mode: 'create' | 'replace' | 'conditional'): RuntimeCall {
  return async (ctx, value) => {
    const { p, location, stat, worktree } = await target(ctx, value)
    const content = mode === 'create' ? '' : parse(z.string().max(maxFileBytes), p.content)
    if (Buffer.byteLength(content) > maxFileBytes) {
      invalid('File is too large.')
    }
    if (stat?.isDirectory || (mode === 'create' && stat)) {
      invalid('The destination already exists.')
    }
    if (content.includes('\0') || Buffer.from(content).toString('utf8') !== content) {
      invalid('Expected UTF-8 text.')
    }
    const bytes = stat ? await readBytes(ctx, location, stat.size) : null
    if (bytes && (!isUtf8(bytes) || isBinaryBuffer(bytes))) {
      return { ok: false, diskConflict: 'not-utf8' }
    }
    if (mode === 'conditional' || p.diskPrecondition != null) {
      const condition = parse(precondition, p.diskPrecondition)
      if (!stat && condition.createMode != null) {
        unsupported('Custom file modes are not supported.')
      }
      const conflict = compareDiskWritePrecondition(
        condition,
        bytes?.toString('utf8') ?? null,
        content
      )
      if (conflict === 'identical') {
        return { ok: true, unchanged: true }
      }
      if (conflict) {
        return { ok: false, diskConflict: conflict }
      }
    }
    await ctx.agent.files.write(location, content, {
      signal: ctx.signal,
      author: { id: ctx.userId }
    })
    publishClientEvent(ctx, {
      type: 'gitStatusChanged',
      repoId: worktree.repoId,
      worktreeIds: [worktree.id]
    })
    return { ok: true }
  }
}

export const fileCalls: Record<string, RuntimeCall> = {
  'files.browseServerDir': async (ctx, value) => {
    const p = params(ctx, value)
    const root = await sandboxRoot(ctx)
    const cwd = directoryInput(root, parse(z.string(), p.path ?? ''))
    await verifyPaths(ctx, root, [cwd])
    return {
      resolvedPath: posix.join(root, cwd),
      pathFlavor: 'posix',
      ...(await directory(ctx, cwd, p.markGitRepos === true))
    }
  },
  'files.stat': async (ctx, value) => (await target(ctx, value, true)).stat ?? notFound(),
  'files.readDir': async (ctx, value) => {
    const { location, stat, p } = await target(ctx, value, true)
    if (!stat?.isDirectory) {
      notFound()
    }
    if (p.after != null || p.limit != null) {
      unsupported('Paged directory reads are not supported.')
    }
    return (await directory(ctx, location)).entries
  },
  'files.read': (ctx, p) => read(ctx, p, false),
  'files.readPreview': (ctx, p) => read(ctx, p, true),
  'files.readChunk': async (ctx, value) => {
    const { location, p, stat } = await target(ctx, value)
    if (!stat || stat.isDirectory) {
      notFound()
    }
    const start = parse(z.int().nonnegative(), p.offset)
    const length = parse(
      z
        .int()
        .positive()
        .max(1024 * 1024),
      p.length
    )
    if (start >= stat.size) {
      return { ...stat, contentBase64: '', bytesRead: 0, eof: true }
    }
    const end = Math.min(start + length, stat.size) - 1
    const { data, size } = await ctx.agent.files.read(
      location,
      { range: { start, end } },
      { signal: ctx.signal }
    )
    return {
      ...stat,
      size,
      contentBase64: Buffer.from(data).toString('base64'),
      bytesRead: data.byteLength,
      eof: start + data.length >= size
    }
  },
  'files.write': write('replace'),
  'files.writeIfUnchanged': write('conditional'),
  'files.createFile': write('create'),
  'files.createDir': async (ctx, value) => {
    const { location, stat } = await target(ctx, value)
    if (stat) {
      invalid('The destination already exists.')
    }
    stdout(await run(ctx, '.', ['mkdir', '--', location]), 'Cannot create the directory.')
    return { ok: true }
  },
  'files.delete': async (ctx, value) => {
    const { location, stat, worktree } = await target(ctx, value)
    if (!stat) {
      notFound()
    }
    if (stat.isDirectory) {
      unsupported('Folder deletion is not supported.')
    }
    await ctx.agent.files.delete(
      location,
      { recursive: false },
      { signal: ctx.signal, author: { id: ctx.userId } }
    )
    publishClientEvent(ctx, {
      type: 'gitStatusChanged',
      repoId: worktree.repoId,
      worktreeIds: [worktree.id]
    })
    return { ok: true }
  },
  'files.listAll': async (ctx, value) => {
    const p = params(ctx, value)
    const { worktree } = await resolveCheckout(ctx, p.worktree)
    const limit = parse(z.int().positive().max(50000), p.maxResults ?? 50000)
    const exclude = parse(z.array(z.string()).max(512), p.excludePaths ?? [])
    const candidates = parse(z.array(selector).max(50000).optional(), p.candidatePaths)
    const included = candidates ? new Set(candidates) : undefined
    const files = (await readEntries(ctx, worktree.cwd, true)).flatMap((entry) => {
      if (entry.type !== 'file') {
        return []
      }
      const path = childPath(worktree.cwd, entry.path)
      if (
        !path ||
        (included && !included.has(path)) ||
        exclude.some((dir) => path === dir || path.startsWith(`${dir}/`))
      ) {
        return []
      }
      return [
        {
          relativePath: path,
          basename: posix.basename(path),
          kind: filePreviewForPath(path) ? 'binary' : 'text'
        }
      ]
    })
    return {
      files: files.slice(0, limit),
      worktree: p.worktree,
      rootPath: worktree.path,
      totalCount: files.length,
      truncated: files.length > limit
    }
  }
}
