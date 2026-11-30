import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { CACHE, run, systemTar } from './runtime';
import type { Progress } from './types';

/**
 * The Vue/TypeScript server (about 1,430 files) ships as a single archive. Orca re-hashes every file of a plugin when it
 * opens one of its editor tabs (its integrity check, cached for only 10 s): with the loose files that took 2-3 s per tab,
 * with one archive it takes about 50 ms. The archive is unpacked into the cache on first use, after checking its SHA-256,
 * which the build writes into this bundle.
 */
declare const __WEB_RUNTIME_SHA256__: string | undefined;
const EXPECTED = typeof __WEB_RUNTIME_SHA256__ === 'string' ? __WEB_RUNTIME_SHA256__ : undefined;

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

let unpacking: Promise<string> | undefined;

/** Folder holding `typescript`, `@vue/language-server`, … for this plugin build. */
export function webRuntimeModules(progress: Progress = () => {}): Promise<string> {
  return unpacking ??= locate(progress).catch((error) => { unpacking = undefined; throw error; });
}

async function locate(progress: Progress): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const archive = path.join(here, 'web-runtime.tar.gz');
  if (EXPECTED && existsSync(archive)) {
    const name = `web-runtime-${EXPECTED.slice(0, 16)}`;
    const target = path.join(CACHE, name);
    const modules = path.join(target, 'web-runtime', 'node_modules');
    if (existsSync(path.join(target, '.ready'))) return modules;
    progress('Preparing the Vue / TypeScript service (first use)…');
    if (await sha256(archive) !== EXPECTED) throw new Error('The Vue / TypeScript runtime archive does not match this build; reinstall the plugin');
    await mkdir(CACHE, { recursive: true });
    const staging = `${target}.partial-${randomUUID()}`;
    await mkdir(staging, { recursive: true });
    try {
      await run(systemTar(), ['-xzf', archive, '-C', staging], { timeout: 180_000 });
      await writeFile(path.join(staging, '.ready'), EXPECTED);
      try { await rename(staging, target); }
      catch (error) { if (!existsSync(path.join(target, '.ready'))) throw error; }
    } finally { await rm(staging, { recursive: true, force: true }); }
    // Older builds' copies are no longer needed (best effort: one may still be in use by a running server).
    for (const entry of await readdir(CACHE).catch(() => [] as string[])) {
      if (entry.startsWith('web-runtime-') && entry !== name && !entry.includes('.partial-')) await rm(path.join(CACHE, entry), { recursive: true, force: true }).catch(() => {});
    }
    return modules;
  }
  // Development and tests: the unpacked copy the build leaves in dist/.
  const dist = existsSync(path.join(here, 'web-runtime')) ? here : path.resolve(here, '../dist');
  return path.join(dist, 'web-runtime', 'node_modules');
}
