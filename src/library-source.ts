import { createHash } from 'node:crypto';
import { appendFile, chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { run } from './runtime';

/**
 * Orca only opens tabs for files inside the workspace, but JDK and library classes come from jars (`jdt:` URIs).
 * Their source is written to `<workspace>/.orcaj/sources/…`, kept out of git through `.git/info/exclude`, and opened read-only.
 */
export const LIBRARY_FOLDER = '.orcaj';
const LIBRARY_PATH = /[\\/]\.orcaj[\\/]sources[\\/]/;

export function isLibrarySource(file: string): boolean {
  return LIBRARY_PATH.test(file);
}

const safe = (name: string): string => {
  const cleaned = name.replace(/[^A-Za-z0-9._$-]/g, '_').replace(/^\.+$/, '_');
  return cleaned.slice(0, 120) || '_';
};

/** `jdt://contents/<jar>/<package>/<Class>.class?=…` → `<root>/.orcaj/sources/<jar>/<package dirs>/<Class>.java`. Never leaves `<root>/.orcaj/sources`. */
export function librarySourcePath(workspaceRoot: string, uri: string): string {
  const base = path.join(workspaceRoot, LIBRARY_FOLDER, 'sources');
  let segments: string[] = [];
  try { segments = new URL(uri).pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part)); } catch { /* fall back to a hash below */ }
  const hash = createHash('sha256').update(uri).digest('hex').slice(0, 8);
  if (uri.startsWith('file:') || segments.length < 2) {
    const name = safe(segments.at(-1) ?? 'source');
    return path.join(base, 'external', hash, /\.[A-Za-z]+$/.test(name) ? name : `${name}.java`);
  }
  const jar = safe(segments[0].split(/[\\/]/).pop() ?? 'library');
  const folders = segments.slice(1, -1).flatMap((part) => part.split('.')).map(safe);
  const name = safe(segments.at(-1)!.replace(/\.class$/i, '')) + '.java';
  return path.join(base, jar, ...folders, name);
}

const within = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/**
 * Creates `directory` (inside `root`) one component at a time and refuses symlinks or junctions on the way: a repository
 * that ships `.orcaj/sources` as a link must not be able to redirect the write somewhere else.
 */
async function ensurePlainDirectory(root: string, directory: string): Promise<void> {
  if (!within(root, directory)) throw new Error('La carpeta de fuentes queda fuera del workspace');
  let current = root;
  for (const part of path.relative(root, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = await lstat(current).catch(() => undefined);
    if (!info) await mkdir(current);
    else if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${current} no es una carpeta normal (¿enlace simbólico?); no se escribe ahí`);
  }
  if (!within(await realpath(root), await realpath(directory))) throw new Error('La carpeta de fuentes resuelve fuera del workspace');
}

/**
 * Writes the source once (and again only if it changed) and makes it read-only. Whatever already sits at `file`
 * that is not a plain file (a link, say) is removed, never followed, and the new file is created with `wx`.
 */
export async function writeLibrarySource(workspaceRoot: string, file: string, text: string): Promise<void> {
  await ensurePlainDirectory(workspaceRoot, path.dirname(file));
  const existing = await lstat(file).catch(() => undefined);
  if (existing?.isFile() && await readFile(file, 'utf8').then((current) => current === text, () => false)) return;
  if (existing) {
    if (existing.isFile()) await chmod(file, 0o666).catch(() => {}); // only ever on a verified regular file
    await rm(file, { force: true });
  }
  await writeFile(file, text, { flag: 'wx', mode: 0o444 });
}

const excluded = new Set<string>();
/** Adds `.orcaj/` to the repository's local exclude file (never committed) so the sources do not show up as untracked changes. */
export async function excludeFromGit(workspaceRoot: string): Promise<void> {
  if (excluded.has(workspaceRoot)) return;
  excluded.add(workspaceRoot);
  try {
    const { stdout } = await run('git', ['-C', workspaceRoot, '-c', 'core.fsmonitor=false', 'rev-parse', '--git-path', 'info/exclude'], { timeout: 10_000 });
    const file = path.resolve(workspaceRoot, stdout.trim());
    if ((await lstat(file).catch(() => undefined))?.isSymbolicLink()) return; // never append through a link
    const current = await readFile(file, 'utf8').catch(() => '');
    if (current.split(/\r?\n/).some((line) => line.trim() === `${LIBRARY_FOLDER}/`)) return;
    await mkdir(path.dirname(file), { recursive: true });
    await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${LIBRARY_FOLDER}/\n`);
  } catch { /* not a Git repository: there is nothing to exclude */ }
}
