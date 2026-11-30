import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
const manifest = JSON.parse(await readFile('orca-plugin.json', 'utf8'));
const output = path.resolve('releases', `orcaj-${manifest.version}`);
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
// dist/web-runtime is the unpacked copy for development; the release carries only its single archive.
const unpacked = path.resolve('dist', 'web-runtime');
for (const item of ['orca-plugin.json', 'README.md', 'dist', 'docs', 'LICENSE', 'syntaxes', 'themes']) await cp(item, path.join(output, item), { recursive: true, filter: (file) => path.resolve(file) !== unpacked && !path.resolve(file).startsWith(unpacked + path.sep) });
console.log(output);
