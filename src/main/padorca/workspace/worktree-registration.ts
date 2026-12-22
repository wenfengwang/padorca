import { posix } from 'node:path'
import { parseWorktreeList } from '../../../shared/git/worktrees/git-worktree-porcelain-parser'
import type { RuntimeContext } from '../context'
import type { RegisteredRepo } from './catalog'
import { git, inside, invalid, run, stdout, verifyPaths } from './sandbox'

// Destructive operations need the unfiltered list, including unavailable nested checkouts.
export async function registeredWorktrees(ctx: RuntimeContext, repo: RegisteredRepo) {
  const args = ['worktree', 'list', '--porcelain']
  let result = await git(ctx, repo.cwd, [...args, '-z'])
  if (result.exitCode === 129) {
    result = await git(ctx, repo.cwd, args)
  }
  const rows = parseWorktreeList(stdout(result, 'Cannot enumerate Git worktrees.'), {
    nulDelimited: true
  })
  if (!rows.some((item) => item.isMainWorktree && !item.isBare && item.path === repo.path)) {
    invalid('Git checkout no longer matches the repository.')
  }
  return rows
}

export async function checkoutMarker(ctx: RuntimeContext, repo: RegisteredRepo, path: string) {
  const cwd = inside(repo.root, path)
  const gitDir = stdout(
    await git(ctx, cwd, ['rev-parse', '--absolute-git-dir']),
    'Cannot verify the checkout registration.'
  ).replace(/\n$/, '')
  const parent = posix.join(repo.path, '.git', 'worktrees')
  if (
    posix.dirname(gitDir) !== parent ||
    posix.normalize(gitDir) !== gitDir ||
    /\p{Cc}/u.test(gitDir)
  ) {
    invalid('The worktree has an unexpected Git directory.')
  }
  const registration = posix.relative(repo.root, gitDir)
  await verifyPaths(ctx, repo.root, [registration, posix.join(registration, 'gitdir')])
  return stdout(
    await run(ctx, '.', [
      'stat',
      '--printf=%d:%i:%z\\n',
      '--',
      posix.join(cwd, '.git'),
      posix.join(registration, 'gitdir')
    ]),
    'Cannot verify the worktree registration.'
  )
}
