import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamMessageWriter } from 'vscode-jsonrpc/node.js';
import { CACHE } from './runtime';

/** Bump when the broker's wire protocol changes, so an old broker is replaced instead of reused. */
const PROTOCOL = 1;
const IDLE_MS = 8 * 60 * 60_000;
const MAX_BROKERS = 3;
export const DAEMONS = path.join(CACHE, 'daemons');

export type Launch = { java: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv };
export type Daemon = { socket: Socket; token: string; fingerprint: string; reused: boolean; logFile: string };

export function brokerScript(): string | undefined {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'jdtls-broker.mjs');
  return existsSync(file) ? file : undefined; // only in the built plugin, not when tests run the TypeScript sources
}

export function pipePath(key: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? `\\\\.\\pipe\\orcaj-jdtls-${key}` : path.join(DAEMONS, `${key}.sock`);
}

/** Changes whenever anything that shapes the running JDT LS changes (Java, arguments, folder, environment values, protocol). */
export function fingerprint(launch: Launch): string {
  const env = Object.entries(launch.env).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify({ PROTOCOL, java: launch.java, args: launch.args, cwd: launch.cwd, env })).digest('hex').slice(0, 32);
}

function tryConnect(pipe: string, timeoutMs: number): Promise<Socket | undefined> {
  return new Promise((resolve) => {
    const socket = connect(pipe);
    const done = (value: Socket | undefined) => { clearTimeout(timer); socket.removeAllListeners('error'); resolve(value); };
    const timer = setTimeout(() => { socket.destroy(); done(undefined); }, timeoutMs);
    socket.once('connect', () => done(socket));
    socket.once('error', () => { socket.destroy(); done(undefined); });
  });
}

/** The per-project secret a worker must present; only the user's account can read the cache folder. */
async function projectToken(file: string): Promise<string> {
  const existing = await readFile(file, 'utf8').then((text) => text.trim(), () => '');
  if (/^[a-f0-9]{64}$/.test(existing)) return existing;
  const token = randomBytes(32).toString('hex');
  await writeFile(file, token, { mode: 0o600 });
  return token;
}

/** Asks a running broker to stop and waits until its pipe is gone. */
export async function stopBroker(key: string, timeoutMs = 10_000): Promise<void> {
  const pipe = pipePath(key);
  const socket = await tryConnect(pipe, 1000);
  if (!socket) return;
  const token = await readFile(path.join(DAEMONS, `${key}.token`), 'utf8').then((text) => text.trim(), () => '');
  const spec = await readFile(path.join(DAEMONS, `${key}.json`), 'utf8').then((text) => JSON.parse(text) as { fingerprint?: string }, () => ({} as { fingerprint?: string }));
  const writer = new StreamMessageWriter(socket);
  await writer.write({ jsonrpc: '2.0', method: 'orcaj/hello', params: { token, fingerprint: spec.fingerprint } } as never).catch(() => {});
  await writer.write({ jsonrpc: '2.0', method: 'orcaj/terminate' } as never).catch(() => {});
  socket.end();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await tryConnect(pipe, 500);
    if (!probe) return;
    probe.destroy();
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** Keeps at most MAX_BROKERS Java servers alive (about 1 GB each): stops the least recently used ones. */
async function trimBrokers(keep: string): Promise<void> {
  const specs = (await readdir(DAEMONS).catch(() => [] as string[])).filter((name) => name.endsWith('.json'));
  const alive: { key: string; used: number }[] = [];
  for (const name of specs) {
    const key = name.slice(0, -5);
    if (key === keep) continue;
    const socket = await tryConnect(pipePath(key), 500);
    if (!socket) continue;
    socket.destroy();
    alive.push({ key, used: (await stat(path.join(DAEMONS, name)).catch(() => undefined))?.mtimeMs ?? 0 });
  }
  alive.sort((a, b) => a.used - b.used);
  while (alive.length >= MAX_BROKERS) await stopBroker(alive.shift()!.key);
}

/**
 * Connects to the project's JDT LS broker, starting one first when none runs (or when the running one was started with
 * different settings). The caller sends `orcaj/hello` with the returned token and fingerprint before anything else.
 */
export async function openDaemon(key: string, launch: Launch, log: (message: string) => void): Promise<Daemon> {
  const script = brokerScript();
  if (!script) throw new Error('broker not built');
  await mkdir(DAEMONS, { recursive: true });
  const pipe = pipePath(key);
  const specFile = path.join(DAEMONS, `${key}.json`);
  const logFile = path.join(DAEMONS, `${key}.log`);
  const tokenFile = path.join(DAEMONS, `${key}.token`);
  const token = await projectToken(tokenFile);
  const wanted = fingerprint(launch);
  const running = await readFile(specFile, 'utf8').then((text) => (JSON.parse(text) as { fingerprint?: string }).fingerprint, () => undefined);

  let socket = await tryConnect(pipe, 1000);
  if (socket && running !== wanted) {
    log('Java server settings changed; restarting the shared Java server');
    socket.destroy();
    await stopBroker(key);
    socket = undefined;
  }
  if (socket) {
    await utimes(specFile, new Date(), new Date()).catch(() => {});
    return { socket, token, fingerprint: wanted, reused: true, logFile };
  }

  await trimBrokers(key);
  if (process.platform !== 'win32') await rm(pipe, { force: true });
  await writeFile(specFile, JSON.stringify({ java: launch.java, args: launch.args, cwd: launch.cwd, pipe, tokenFile, fingerprint: wanted, idleMs: IDLE_MS, logFile }));
  // Orca runs workers on its own executable; ELECTRON_RUN_AS_NODE makes it behave as plain Node for the broker.
  const child = spawn(process.execPath, [script, specFile], {
    detached: true, stdio: 'ignore', windowsHide: true, cwd: launch.cwd,
    env: { ...launch.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
  });
  child.unref();
  log(`Started a shared Java server (broker ${child.pid}); it stays alive between sessions`);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    socket = await tryConnect(pipe, 1000);
    if (socket) return { socket, token, fingerprint: wanted, reused: false, logFile };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the shared Java server did not start; see ${logFile}`);
}
