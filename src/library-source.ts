import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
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

/** Writes the source once (and again only if it changed) and makes it read-only. */
export async function writeLibrarySource(file: string, text: string): Promise<void> {
  if (await readFile(file, 'utf8').then((current) => current === text, () => false)) return;
  await mkdir(path.dirname(file), { recursive: true });
  await chmod(file, 0o666).catch(() => {});
  await writeFile(file, text);
  await chmod(file, 0o444).catch(() => {});
}

const excluded = new Set<string>();
/** Adds `.orcaj/` to the repository's local exclude file (never committed) so the sources do not show up as untracked changes. */
export async function excludeFromGit(workspaceRoot: string): Promise<void> {
  if (excluded.has(workspaceRoot)) return;
  excluded.add(workspaceRoot);
  try {
    const { stdout } = await run('git', ['-C', workspaceRoot, '-c', 'core.fsmonitor=false', 'rev-parse', '--git-path', 'info/exclude'], { timeout: 10_000 });
    const file = path.resolve(workspaceRoot, stdout.trim());
    const current = await readFile(file, 'utf8').catch(() => '');
    if (current.split(/\r?\n/).some((line) => line.trim() === `${LIBRARY_FOLDER}/`)) return;
    await mkdir(path.dirname(file), { recursive: true });
    await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${LIBRARY_FOLDER}/\n`);
  } catch { /* not a Git repository: there is nothing to exclude */ }
}
