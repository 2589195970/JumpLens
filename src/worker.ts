import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { activeWorkspace, CLI, CLI_ENV, documentContext, inside, sourceFiles, matchDocument } from './project';
import { ensureRuntime, run, type Runtime } from './runtime';
import { LanguageServer } from './language-server';
import { WebLanguageServer } from './web-language-server';
import type { NavigationServer } from './navigation-server';
import { languageForPath } from './languages';
import { NavigationHistory } from './history';
import { searchTargets, sourcePreview, uniqueTargets } from './candidates';
import { describeTarget, describeVirtualTarget } from './target-source';
import { errorMessage, SESSION_LOST, type DocumentContext, type LocationSnapshot, type NavigationKind, type Range, type Settings, type Target, type Workspace } from './types';
import { registerReview } from './review-worker';
import { excludeFromGit, isLibrarySource, librarySourcePath, writeLibrarySource } from './library-source';
import { hostActiveWorkspace } from './host-workspace';

type Session = { context: DocumentContext; text: string; lastUsed: number };
type ServerEntry = { server: NavigationServer; lastUsed: number };
let cleanup: (() => void) | undefined;

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Parámetros de la solicitud no válidos');
  return input as Record<string, unknown>;
}
function source(input: unknown): string {
  if (typeof input !== 'string' || input.length > 2 * 1024 * 1024) throw new Error('El archivo es demasiado grande o su contenido no es válido');
  return input;
}

/** Same API, but a handler that throws leaves a line in the plugin log (the editor only shows the message briefly). */
function withLoggedHandlers(host: OrcaWorkerApi): OrcaWorkerApi {
  const handle = (name: string, handler: (input: unknown, caller: PanelRequestContext) => unknown) => host.panels.handle(name as never, (async (input: unknown, caller: PanelRequestContext) => {
    try { return await handler(input, caller); }
    catch (error) { host.log(`${name} falló: ${errorMessage(error)}`); throw error; }
  }) as never);
  return { ...host, panels: { handle: handle as unknown as OrcaWorkerApi['panels']['handle'], post: host.panels.post.bind(host.panels) as OrcaWorkerApi['panels']['post'] } };
}

export default function activate(host: OrcaWorkerApi): void {
  const orca = withLoggedHandlers(host);
  // Names only, never values: the worker may run with a reduced environment and this is the quickest way to know which.
  orca.log(`entorno del worker: ${Object.keys(process.env).sort().join(',')} | ejecutable: ${process.execPath} | cwd: ${process.cwd()}`);
  const sessions = new Map<string, Session>();
  const servers = new Map<string, ServerEntry>();
  const pending = new Map<string, LocationSnapshot & { navigationId: number; at: number }>();
  let navigationId = 0;
  const permitted = new Map<string, Set<string>>();
  const histories = new Map<string, NavigationHistory>();
  const attachVersions = new Map<string, number>();
  const sourceChoices = new Map<string, { workspace: Workspace; candidates: string[] }>();
  let runtime: Promise<Runtime> | undefined;
  const progressUpdates = new Map<string, string>();
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  function flushProgress(): void {
    progressTimer = undefined;
    for (const [panel, message] of [...progressUpdates].slice(0, 3)) {
      progressUpdates.delete(panel);
      orca.panels.post('progress', { message }, { panel });
    }
    if (progressUpdates.size) { progressTimer = setTimeout(flushProgress, 250); progressTimer.unref(); }
  }
  function postProgress(panel: string, message: string): void {
    orca.log(`progreso: ${message}`);
    progressUpdates.set(panel, message);
    if (!progressTimer) { progressTimer = setTimeout(flushProgress, 250); progressTimer.unref(); }
  }

  const serverKey = (context: DocumentContext) => `${languageForPath(context.path) === 'java' ? 'java' : 'web'}:${context.root}`;
  async function serverFor(session: Session): Promise<NavigationServer> {
    const root = session.context.root;
    const key = serverKey(session.context);
    const serverProgress = (message: string) => {
      for (const [panel, current] of sessions) if (serverKey(current.context) === key) postProgress(panel, message);
    };
    const old = servers.get(key);
    if (old?.server.healthy) { old.lastUsed = Date.now(); return old.server; }
    const java = languageForPath(session.context.path) === 'java';
    let resolved: Runtime | undefined;
    if (java) {
      if (!runtime) runtime = orca.settings.get().then((settings) => ensureRuntime(settings as Settings, serverProgress)).catch((error) => { runtime = undefined; throw error; });
      resolved = await runtime;
    }
    // Another editor can finish preparing the same server while this one awaits the runtime.
    const current = servers.get(key);
    if (current?.server.healthy) { current.lastUsed = Date.now(); return current.server; }
    if (servers.size >= 3) {
      const oldest = [...servers].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      if (oldest) { oldest[1].server.dispose(); servers.delete(oldest[0]); }
    }
    const server = java ? new LanguageServer(root, resolved!, serverProgress, (message) => orca.log(message)) : new WebLanguageServer(root, serverProgress, (message) => orca.log(message));
    servers.set(key, { server, lastUsed: Date.now() });
    return server;
  }

  function sessionFor(context: PanelRequestContext): Session {
    const session = sessions.get(context.panel.id);
    if (!session) throw new Error(SESSION_LOST);
    session.lastUsed = Date.now();
    return session;
  }

  function historyFor(session: Session): NavigationHistory {
    const key = session.context.workspace.selector;
    if (!histories.has(key)) histories.set(key, new NavigationHistory());
    return histories.get(key)!;
  }

  function originOf(session: Session, range: unknown, viewport?: unknown): LocationSnapshot {
    const value = object(range);
    for (const side of ['start', 'end']) {
      const point = object(value[side]);
      if (!Number.isInteger(point.line) || !Number.isInteger(point.character) || Number(point.line) < 0 || Number(point.character) < 0) throw new Error('Posición de navegación no válida');
    }
    let scroll: { top: number; left: number } | undefined;
    if (viewport && typeof viewport === 'object') {
      const point = viewport as Record<string, unknown>;
      if (typeof point.top === 'number' && typeof point.left === 'number' && Number.isFinite(point.top) && Number.isFinite(point.left)) scroll = { top: Math.max(0, point.top), left: Math.max(0, point.left) };
    }
    return { uri: session.context.uri, range: value as unknown as Range, label: path.basename(session.context.path), ...(scroll ? { viewport: scroll } : {}) };
  }

  /** The file of a jump opened within the last 15 s whose content equals `text` (a new tab binding to it), if any. */
  async function expectedDestination(workspace: Workspace, text: string): Promise<string | undefined> {
    const wanted = text.replace(/\r\n/g, '\n');
    for (const [uri, jump] of [...pending].reverse().slice(0, 5)) {
      if (Date.now() - jump.at > 15_000) break;
      try {
        const file = await realpath(fileURLToPath(uri));
        if (inside(workspace.root, file) && (await readFile(file, 'utf8')).replace(/\r\n/g, '\n') === wanted) return file;
      } catch { /* gone or unreadable: fall back to the scan */ }
    }
    return undefined;
  }

  /** Remembers where the jump started (for Back/Forward) and tells every editor of this workspace. */
  function recordJump(session: Session, origin: LocationSnapshot): void {
    historyFor(session).record(origin);
    for (const [panel, other] of sessions) {
      if (other.context.workspace.selector === session.context.workspace.selector) orca.panels.post('history', historyFor(session).state, { panel });
    }
  }

  async function openFile(session: Session, target: LocationSnapshot): Promise<void> {
    const file = await realpath(fileURLToPath(target.uri));
    if (!inside(session.context.workspace.root, file)) throw new Error('El archivo de destino no está en el workspace actual');
    const destination = { ...target, navigationId: ++navigationId, at: Date.now() };
    pending.set(target.uri, destination);
    while (pending.size > 100) pending.delete(pending.keys().next().value!);
    const hostId = session.context.workspace.hostWorkspaceId;
    let opened = false;
    if (hostId) {
      // The tab is positioned by the 'reveal' below (editor.open takes no line), so the API is enough.
      // The API wants a path relative to the workspace, with forward slashes.
      const relative = path.relative(session.context.workspace.root, file).split(path.sep).join('/');
      opened = await orca.host.call('editor.open', { workspaceId: hostId, path: relative }).then(() => true, (error) => { orca.log(`editor.open falló, se usa la CLI: ${errorMessage(error)}`); return false; });
    }
    if (!opened) await run(CLI, ['file', 'open', file, '--line', String(target.range.start.line + 1), '--column', String(target.range.start.character + 1), '--worktree', session.context.workspace.selector, '--focus', '--json'], { timeout: 12_000, env: CLI_ENV });
    for (const [panel, other] of sessions) {
      if (other.context.uri === target.uri) orca.panels.post('reveal', { uri: target.uri, range: target.range, navigationId: destination.navigationId, ...(target.viewport ? { viewport: target.viewport } : {}) }, { panel });
    }
  }

  orca.panels.handle('attach', async (input, caller) => {
    const data = object(input);
    const text = source(data.text);
    const attachVersion = (attachVersions.get(caller.panel.id) ?? 0) + 1;
    attachVersions.set(caller.panel.id, attachVersion);
    orca.panels.post('progress', { message: 'Identificando el archivo actual…' }, { panel: caller.panel.id });
    const started = Date.now();
    const lap = (stage: string) => orca.log(`attach ${stage}: ${Date.now() - started} ms`);
    lap('start');
    // In-process API first (milliseconds); the CLI (about a second per call) when the API is unavailable or ambiguous.
    const viaApi = await hostActiveWorkspace(orca.host, (message) => orca.log(message)).catch((error) => { orca.log(`API de Orca no disponible, se usa la CLI: ${errorMessage(error)}`); return undefined; });
    const workspace = viaApi ?? await activeWorkspace().catch((error) => { orca.log(`attach workspace failed: ${errorMessage(error)}`); throw error; });
    lap(`workspace (${viaApi ? 'API' : 'CLI'})`);
    // A tab we just opened ourselves for a jump: its file is known, so skip scanning the whole workspace (verified by content).
    const expected = typeof data.path === 'string' ? undefined : await expectedDestination(workspace, text);
    const candidates = expected ? [expected] : await matchDocument(workspace.root, text, data.readOnly === true).catch((error) => { orca.log(`attach match failed: ${errorMessage(error)}`); throw error; });
    lap(`candidates=${candidates.length}${expected ? ' (destino esperado)' : ''}`);
    if (attachVersions.get(caller.panel.id) !== attachVersion) throw new Error('Se cambió de archivo; se canceló la identificación anterior');
    sourceChoices.set(caller.panel.id, { workspace, candidates });
    const chosen = typeof data.path === 'string' ? data.path : candidates.length === 1 ? candidates[0] : undefined;
    if (!chosen) {
      if (!candidates.length) throw new Error(data.readOnly === true ? 'Este código de solo lectura difiere de la versión del workspace; abrí la versión histórica desde el lector de commits de OrcaJ' : 'No se encontró en el workspace actual el archivo correspondiente; guardá el archivo y reconectá');
      return { candidates: candidates.map((file) => ({ path: file, label: path.relative(workspace.root, file) })) };
    }
    if (!candidates.includes(chosen)) throw new Error('Cambió la coincidencia de archivos; elegí de nuevo');
    const context = await documentContext(chosen, workspace);
    if (attachVersions.get(caller.panel.id) !== attachVersion) throw new Error('Se cambió de archivo; se canceló la identificación anterior');
    const previous = sessions.get(caller.panel.id);
    const session = { context, text, lastUsed: Date.now() };
    sessions.set(caller.panel.id, session);
    orca.log(`Archivo Java vinculado: ${context.path}`);
    if (previous && previous.context.uri !== context.uri && ![...sessions.values()].some((other) => other.context.uri === previous.context.uri)) {
      void servers.get(serverKey(previous.context))?.server.close(previous.context.uri).catch((error) => orca.log(errorMessage(error)));
    }
    permitted.set(caller.panel.id, new Set([context.uri]));
    const location = pending.get(context.uri);
    const selection = location?.range ?? null;
    if (location) orca.log(`Java posición de destino: ${context.path}:${location.range.start.line + 1}${location.viewport ? ' (restaurando el scroll)' : ''}`);
    void serverFor(session).then((server) => server.sync(context.uri, text)).catch((error) => {
      orca.log(`servidor de lenguaje falló: ${errorMessage(error)}`);
      if (sessions.get(caller.panel.id) === session) orca.panels.post('progress', { message: errorMessage(error) }, { panel: caller.panel.id });
    });
    return { uri: context.uri, path: context.path, root: context.root, selection, viewport: location?.viewport ?? null, navigationId: location?.navigationId ?? null };
  });

  orca.panels.handle('reveal-done', (input, caller) => {
    const data = object(input);
    const session = sessionFor(caller);
    const destination = pending.get(session.context.uri);
    if (data.uri === session.context.uri && destination && destination.navigationId === data.navigationId) {
      pending.delete(session.context.uri);
      orca.log(`Java ubicado: ${session.context.path}:${destination.range.start.line + 1}`);
    }
    return { ok: true };
  });

  async function targetText(session: Session, target: Target, signal?: AbortSignal): Promise<string> {
    const buffer = [...sessions.values()].find((other) => other.context.uri === target.uri);
    if (buffer) return buffer.text;
    if (target.uri.startsWith('file:')) return readFile(fileURLToPath(target.uri), 'utf8');
    if (target.uri.startsWith('jdt:')) return (await serverFor(session)).virtualText(target.uri, signal);
    throw new Error('Tipo de documento de destino no compatible');
  }

  orca.panels.handle('preview-source', async (input, caller) => {
    const selected = object(input).path;
    const choices = sourceChoices.get(caller.panel.id);
    if (typeof selected !== 'string' || !choices?.candidates.includes(selected)) throw new Error('Cambiaron los candidatos del archivo actual; elegí de nuevo');
    return sourcePreview(await readFile(selected, 'utf8'), { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, path.relative(choices.workspace.root, selected));
  });

  orca.panels.handle('preview', async (input, caller) => {
    const target = object(input) as unknown as Target;
    const session = sessionFor(caller);
    if (!permitted.get(caller.panel.id)?.has(target.uri)) throw new Error('El destino de la vista previa venció; volvé a consultar');
    return sourcePreview(await targetText(session, target, caller.signal), target.range, target.label);
  });

  orca.panels.handle('files', async (input, caller) => {
    const session = sessionFor(caller);
    const query = object(input).query;
    if (typeof query !== 'string' || query.length > 300) throw new Error('Criterio de búsqueda de archivos no válido');
    const files = (await sourceFiles(session.context.workspace.root)).filter((file) => !isLibrarySource(file));
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
    const targets = searchTargets(files.map((file) => ({ uri: pathToFileURL(file).href, label: path.relative(session.context.workspace.root, file), symbol: path.basename(file), range })), query);
    const shown = targets.slice(0, 100);
    const allowed = permitted.get(caller.panel.id)!;
    for (const target of shown) allowed.add(target.uri);
    return { targets: shown, total: targets.length };
  });

  orca.panels.handle('sync', async (input, caller) => {
    const session = sessionFor(caller);
    session.text = source(object(input).text);
    await (await serverFor(session)).sync(session.context.uri, session.text);
    return { ok: true };
  });

  orca.panels.handle('semantic', async (input, caller) => {
    const session = sessionFor(caller);
    const text = source(object(input).text);
    session.text = text;
    const server = await serverFor(session);
    const tokens = await server.semanticTokens?.(session.context.uri, text, caller.signal) ?? [];
    if (sessions.get(caller.panel.id) !== session || session.text !== text) return [];
    return tokens;
  });

  const disposeReview = registerReview(orca, (context, text) => serverFor({ context, text, lastUsed: Date.now() }));

  orca.panels.handle('navigate', async (input, caller) => {
    const navigationStarted = Date.now();
    const data = object(input);
    const session = sessionFor(caller);
    const text = source(data.text);
    const position = object(data.position);
    const kind = data.kind as NavigationKind;
    if (!['definition', 'implementation', 'references', 'typeDefinition'].includes(kind) || !Number.isInteger(position.line) || !Number.isInteger(position.character) || Number(position.line) < 0 || Number(position.character) < 0) throw new Error('Posición de salto no válida');
    session.text = text;
    const server = await serverFor(session);
    const point = { line: Number(position.line), character: Number(position.character) };
    let effectiveKind = kind;
    let targets = uniqueTargets(await server.navigate(session.context.uri, text, point, kind, caller.signal));
    const only = targets.length === 1 ? targets[0] : undefined;
    if (kind === 'definition' && only?.uri === session.context.uri &&
        (point.line > only.range.start.line || point.line === only.range.start.line && point.character >= only.range.start.character) &&
        (point.line < only.range.end.line || point.line === only.range.end.line && point.character < only.range.end.character)) {
      effectiveKind = 'references';
      targets = uniqueTargets(await server.navigate(session.context.uri, text, point, 'references', caller.signal));
    }
    if (sessions.get(caller.panel.id) !== session) throw new Error('Se cambió de archivo; se canceló la consulta de navegación anterior');
    orca.log(`Java ${kind}: ${session.context.path}:${Number(position.line) + 1}:${Number(position.character) + 1} -> ${targets.length} resultados (${Date.now() - navigationStarted} ms)`);
    const allowed = permitted.get(caller.panel.id)!;
    const texts = new Map<string, string>();
    for (let index = 0; index < targets.length; index++) {
      const target = targets[index];
      allowed.add(target.uri);
      if (target.uri.startsWith('file:')) {
        if (!texts.has(target.uri)) texts.set(target.uri, await targetText(session, target, caller.signal).catch(() => ''));
        targets[index] = describeTarget(target, texts.get(target.uri)!, session.context.workspace.root);
      } else targets[index] = describeVirtualTarget(target);
    }
    return { targets, kind: effectiveKind };
  });

  orca.panels.handle('open', async (input, caller) => {
    const openStarted = Date.now();
    const data = object(input);
    const session = sessionFor(caller);
    const target = data as unknown as Target;
    if (typeof target.uri !== 'string' || !permitted.get(caller.panel.id)?.has(target.uri)) throw new Error('El destino no pertenece a los resultados de esta consulta de navegación');
    const range = object(target.range);
    const start = object(range.start);
    if (!Number.isInteger(start.line) || !Number.isInteger(start.character) || Number(start.line) < 0 || Number(start.character) < 0) throw new Error('Posición de destino no válida');
    // Library and JDK classes: write their source inside the workspace and open it as a real read-only tab; the overlay is the fallback.
    const asLibraryTab = async (text: string): Promise<{ virtual?: boolean; opened?: boolean; text?: string; uri?: string; range?: Range; label?: string }> => {
      try {
        const origin = originOf(session, data.origin, data.originViewport);
        const copy = librarySourcePath(session.context.workspace.root, target.uri);
        await writeLibrarySource(session.context.workspace.root, copy, text);
        await excludeFromGit(session.context.workspace.root);
        await openFile(session, { ...target, uri: pathToFileURL(copy).href });
        orca.log(`Fuente de biblioteca abierta: ${copy}:${target.range.start.line + 1} (${Date.now() - openStarted} ms)`);
        recordJump(session, origin);
        return { opened: true };
      } catch (error) {
        orca.log(`No se pudo abrir la fuente como pestaña, se muestra en el panel: ${errorMessage(error)}`);
        return { virtual: true, text, uri: target.uri, range: target.range, label: target.label };
      }
    };
    if (target.uri.startsWith('jdt:')) return asLibraryTab(await (await serverFor(session)).virtualText(target.uri, caller.signal));
    if (!target.uri.startsWith('file:')) throw new Error('El tipo de documento de destino actual no es compatible');
    const file = await realpath(fileURLToPath(target.uri));
    if (!inside(session.context.workspace.root, file)) return asLibraryTab(await readFile(file, 'utf8'));
    const origin = originOf(session, data.origin, data.originViewport);
    await openFile(session, target);
    orca.log(`Java abierto: ${file}:${target.range.start.line + 1} (${Date.now() - openStarted} ms)`);
    recordJump(session, origin);
    return { opened: true };
  });

  // Orca stops a worker that gets no requests for a few minutes, and the Java server dies with it. Open editors ping while they live.
  orca.panels.handle('keepalive', () => ({ ok: true }));
  // Ctrl+hover underline: does this position resolve to something? Never starts a server and never waits for the import.
  orca.panels.handle('probe', async (input, caller) => {
    const session = sessionFor(caller);
    const position = object(object(input).position);
    if (!Number.isInteger(position.line) || !Number.isInteger(position.character) || Number(position.line) < 0 || Number(position.character) < 0) throw new Error('Posición no válida');
    const server = servers.get(serverKey(session.context))?.server;
    if (!server?.analysisReady) return { ok: false };
    const targets = await server.navigate(session.context.uri, session.text, { line: Number(position.line), character: Number(position.character) }, 'definition', caller.signal);
    return { ok: targets.length > 0 };
  });
  orca.panels.handle('history-state', (_input, caller) => historyFor(sessionFor(caller)).state);
  orca.panels.handle('history', async (input, caller) => {
    const data = object(input);
    if (data.direction !== 'back' && data.direction !== 'forward') throw new Error('Dirección de navegación no válida');
    const session = sessionFor(caller);
    const history = historyFor(session);
    const destination = history.peek(data.direction);
    if (destination) await openFile(session, destination);
    const target = destination ? history.move(data.direction, originOf(session, data.origin, data.viewport)) : undefined;
    for (const [panel, other] of sessions) {
      if (other.context.workspace.selector === session.context.workspace.selector) orca.panels.post('history', history.state, { panel });
    }
    if (target) orca.log(`Java ${data.direction}: ${target.uri}:${target.range.start.line + 1}`);
    return { target: target ?? null };
  });

  orca.panels.handle('restart', async (_input, caller) => {
    const session = sessionFor(caller);
    servers.get(serverKey(session.context))?.server.dispose();
    servers.delete(serverKey(session.context));
    runtime = undefined;
    await (await serverFor(session)).sync(session.context.uri, session.text);
    return { ok: true };
  });

  orca.panels.handle('detach', async (_input, caller) => {
    const session = sessions.get(caller.panel.id);
    sessions.delete(caller.panel.id);
    progressUpdates.delete(caller.panel.id);
    permitted.delete(caller.panel.id);
    attachVersions.delete(caller.panel.id);
    sourceChoices.delete(caller.panel.id);
    if (session && ![...sessions.values()].some((other) => other.context.uri === session.context.uri)) await servers.get(serverKey(session.context))?.server.close(session.context.uri);
    return { ok: true };
  });

  const timer = setInterval(() => {
    const cutoff = Date.now() - 20 * 60_000;
    for (const [root, entry] of servers) if (entry.lastUsed < cutoff) { entry.server.dispose(); servers.delete(root); }
  }, 60_000);
  timer.unref();
  cleanup = () => { clearInterval(timer); clearTimeout(progressTimer); progressUpdates.clear(); disposeReview(); for (const { server } of servers.values()) server.dispose(); servers.clear(); sessions.clear(); };
}

export function deactivate(): void { cleanup?.(); cleanup = undefined; }
