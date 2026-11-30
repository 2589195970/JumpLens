import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { excludeFromGit, isLibrarySource, librarySourcePath, writeLibrarySource } from './library-source';
import { run } from './runtime';
import { inside } from './project';

const root = path.resolve('/workspace');
const sources = path.join(root, '.orcaj', 'sources');

test('JDK and library classes map to a readable path under .orcaj/sources', () => {
  const jdk = librarySourcePath(root, 'jdt://contents/rt.jar/java.lang.annotation/RetentionPolicy.class?=proj/%5C%2Fjdk%5C%2Frt.jar%3Cjava.lang.annotation(RetentionPolicy.class');
  assert.equal(jdk, path.join(sources, 'rt.jar', 'java', 'lang', 'annotation', 'RetentionPolicy.java'));
  const spring = librarySourcePath(root, 'jdt://contents/spring-core-6.1.4.jar/org.springframework.core/SpringVersion.class');
  assert.equal(spring, path.join(sources, 'spring-core-6.1.4.jar', 'org', 'springframework', 'core', 'SpringVersion.java'));
  assert(isLibrarySource(jdk));
  assert(!isLibrarySource(path.join(root, 'src', 'main', 'java', 'App.java')));
});

test('hostile URIs can never escape .orcaj/sources', () => {
  for (const uri of ['jdt://contents/..%2F..%2Fevil.jar/..%2F../Evil.class', 'jdt://contents/a.jar/../../Evil.class', 'jdt://contents/a.jar/%2E%2E/x/Evil.class', 'file:///etc/passwd', 'jdt:///', 'not a uri', 'jdt://contents/C%3A%5CUsers%5Cme%5C.m2%5Clib.jar/pkg/Name.class']) {
    const result = librarySourcePath(root, uri);
    assert(inside(sources, result), `${uri} -> ${result}`);
    assert(result.endsWith('.java') || /\.[A-Za-z]+$/.test(result), result);
  }
  assert.equal(path.basename(librarySourcePath(root, 'jdt://contents/C%3A%5CUsers%5Cme%5C.m2%5Clib.jar/pkg/Name.class')), 'Name.java');
  assert(librarySourcePath(root, 'jdt://contents/C%3A%5CUsers%5Cme%5C.m2%5Clib.jar/pkg/Name.class').includes('lib.jar'));
});

test('library files outside the workspace keep their own name and a unique folder', () => {
  const a = librarySourcePath(root, 'file:///other/place/Util.java');
  const b = librarySourcePath(root, 'file:///another/place/Util.java');
  assert.equal(path.basename(a), 'Util.java');
  assert.notEqual(a, b);
});

test('sources are written once, become read-only and are rewritten only when they change', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'orcaj-lib-'));
  try {
    const file = path.join(folder, '.orcaj', 'sources', 'rt.jar', 'A.java');
    await writeLibrarySource(folder, file, 'class A {}');
    assert.equal(await readFile(file, 'utf8'), 'class A {}');
    const first = (await stat(file)).mtimeMs;
    await writeLibrarySource(folder, file, 'class A {}');
    assert.equal((await stat(file)).mtimeMs, first, 'identical content is not rewritten');
    await writeLibrarySource(folder, file, 'class A { int x; }');
    assert.equal(await readFile(file, 'utf8'), 'class A { int x; }');
    await assert.rejects(writeFile(file, 'edited'), 'the copy is read-only');
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('a repository cannot redirect the write through symbolic links', async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'orcaj-link-ws-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'orcaj-link-out-'));
  try {
    const victim = path.join(outside, 'precious.txt');
    await writeFile(victim, 'keep me');
    try { await symlink(victim, path.join(workspace, 'probe-link')); } catch { t.skip('symbolic links are not available here'); return; }
    // 1) the file itself is a link planted by the repository
    const target = path.join(workspace, '.orcaj', 'sources', 'rt.jar', 'java', 'lang', 'String.java');
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(victim, target);
    await writeLibrarySource(workspace, target, 'class String {}');
    assert.equal(await readFile(victim, 'utf8'), 'keep me', 'the link target is untouched');
    assert.equal((await lstat(target)).isSymbolicLink(), false, 'the link was replaced, not followed');
    assert.equal(await readFile(target, 'utf8'), 'class String {}');
    // 2) a folder on the way is a link to somewhere else
    const hijacked = path.join(workspace, '.orcaj', 'sources', 'evil.jar');
    await symlink(outside, hijacked, 'junction');
    await assert.rejects(writeLibrarySource(workspace, path.join(hijacked, 'pkg', 'Evil.java'), 'class Evil {}'), /symbolic link|regular directory/);
    assert.deepEqual(await readdir(outside), ['precious.txt'], 'nothing was created outside the workspace');
    // 3) .orcaj itself is a link
    const other = await mkdtemp(path.join(tmpdir(), 'orcaj-link-ws2-'));
    try {
      await symlink(outside, path.join(other, '.orcaj'), 'junction');
      await assert.rejects(writeLibrarySource(other, path.join(other, '.orcaj', 'sources', 'x', 'C.java'), 'class C {}'), /symbolic link|regular directory/);
      assert.deepEqual(await readdir(outside), ['precious.txt']);
    } finally { await rm(other, { recursive: true, force: true }); }
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('.orcaj/ is added once to the local git exclude file and nothing else changes', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'orcaj-git-'));
  try {
    await run('git', ['-C', folder, 'init', '-q']);
    await excludeFromGit(folder);
    const exclude = path.join(folder, '.git', 'info', 'exclude');
    const once = await readFile(exclude, 'utf8');
    assert.equal(once.split(/\r?\n/).filter((line) => line === '.orcaj/').length, 1);
    await excludeFromGit(folder);
    assert.equal(await readFile(exclude, 'utf8'), once);
    await writeLibrarySource(folder, path.join(folder, '.orcaj', 'sources', 'x', 'B.java'), 'class B {}');
    assert.equal((await run('git', ['-C', folder, 'status', '--porcelain'])).stdout.trim(), '', 'copies do not show up as untracked');
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('outside a git repository there is simply nothing to exclude', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'orcaj-nogit-'));
  try { await excludeFromGit(folder); } finally { await rm(folder, { recursive: true, force: true }); }
});
