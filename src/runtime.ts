import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { access, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { Progress, Settings } from './types';

export const run = promisify(execFile);

/** Windows' own bsdtar: a GNU tar earlier on PATH (Git, MSYS) reads `C:\…` as a remote host and fails. */
export function systemTar(): string {
  if (process.platform !== 'win32') return 'tar';
  const file = path.join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'tar.exe');
  return existsSync(file) ? file : 'tar';
}
export const CACHE = path.join(homedir(), '.cache', 'orca-java-navigation');
export const JDT_VERSION = '1.63.0';
const JDT_ARCHIVE = 'jdt-language-server-1.63.0-202610191322.tar.gz';
const JDT_URL = `https://download.eclipse.org/jdtls/milestones/${JDT_VERSION}/${JDT_ARCHIVE}`;
// Every downloaded runtime has its SHA-256 pinned here, so the check never depends on the server that serves the file.
export const JDT_SHA256 = 'b1f2abe0b3cccb462cf64fb4a5587c7d09df60cf8be7748b152cbd89d018bdc4';
export const LOMBOK_SHA256 = '3488a4e9994c26596baaceebee58cad36a50e3bdaec5be72b5834d3c3b560306';
export const TEMURIN_RELEASE = 'jdk-25.0.5.1+2';
const TEMURIN_BASE = 'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.5.1%2B2/';
export const TEMURIN: Record<string, { file: string; sha256: string }> = {
  'windows-x64': { file: 'OpenJDK25U-jdk_x64_windows_hotspot_25.0.5.1_2.zip', sha256: '849d380ab0a64d9098e7d3a2de28beb73841c3b255c8284f019ccd8748c5eb5b' },
  'linux-x64': { file: 'OpenJDK25U-jdk_x64_linux_hotspot_25.0.5.1_2.tar.gz', sha256: '760f91b22c3efc9bd1b64ff950598231be82928cc807e30691a0e7a2995a62c0' },
  'linux-aarch64': { file: 'OpenJDK25U-jdk_aarch64_linux_hotspot_25.0.5.1_2.tar.gz', sha256: 'c37879e0d08eeb1baa69fcbb7758cd455b7b1c0ceab1e2a136ccb1713c530984' },
  'mac-x64': { file: 'OpenJDK25U-jdk_x64_mac_hotspot_25.0.5.1_2.tar.gz', sha256: 'b4b96fb7b9babd1b4faab1238e1835d0d7dd77b0690d220643c749a9ac00db36' },
  'mac-aarch64': { file: 'OpenJDK25U-jdk_aarch64_mac_hotspot_25.0.5.1_2.tar.gz', sha256: '248353ea41be39d5d2c1c67c7ce0ae4d1668966aacd0c5308464bc1be42f677b' }
};
export type Runtime = { java: string; server: string; projectJavaHome?: string; projectJavaName?: string; lombok?: string; extraEnv: string[] };

/** Environment variables a child process may inherit. Anything else (tokens, API keys…) is dropped unless the user lists it in the `extraEnv` setting. */
const ENV_ALLOWED = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ',
  'TMP', 'TEMP', 'TMPDIR', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'OS', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMPUTERNAME',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'JAVA_HOME', 'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS',
  'M2_HOME', 'MAVEN_OPTS', 'MAVEN_CONFIG', 'MAVEN_ARGS', 'GRADLE_USER_HOME', 'GRADLE_OPTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR'
]);
const ENV_PREFIXES = ['LC_', 'XDG_'];
export function parseExtraEnv(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return [...new Set(value.split(/[\s,;]+/).filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))].slice(0, 50);
}
export function childEnv(extra: string[] = [], source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const wanted = new Set(extra.map((name) => name.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    const key = name.toUpperCase();
    if (value !== undefined && (ENV_ALLOWED.has(key) || wanted.has(key) || ENV_PREFIXES.some((prefix) => key.startsWith(prefix)))) env[name] = value;
  }
  return env;
}

/** Orca starts plugin workers without APPDATA/LOCALAPPDATA on Windows; its CLI (to find the running app), Maven and Gradle need them. */
export function withProfile(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (platform !== 'win32') return env;
  const home = env.USERPROFILE || homedir();
  return { ...env, APPDATA: env.APPDATA || path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: env.LOCALAPPDATA || path.join(home, 'AppData', 'Local') };
}

/** Settings are editable from the editor frame, so they are checked before any of them is used to start a process. */
export async function validateSettings(settings: Settings): Promise<Settings> {
  const checked: Settings = {};
  for (const key of ['javaHome', 'projectJavaHome', 'languageServerHome'] as const) {
    const value = (settings as Record<string, unknown>)[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' || value.includes('\0') || !path.isAbsolute(value)) throw new Error(`Setting ${key} must be an absolute path to a folder`);
    if (!await stat(value).then((info) => info.isDirectory(), () => false)) throw new Error(`Setting ${key} does not point to an existing folder: ${value}`);
    checked[key] = path.normalize(value);
  }
  return { ...checked, extraEnv: parseExtraEnv((settings as Record<string, unknown>).extraEnv).join(',') };
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false);
}

async function download(url: string, destination: string, sha256: string, progress: Progress): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
  if (!response.ok || !response.body) throw new Error(`Download failed (HTTP ${response.status}): ${url}`);
  const size = Number(response.headers.get('content-length'));
  const hash = createHash('sha256');
  let received = 0;
  let lastUpdate = 0;
  const meter = new Transform({ transform(chunk, _encoding, callback) {
    received += chunk.length;
    if (received > 600 * 1024 * 1024) return callback(new Error('The downloaded file exceeds the maximum allowed size'));
    hash.update(chunk);
    if (Date.now() - lastUpdate > 1000) {
      lastUpdate = Date.now();
      progress(`Downloading runtime components: ${Math.round(received / 1024 / 1024)} MB${size ? ` / ${Math.round(size / 1024 / 1024)} MB` : ''}`);
    }
    callback(null, chunk);
  }});
  await pipeline(Readable.fromWeb(response.body as never), meter, createWriteStream(destination, { flags: 'wx' }));
  if (hash.digest('hex') !== sha256.toLowerCase()) throw new Error('Download verification failed; please try again');
}

async function extract(url: string, checksum: string, destination: string, progress: Progress): Promise<void> {
  await mkdir(CACHE, { recursive: true });
  const staging = `${destination}.partial-${randomUUID()}`;
  const archive = `${staging}.tar.gz`;
  await mkdir(staging, { recursive: true });
  try {
    await download(url, archive, checksum, progress);
    progress('Verification passed; extracting runtime components…');
    // No -z: tar detects .tar.gz and .zip (Temurin ships a zip on Windows) by content.
    await run(systemTar(), ['-xf', archive, '-C', staging], { timeout: 120_000 });
    try { await rename(staging, destination); }
    catch (error) { if (!await exists(destination)) throw error; }
  } finally {
    await rm(archive, { force: true });
    await rm(staging, { force: true, recursive: true });
  }
}

const JAVA = process.platform === 'win32' ? 'java.exe' : 'java';
const JAVA_SUFFIXES = [`bin/${JAVA}`, `Contents/Home/bin/${JAVA}`];

async function findJava(directory: string): Promise<string | null> {
  for (const suffix of JAVA_SUFFIXES) {
    const file = path.join(directory, suffix);
    if (await exists(file)) return file;
  }
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    for (const suffix of JAVA_SUFFIXES) {
      const file = path.join(directory, entry.name, suffix);
      if (await exists(file)) return file;
    }
  }
  return null;
}

async function validJava(file: string): Promise<boolean> {
  try {
    const { stderr, stdout } = await run(file, ['-version'], { timeout: 10_000 });
    return Number(`${stderr}${stdout}`.match(/version "(\d+)/)?.[1] ?? 0) >= 25;
  } catch { return false; }
}

async function ensureJava(settings: Settings, progress: Progress): Promise<string> {
  if (settings.javaHome) {
    const java = await findJava(settings.javaHome);
    if (!java || !await validJava(java)) throw new Error('The language server JDK requires Java 25 or later; check the plugin settings');
    return java;
  }
  const cached = path.join(CACHE, 'jdk-25');
  if (await exists(cached)) {
    const java = await findJava(cached);
    if (java && await validJava(java)) return java;
  }
  const candidates = [process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, `bin/${JAVA}`), 'java'];
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await run('/usr/libexec/java_home', ['-v', '25'], { timeout: 8000 });
      candidates.unshift(path.join(stdout.trim(), 'bin/java'));
    } catch { /* A managed runtime is available below. */ }
  }
  for (const java of candidates) if (java && await validJava(java)) return java;
  const os = process.platform === 'darwin' ? 'mac' : process.platform === 'linux' ? 'linux' : process.platform === 'win32' ? 'windows' : null;
  const architecture = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x64' : null;
  if (!os || !architecture) throw new Error('Set the Java 25 installation folder in the plugin settings');
  const build = TEMURIN[`${os}-${architecture}`];
  if (!build) throw new Error('Set the Java 25 installation folder in the plugin settings');
  progress(`First use: preparing the Java runtime for the language service (Temurin ${TEMURIN_RELEASE})…`);
  await extract(`${TEMURIN_BASE}${build.file}`, build.sha256, cached, progress);
  const java = await findJava(cached);
  if (!java || !await validJava(java)) throw new Error('Failed to install the Java runtime');
  return java;
}

export async function ensureRuntime(rawSettings: Settings = {}, progress: Progress = () => {}): Promise<Runtime> {
  const settings = await validateSettings(rawSettings);
  const java = await ensureJava(settings, progress);
  const server = settings.languageServerHome || path.join(CACHE, `jdtls-${JDT_VERSION}`);
  if (!await exists(path.join(server, 'plugins'))) {
    if (settings.languageServerHome) throw new Error('The JDT LS folder is missing its plugins folder; check the plugin settings');
    progress('First use: preparing the Java language server…');
    await extract(JDT_URL, JDT_SHA256, server, progress);
  }
  let projectJavaHome = settings.projectJavaHome;
  if (!projectJavaHome && process.platform === 'darwin') {
    try { projectJavaHome = (await run('/usr/libexec/java_home', ['-v', '1.8'], { timeout: 8000 })).stdout.trim(); }
    catch { /* JDT LS can also use its configured default runtime. */ }
  }
  let projectJavaName: string | undefined;
  if (projectJavaHome) {
    const release = await readFile(path.join(projectJavaHome, 'release'), 'utf8').catch(() => '');
    let major = release.match(/JAVA_VERSION="(1\.8|\d+)/)?.[1];
    if (!major) {
      const version = await run(path.join(projectJavaHome, `bin/${JAVA}`), ['-version'], { timeout: 10_000 });
      major = `${version.stderr}${version.stdout}`.match(/version "(1\.8|\d+)/)?.[1];
    }
    if (!major) throw new Error('Could not determine the project JDK version; check the project JDK folder in the plugin settings');
    projectJavaName = `JavaSE-${major}`;
  }
  const lombok = path.join(CACHE, 'lombok-1.18.42.jar');
  if (!await exists(lombok)) {
    progress('Preparing Lombok analysis support…');
    const temporary = `${lombok}.${randomUUID()}.part`;
    try {
      await download('https://repo.maven.apache.org/maven2/org/projectlombok/lombok/1.18.42/lombok-1.18.42.jar', temporary, LOMBOK_SHA256, progress);
      await rename(temporary, lombok);
    } finally { await rm(temporary, { force: true }); }
  }
  progress('Java runtime ready');
  return { java, server, projectJavaHome, projectJavaName, lombok, extraEnv: parseExtraEnv(settings.extraEnv) };
}
