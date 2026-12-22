import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

async function canonicalDirectory(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    const parent = dirname(path)
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      error.code !== 'ENOENT' ||
      parent === path
    ) {
      throw error
    }
    return join(await canonicalDirectory(parent), basename(path))
  }
}

export async function openDatabase(dbPath: string, web: string): Promise<DatabaseSync> {
  const path = resolve(dbPath)
  const directory = await canonicalDirectory(dirname(path))
  const database = join(directory, basename(path))
  const fromWeb = relative(await realpath(web), database)
  if (!isAbsolute(fromWeb) && fromWeb !== '..' && !fromWeb.startsWith(`..${sep}`)) {
    throw new Error('Keep PADORCA_DB_PATH outside the web root')
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  try {
    const file = await open(database, 'wx', 0o600)
    await file.close()
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') {
      throw error
    }
    const file = await lstat(database)
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      (process.platform !== 'win32' && (file.mode & 0o077) !== 0)
    ) {
      throw new Error('PADORCA_DB_PATH must be a private regular file (mode 0600) without links')
    }
  }
  const db = new DatabaseSync(database)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;')
  return db
}
