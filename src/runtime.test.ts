import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { childEnv, JDT_SHA256, LOMBOK_SHA256, parseExtraEnv, TEMURIN, TEMURIN_RELEASE, validateSettings, withProfile } from './runtime';

test('every pinned download hash is a SHA-256 and every JDK build belongs to the pinned release', () => {
  const hex = /^[a-f0-9]{64}$/;
  assert.match(JDT_SHA256, hex);
  assert.match(LOMBOK_SHA256, hex);
  const version = TEMURIN_RELEASE.replace('jdk-', '').replace('+', '_');
  assert.deepEqual(Object.keys(TEMURIN).sort(), ['linux-aarch64', 'linux-x64', 'mac-aarch64', 'mac-x64', 'windows-x64']);
  for (const build of Object.values(TEMURIN)) {
    assert.match(build.sha256, hex);
    assert(build.file.includes(version), `${build.file} must be the ${TEMURIN_RELEASE} build`);
    assert.match(build.file, /\.(?:zip|tar\.gz)$/);
  }
});

test('child processes only inherit the minimal environment plus the variables the user lists', () => {
  const source = { PATH: '/bin', Path: undefined, HOME: '/home/u', JAVA_HOME: '/jdk', GITHUB_TOKEN: 'secret', NPM_TOKEN: 'secret', NEXUS_PASSWORD: 'p', LC_ALL: 'C', https_proxy: 'http://proxy' };
  const plain = childEnv([], source);
  assert.deepEqual(Object.keys(plain).sort(), ['HOME', 'JAVA_HOME', 'LC_ALL', 'PATH', 'https_proxy']);
  assert.equal(plain.GITHUB_TOKEN, undefined);
  const withExtra = childEnv(['nexus_password'], source);
  assert.equal(withExtra.NEXUS_PASSWORD, 'p', 'extra names are case-insensitive');
  assert.equal(withExtra.GITHUB_TOKEN, undefined);
});

test('Windows workers get the profile folders the Orca CLI needs, without overriding existing ones', () => {
  const filled = withProfile({ USERPROFILE: 'C:\\Users\\someone' }, 'win32');
  assert.equal(filled.APPDATA, path.join('C:\\Users\\someone', 'AppData', 'Roaming'));
  assert.equal(filled.LOCALAPPDATA, path.join('C:\\Users\\someone', 'AppData', 'Local'));
  assert.equal(withProfile({ USERPROFILE: 'C:\\x', APPDATA: 'D:\\roaming' }, 'win32').APPDATA, 'D:\\roaming');
  const posix = { PATH: '/bin' };
  assert.equal(withProfile(posix, 'linux'), posix, 'other platforms are left untouched');
});

test('extra environment names are parsed defensively', () => {
  assert.deepEqual(parseExtraEnv('NEXUS_USER, NEXUS_PASSWORD;NEXUS_USER  bad-name 1BAD'), ['NEXUS_USER', 'NEXUS_PASSWORD']);
  assert.deepEqual(parseExtraEnv(undefined), []);
  assert.deepEqual(parseExtraEnv(42), []);
});

test('path settings must be absolute existing folders before anything is executed', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'orcaj-settings-'));
  try {
    assert.deepEqual(await validateSettings({}), { extraEnv: '' });
    assert.deepEqual(await validateSettings({ javaHome: '' }), { extraEnv: '' });
    assert.equal((await validateSettings({ javaHome: folder, extraEnv: 'A_B, C' })).javaHome, path.normalize(folder));
    assert.equal((await validateSettings({ extraEnv: 'A_B, C' })).extraEnv, 'A_B,C');
    await assert.rejects(validateSettings({ javaHome: 'relative/jdk' }), /ruta absoluta/);
    await assert.rejects(validateSettings({ languageServerHome: path.join(folder, 'missing') }), /carpeta existente/);
    const file = path.join(folder, 'file.txt');
    await writeFile(file, 'x');
    await assert.rejects(validateSettings({ projectJavaHome: file }), /carpeta existente/);
    await assert.rejects(validateSettings({ javaHome: `${folder}\0` }), /ruta absoluta/);
    await assert.rejects(validateSettings({ javaHome: 123 as unknown as string }), /ruta absoluta/);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
