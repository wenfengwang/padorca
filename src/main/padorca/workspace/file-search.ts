import { posix } from 'node:path'
import { z } from 'zod'
import { isMobileBinaryPath } from '../../runtime/files/mobile-file-kind'
import { limitSearchResultToContentBudget } from '../../../shared/file-search/search-result-transport-budget'
import {
  createAccumulator,
  DEFAULT_SEARCH_MAX_RESULTS,
  finalize,
  ingestRgJsonLine
} from '../../../shared/file-search/text-search'
import {
  toRgExcludeGlobs,
  toRgIncludeGlobs
} from '../../../shared/file-search/text-search-glob-patterns'
import { ripgrepPatternModeArgs } from '../../../shared/ripgrep/ripgrep-pattern-mode-args'
import {
  buildExcludePathPrefixes,
  buildHiddenDirExcludeGlobs,
  shouldExcludeQuickOpenRelPath,
  shouldIncludeQuickOpenPath
} from '../../../shared/quick-open/quick-open-filter'
import { QUICK_OPEN_LISTING_MAX_RESULTS } from '../../../shared/quick-open/quick-open-listing-limits'
import {
  QuickOpenPathRanker,
  QUICK_OPEN_SEARCH_VERSION
} from '../../../shared/quick-open/quick-open-path-search'
import {
  FileListAll,
  FilePathSearch,
  FileSearch
} from '../../../shared/rpc-contract/filesystem/files-params'
import type { RuntimeCall } from '../context'
import { resolveCheckout } from './catalog'
import { sandboxFiles, workspacePath } from './file-operations'
import { invalid, params, parse, unsupported } from './sandbox'

const search: RuntimeCall = async (ctx, value) => {
  const p = parse(FileSearch, params(ctx, value))
  for (const field of [p.query, p.includePattern, p.excludePattern]) {
    if (
      field &&
      (!field.isWellFormed() || field.includes('\0') || Buffer.byteLength(field) > 8192)
    ) {
      invalid('Invalid search text or filter.')
    }
  }
  const globs = [
    ...toRgIncludeGlobs(p.includePattern ?? ''),
    ...toRgExcludeGlobs(p.excludePattern ?? '')
  ]
  if (globs.length > 512) {
    invalid('Too many search filters.')
  }
  const maxResults = Math.min(
    p.maxResults ?? DEFAULT_SEARCH_MAX_RESULTS,
    DEFAULT_SEARCH_MAX_RESULTS
  )
  const { worktree } = await resolveCheckout(ctx, p.worktree)
  const { output, truncated } = await sandboxFiles(ctx, worktree, {
    operation: 'search',
    query: p.query,
    maxResults,
    globs,
    flags: [
      ...(!p.caseSensitive ? ['--ignore-case'] : []),
      ...(p.wholeWord ? ['--word-regexp'] : []),
      ...ripgrepPatternModeArgs(p.query, p.useRegex)
    ]
  })
  const acc = createAccumulator()
  acc.truncated = truncated
  for (const line of output.split('\n')) {
    if (ingestRgJsonLine(line, worktree.path, acc, maxResults, workspacePath) === 'stop') {
      break
    }
  }
  return limitSearchResultToContentBudget(finalize(acc), 2 * 1024 * 1024)
}

function listing(ranked: boolean): RuntimeCall {
  return async (ctx, value) => {
    const input = params(ctx, value)
    const p = ranked ? parse(FilePathSearch, input) : parse(FileListAll, input)
    if (p.followSymlinks) {
      unsupported('Workspace symlinks are not supported.')
    }
    const { worktree } = await resolveCheckout(ctx, p.worktree)
    const identity = {
      worktree: worktree.id,
      rootPath: worktree.path,
      quickOpenSearchVersion: QUICK_OPEN_SEARCH_VERSION
    }
    if ('query' in p && p.mode === 'quick-open' && !p.query.trim()) {
      return { ...identity, files: [], totalCount: 0, truncated: false }
    }
    const exclude = parse(z.array(z.string().max(4096)).max(512), p.excludePaths ?? [])
    const prefixes = [
      ...buildExcludePathPrefixes(worktree.path, exclude),
      ...exclude.filter((path) => !posix.isAbsolute(path))
    ]
    const candidates =
      'candidatePaths' in p && p.candidatePaths ? new Set(p.candidatePaths) : undefined
    const { output, truncated } = await sandboxFiles(ctx, worktree, {
      operation: 'list',
      includeIgnored: p.includeIgnored !== false,
      globs: buildHiddenDirExcludeGlobs().filter((_, index) => index % 2 === 1)
    })
    const ranker = 'query' in p ? new QuickOpenPathRanker(p.query, p.limit) : undefined
    const limit = Math.min(
      'maxResults' in p && p.maxResults ? p.maxResults : QUICK_OPEN_LISTING_MAX_RESULTS,
      QUICK_OPEN_LISTING_MAX_RESULTS
    )
    const paths: string[] = []
    for (const line of output.split('\n')) {
      if (!line) {
        continue
      }
      const path = workspacePath(parse(z.string(), JSON.parse(line)))
      if (
        (candidates && !candidates.has(path)) ||
        !shouldIncludeQuickOpenPath(path) ||
        shouldExcludeQuickOpenRelPath(path, prefixes)
      ) {
        continue
      }
      if (ranker) {
        ranker.consider(path)
      } else {
        paths.push(path)
        if (paths.length === limit) {
          break
        }
      }
    }
    if (!ranker) {
      return paths
    }
    const result = ranker.result()
    return {
      ...identity,
      files: result.paths.map((relativePath) => ({
        relativePath,
        basename: posix.basename(relativePath),
        kind: isMobileBinaryPath(relativePath) ? 'binary' : 'text'
      })),
      totalCount: result.totalCount,
      truncated: truncated || result.totalCount > result.paths.length
    }
  }
}

export const fileSearchCalls: Record<string, RuntimeCall> = {
  'files.search': search,
  'files.searchPaths': listing(true),
  'files.listAll': listing(false)
}
