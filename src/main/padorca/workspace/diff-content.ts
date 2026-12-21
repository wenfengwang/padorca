import { isUtf8 } from 'node:buffer'
import { isBinaryBuffer } from '../../../shared/file-preview/binary-buffer'
import { getDiskBaselineSignature } from '../../../shared/file-write/disk-baseline-signature'
import type { GitDiffEncodingOptions } from '../../../shared/git/diff/git-diff-encoding'
import type { GitDiffResult } from '../../../shared/git/diff/git-diff-compare-types'
import { buildDiffResult } from '../../git/source-control/diffs/diff-result'
import {
  decodeGitDiffUtf16Text,
  decodeLegacyGitDiffText
} from '../../git/source-control/diffs/git-diff-text-encoding'

async function decodeSide(input: string | Buffer, options: GitDiffEncodingOptions) {
  // Exec returns UTF-8 text, not bytes. A replacement character may be irreversible transport loss.
  if (typeof input === 'string') {
    return input.includes('�') || input.includes('\0') ? undefined : input
  }
  const binary = isBinaryBuffer(input)
  const utf16 = await decodeGitDiffUtf16Text(input, options.fileEncoding, binary)
  if (utf16 !== undefined) {
    return utf16
  }
  if (binary) {
    return undefined
  }
  if (isUtf8(input)) {
    return input.toString('utf8')
  }
  return decodeLegacyGitDiffText(input, options)
}

export async function diffContent(
  original: string,
  modified: string | Buffer,
  encoding: GitDiffEncodingOptions = {},
  deleted = false
): Promise<GitDiffResult> {
  const [left, right] = await Promise.all([
    decodeSide(original, encoding),
    decodeSide(modified, encoding)
  ])
  const binary = left === undefined || right === undefined
  const result = buildDiffResult(
    binary ? '' : left,
    binary ? '' : right,
    left === undefined,
    right === undefined
  )
  if (result.kind === 'binary' && deleted) {
    return { ...result, modifiedDeleted: true }
  }
  if (result.kind === 'text' && typeof modified !== 'string' && !isUtf8(modified)) {
    result.modifiedUtf8DiskSignature = getDiskBaselineSignature(modified.toString('utf8'))
  }
  return result
}
