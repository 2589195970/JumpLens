/**
 * Keeps one JDT LS alive across plugin worker restarts.
 *
 * Orca stops the plugin worker when no editor uses it, and a fresh JDT LS needs about ten seconds (more right after an
 * abrupt stop). This small process owns JDT LS through stdio and serves a local pipe; each worker connects, proves it
 * knows the per-project token, and talks plain LSP. The broker hides the reconnections from JDT LS: it answers a second
 * `initialize` from its cache, drops repeated `initialized`, remaps request ids per connection, closes the documents a
 * departed worker left open, and answers JDT's own requests while no worker is connected.
 *
 * Started detached by `jdtls-daemon.ts` with one argument: the path of its spec file. It stops when JDT LS exits, when a
 * worker sends `orcaj/terminate`, or after `idleMs` without any worker.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node.js';

type Spec = { java: string; args: string[]; cwd: string; pipe: string; tokenFile: string; fingerprint: string; idleMs: number; logFile: string };
type Id = number | string;
type Msg = { jsonrpc?: string; id?: Id | null; method?: string; params?: any; result?: unknown; error?: unknown };
type Client = { socket: Socket; writer: StreamMessageWriter; open: Set<string>; accepted: boolean; closed: boolean };

const spec: Spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const token = readFileSync(spec.tokenFile, 'utf8').trim();

function log(message: string): void {
  try {
    if ((statSync(spec.logFile, { throwIfNoEntry: false })?.size ?? 0) > 1_000_000) writeFileSync(spec.logFile, '');
    appendFileSync(spec.logFile, `${new Date().toISOString()} ${message}\n`);
  } catch { /* logging must never take the broker down */ }
}

const isRequest = (m: Msg) => typeof m.method === 'string' && m.id !== undefined && m.id !== null;
const isNotification = (m: Msg) => typeof m.method === 'string' && (m.id === undefined || m.id === null);

let jdt: ReturnType<typeof spawn> | undefined;
let toJdt: StreamMessageWriter | undefined;
let client: Client | undefined;
let nextId = 1;
/** Our id towards JDT -> the connection and id the request came with. */
const routes = new Map<Id, { client: Client; id: Id }>();
/** JDT's requests forwarded to the current worker, kept to answer them if it leaves first. */
const serverPending = new Map<Id, Msg>();
const configCache = new Map<string, unknown>();
let initializeResult: { result?: unknown; error?: unknown } | undefined;
let initializeSent = false;
const initializeWaiters: { client: Client; id: Id }[] = [];
let initializedSent = false;
let ready = false;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let stopping = false;

function send(target: Client | undefined, message: Msg): void {
  if (!target || target.closed) return;
  target.writer.write({ jsonrpc: '2.0', ...message } as never).catch(() => {});
}

function toServer(message: Msg): void {
  toJdt?.write({ jsonrpc: '2.0', ...message } as never).catch((error) => log(`write to JDT failed: ${error}`));
}

/** Default answers to JDT's requests while no worker can answer them. */
function answerLocally(message: Msg): void {
  let result: unknown = null;
  if (message.method === 'workspace/configuration') {
    result = configCache.get(JSON.stringify(message.params)) ?? (message.params?.items ?? []).map(() => null);
  }
  toServer({ id: message.id!, result });
}

function startIdle(): void {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { log(`no worker for ${spec.idleMs} ms, stopping`); void terminate(); }, spec.idleMs);
}

function detach(target: Client, reason: string): void {
  if (target.closed) return;
  target.closed = true;
  target.socket.destroy();
  if (client !== target) return;
  client = undefined;
  log(`worker disconnected (${reason}); ${target.open.size} documents closed`);
  for (const uri of target.open) toServer({ method: 'textDocument/didClose', params: { textDocument: { uri } } });
  for (const pending of serverPending.values()) answerLocally(pending);
  serverPending.clear();
  for (const [id, route] of routes) if (route.client === target) routes.delete(id);
  for (let i = initializeWaiters.length - 1; i >= 0; i--) if (initializeWaiters[i].client === target) initializeWaiters.splice(i, 1);
  startIdle();
}

function fromClient(target: Client, message: Msg): void {
  if (!target.accepted) {
    // The first message must prove the worker knows this project's token.
    if (message.method !== 'orcaj/hello' || message.params?.token !== token) { log('rejected a connection without a valid token'); detach(target, 'bad hello'); return; }
    if (message.params?.fingerprint !== spec.fingerprint) {
      log('settings changed; stopping so a new broker starts with them');
      send(target, { method: 'orcaj/mismatch', params: {} });
      void terminate();
      return;
    }
    target.accepted = true;
    if (client && client !== target) detach(client, 'replaced by a new worker');
    client = target;
    clearTimeout(idleTimer);
    log('worker connected');
    send(target, { method: 'orcaj/state', params: { ready, reused: initializeResult !== undefined } });
    if (ready) send(target, { method: 'language/status', params: { type: 'ServiceReady', message: 'ServiceReady' } });
    return;
  }
  if (client !== target) return;
  if (isRequest(message)) {
    if (message.method === 'initialize') {
      if (initializeResult) { send(target, { id: message.id!, ...initializeResult }); return; }
      initializeWaiters.push({ client: target, id: message.id! });
      if (initializeSent) return;
      initializeSent = true;
      // JDT LS exits when the process named here dies: name the broker, which outlives the worker.
      toServer({ id: 'orcaj-initialize', method: 'initialize', params: { ...message.params, processId: process.pid } });
      return;
    }
    if (message.method === 'shutdown') { send(target, { id: message.id!, result: null }); return; }
    const id = nextId++;
    routes.set(id, { client: target, id: message.id! });
    toServer({ ...message, id });
    return;
  }
  if (isNotification(message)) {
    if (message.method === 'orcaj/terminate') { log('terminate requested'); void terminate(); return; }
    if (message.method === 'exit') return;
    if (message.method === 'initialized') { if (initializedSent) return; initializedSent = true; }
    if (message.method === 'textDocument/didOpen') target.open.add(message.params?.textDocument?.uri);
    if (message.method === 'textDocument/didClose') target.open.delete(message.params?.textDocument?.uri);
    if (message.method === '$/cancelRequest') {
      for (const [id, route] of routes) if (route.client === target && route.id === message.params?.id) { toServer({ method: '$/cancelRequest', params: { id } }); break; }
      return;
    }
    toServer(message);
    return;
  }
  // A response to one of JDT's requests.
  const pending = message.id !== undefined && message.id !== null ? serverPending.get(message.id) : undefined;
  if (pending) {
    serverPending.delete(message.id!);
    if (pending.method === 'workspace/configuration' && message.result !== undefined) configCache.set(JSON.stringify(pending.params), message.result);
  }
  toServer(message);
}

function fromServer(message: Msg): void {
  if (isRequest(message)) {
    if (client) { serverPending.set(message.id!, message); send(client, message); }
    else answerLocally(message);
    return;
  }
  if (isNotification(message)) {
    if (message.method === 'language/status' && message.params?.type === 'ServiceReady') { ready = true; log('JDT LS ready'); }
    send(client, message);
    return;
  }
  if (message.id === 'orcaj-initialize') {
    initializeResult = message.error ? { error: message.error } : { result: message.result };
    if (message.error) log(`initialize failed: ${JSON.stringify(message.error).slice(0, 500)}`);
    for (const waiter of initializeWaiters.splice(0)) if (waiter.client === client) send(waiter.client, { id: waiter.id, ...initializeResult });
    return;
  }
  if (message.id === 'orcaj-shutdown') return;
  const route = routes.get(message.id!);
  if (!route) return; // its worker is gone
  routes.delete(message.id!);
  send(route.client, { ...message, id: route.id });
}

async function terminate(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearTimeout(idleTimer);
  server.close();
  if (client) detach(client, 'broker stopping');
  if (jdt && jdt.exitCode === null) {
    toServer({ id: 'orcaj-shutdown', method: 'shutdown' });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    toServer({ method: 'exit' });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (jdt.exitCode === null) jdt.kill();
  }
  log('broker stopped');
  process.exit(0);
}

const server = createServer((socket) => {
  const writer = new StreamMessageWriter(socket);
  const reader = new StreamMessageReader(socket);
  const connection: Client = { socket, writer, open: new Set(), accepted: false, closed: false };
  reader.listen((message) => fromClient(connection, message as Msg));
  reader.onError(() => detach(connection, 'read error'));
  writer.onError(() => detach(connection, 'write error'));
  socket.on('close', () => detach(connection, 'closed'));
  socket.on('error', () => detach(connection, 'socket error'));
});

server.on('error', (error: NodeJS.ErrnoException) => {
  // Another broker already serves this project: leave, without starting a second JDT LS on the same data folder.
  log(`pipe unavailable (${error.code ?? error.message}); exiting`);
  process.exit(0);
});

server.listen(spec.pipe, () => {
  log(`broker ${process.pid} listening on ${spec.pipe}`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(spec.java, spec.args, { cwd: spec.cwd, env, stdio: 'pipe', windowsHide: true });
  jdt = child;
  toJdt = new StreamMessageWriter(child.stdin!);
  new StreamMessageReader(child.stdout!).listen((message) => fromServer(message as Msg));
  let stderr = '';
  child.stderr!.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-4000); });
  child.on('error', (error) => { log(`JDT LS failed to start: ${error.message}`); void terminate(); });
  child.on('exit', (code) => {
    log(`JDT LS exited (${code ?? 'signal'}) ${stderr.slice(-1500)}`);
    if (client) detach(client, 'JDT LS exited');
    server.close();
    process.exit(0);
  });
  startIdle();
});

process.on('uncaughtException', (error) => { log(`uncaught: ${error.stack ?? error}`); void terminate(); });
