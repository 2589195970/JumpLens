import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node.js';

const brokerSource = path.join(path.dirname(fileURLToPath(import.meta.url)), 'jdtls-broker.ts');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A tiny stand-in for JDT LS: answers like it and records every message it receives.
const FAKE_SERVER = String.raw`
import { appendFileSync } from 'node:fs';
const logFile = process.argv[2];
let buffer = Buffer.alloc(0);
let inits = 0;
const record = (message) => appendFileSync(logFile, JSON.stringify(message) + '\n');
const send = (message) => { const text = JSON.stringify({ jsonrpc: '2.0', ...message }); process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text); };
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf('\r\n\r\n'); if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
    buffer = buffer.subarray(end + 4 + length);
    handle(message);
  }
});
function handle(m) {
  record({ method: m.method, id: m.id, params: m.params, result: m.result });
  if (m.method === 'initialize') { inits++; send({ id: m.id, result: { capabilities: { fake: true }, inits, processId: m.params.processId } }); send({ method: 'language/status', params: { type: 'ServiceReady', message: 'ok' } }); }
  else if (m.method === 'textDocument/definition') setTimeout(() => send({ id: m.id, result: [{ uri: m.params.textDocument.uri, range: { start: { line: m.params.position.line, character: 0 }, end: { line: m.params.position.line, character: 1 } } }] }), m.params.delay ?? 0);
  else if (m.method === 'test/askClient') send({ id: 'srv-now', method: 'workspace/configuration', params: { items: [{ section: 'java' }] } });
  else if (m.method === 'test/askLater') setTimeout(() => send({ id: 'srv-later', method: 'workspace/configuration', params: { items: [{ section: 'java' }] } }), 300);
  else if (m.method === 'shutdown') send({ id: m.id, result: null });
  else if (m.method === 'exit') process.exit(0);
}
`;

async function connectTo(pipe: string, hello: unknown) {
  const socket = await new Promise<Socket>((resolve, reject) => { const s = connect(pipe); s.once('connect', () => resolve(s)); s.once('error', reject); });
  const connection = createMessageConnection(new StreamMessageReader(socket), new StreamMessageWriter(socket));
  const statuses: { type: string }[] = [];
  const state = { mismatch: false, closed: false };
  connection.onNotification('language/status', (params: { type: string }) => statuses.push(params));
  connection.onNotification('orcaj/mismatch', () => { state.mismatch = true; });
  connection.onNotification('orcaj/state', () => {});
  connection.onRequest('workspace/configuration', () => [{ fromClient: true }]);
  connection.onError(() => {});
  socket.on('close', () => { state.closed = true; });
  connection.listen();
  await connection.sendNotification('orcaj/hello', hello);
  return { socket, connection, statuses, state };
}

const definition = (connection: Awaited<ReturnType<typeof connectTo>>['connection'], line: number, delay = 0) =>
  connection.sendRequest<{ range: { start: { line: number } } }[]>('textDocument/definition', { textDocument: { uri: 'file:///a.java' }, position: { line, character: 0 }, delay });

test('the broker keeps one server alive across reconnecting workers', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'orcaj-broker-'));
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\orcaj-test-${randomBytes(6).toString('hex')}` : path.join(folder, 'b.sock');
  const fake = path.join(folder, 'fake-server.mjs');
  const received = path.join(folder, 'received.log');
  const tokenFile = path.join(folder, 'token');
  const token = randomBytes(32).toString('hex');
  await writeFile(fake, FAKE_SERVER);
  await writeFile(tokenFile, token);
  const specFile = path.join(folder, 'spec.json');
  await writeFile(specFile, JSON.stringify({ java: process.execPath, args: [fake, received], cwd: folder, pipe, tokenFile, fingerprint: 'fp-1', idleMs: 60_000, logFile: path.join(folder, 'broker.log') }));
  const broker = spawn(process.execPath, ['--import', 'tsx', brokerSource, specFile], { stdio: 'ignore' });
  const brokerExit = new Promise<void>((resolve) => broker.once('exit', () => resolve()));
  const messages = async () => (await readFile(received, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { method?: string; id?: unknown; params?: any; result?: unknown });
  try {
    for (let i = 0; i < 80; i++) { const probe = await new Promise<boolean>((resolve) => { const s = connect(pipe); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); }); if (probe) break; await sleep(150); }

    // First worker: real initialize, opens a document, answers one of the server's requests.
    const a = await connectTo(pipe, { token, fingerprint: 'fp-1' });
    const first = await a.connection.sendRequest<{ inits: number; processId: number }>('initialize', { processId: 4242 });
    assert.equal(first.inits, 1);
    assert.equal(first.processId, broker.pid, 'the server watches the broker, not the short-lived worker');
    await a.connection.sendNotification('initialized', {});
    await a.connection.sendNotification('textDocument/didOpen', { textDocument: { uri: 'file:///a.java', languageId: 'java', version: 1, text: 'class A {}' } });
    assert.equal((await definition(a.connection, 2))[0].range.start.line, 2);
    await a.connection.sendNotification('test/askClient', {});
    await sleep(300);
    // It leaves while a slow request is still running.
    void definition(a.connection, 3, 600).catch(() => {});
    await sleep(100);
    a.socket.destroy();
    await sleep(200);

    // Second worker: same server, cached initialize, readiness replayed, its ids never confused with the first's.
    const b = await connectTo(pipe, { token, fingerprint: 'fp-1' });
    await sleep(200);
    assert(b.statuses.some((status) => status.type === 'ServiceReady'), 'readiness is replayed to a reconnecting worker');
    const second = await b.connection.sendRequest<{ inits: number }>('initialize', { processId: 4343 });
    assert.equal(second.inits, 1, 'initialize is answered from the cache');
    await b.connection.sendNotification('initialized', {});
    await b.connection.sendNotification('textDocument/didOpen', { textDocument: { uri: 'file:///a.java', languageId: 'java', version: 1, text: 'class A {}' } });
    assert.equal((await definition(b.connection, 7, 900))[0].range.start.line, 7, 'the first worker\'s late answer does not reach the second');

    // The server asks something while nobody is connected: the broker answers from what the last worker said.
    await b.connection.sendNotification('test/askLater', {});
    b.socket.destroy();
    await sleep(800);

    const log = await messages();
    assert.equal(log.filter((m) => m.method === 'initialize').length, 1);
    assert.equal(log.filter((m) => m.method === 'initialized').length, 1);
    const opens = log.map((m, i) => ({ m, i })).filter(({ m }) => m.method === 'textDocument/didOpen').map(({ i }) => i);
    const closes = log.map((m, i) => ({ m, i })).filter(({ m }) => m.method === 'textDocument/didClose').map(({ i }) => i);
    assert(closes.length >= 1 && closes[0] > opens[0] && closes[0] < opens[1], 'the departed worker\'s document is closed before the next one opens it');
    assert.deepEqual(log.find((m) => m.id === 'srv-now' && !m.method)?.result, [{ fromClient: true }]);
    assert.deepEqual(log.find((m) => m.id === 'srv-later' && !m.method)?.result, [{ fromClient: true }], 'answered from the cache while no worker was connected');

    // A connection without the token is refused.
    const intruder = await connectTo(pipe, { token: 'wrong', fingerprint: 'fp-1' });
    await sleep(300);
    assert.equal(intruder.state.closed, true);

    // Different settings: the broker says so and stops, together with its server.
    const changed = await connectTo(pipe, { token, fingerprint: 'fp-2' });
    await Promise.race([brokerExit, sleep(10_000)]);
    assert.equal(changed.state.mismatch, true);
    assert.notEqual(broker.exitCode, null, 'the broker exits');
    const final = await messages();
    assert(final.some((m) => m.method === 'shutdown') && final.some((m) => m.method === 'exit'), 'the server gets an orderly shutdown');
  } finally {
    broker.kill();
    await Promise.race([brokerExit, sleep(5000)]);
    // Windows keeps the folder locked for a moment after the processes that used it exit.
    await rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});
