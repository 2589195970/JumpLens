import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CancellationTokenSource, createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node.js';
import { CACHE, childEnv, withProfile, type Runtime } from './runtime';
import { normalizeLocations, type NavigationKind, type Position, type Progress, type Target } from './types';
import { decodeSemanticTokens, tokenTypes, tokenModifiers, type TokenLegend, type SemanticSpan } from './semantic';

/** Knobs that trade start-up and import time for features; the benchmark varies them, the plugin uses the defaults. */
export type JdtTuning = { jvm?: string[]; downloadSources?: boolean; autobuild?: boolean };
// Same family of flags VS Code's Java extension uses; measured about 1.7 s faster on warm starts than the default G1 setup.
export const DEFAULT_JVM = ['-Xmx1G', '-Xms256m', '-XX:+UseParallelGC', '-XX:GCTimeRatio=4', '-XX:AdaptiveSizePolicyWeight=90', '-Dsun.zip.disableMemoryMapping=true'];

export class LanguageServer {
  private connection?: MessageConnection;
  private child?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private documents = new Map<string, { text: string; version: number }>();
  private queue = Promise.resolve();
  private initialization?: Promise<void>;
  private resolveInitialized?: () => void;
  private stderr = '';
  private stopped = false;
  private serviceReady = false;
  /** When JDT LS last reported progress (importing, building, indexing). Right after an abrupt stop it recompiles everything and answers "nothing" meanwhile. */
  private lastActivity = 0;
  private semanticLegend?: TokenLegend;

  constructor(readonly root: string, private runtime: Runtime, private progress: Progress, private log: Progress = () => {}, private tuning: JdtTuning = {}) {}

  start(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('El servicio de lenguaje Java se detuvo; probá de nuevo'));
    return this.ready ??= this.launch();
  }

  private async launch(): Promise<void> {
    const workspace = path.join(CACHE, 'workspaces', createHash('sha256').update(this.root).digest('hex').slice(0, 24));
    await mkdir(workspace, { recursive: true });
    const plugins = await readdir(path.join(this.runtime.server, 'plugins'));
    const launcher = plugins.find((file) => /^org\.eclipse\.equinox\.launcher_[^/]+\.jar$/.test(file));
    if (!launcher) throw new Error('Falta el componente de arranque de JDT LS');
    const platform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';
    const configNames = process.arch === 'arm64' ? [`config_${platform}_arm`, `config_${platform}`] : [`config_${platform}`];
    let template: string | undefined;
    for (const name of configNames) {
      const location = path.join(this.runtime.server, name);
      if (await stat(location).then((s) => s.isDirectory(), () => false)) { template = location; break; }
    }
    if (!template) throw new Error('Falta la configuración de JDT LS para esta plataforma');
    const config = path.join(workspace, 'configuration');
    await cp(template, config, { recursive: true, force: false });
    const args = ['-Declipse.application=org.eclipse.jdt.ls.core.id1', '-Dosgi.bundles.defaultStartLevel=4', '-Declipse.product=org.eclipse.jdt.ls.core.product', '-Djava.import.generatesMetadataFilesAtProjectRoot=false', '-Dlog.level=WARNING', '-Dfile.encoding=UTF-8', ...(this.tuning.jvm ?? DEFAULT_JVM), '--add-modules=ALL-SYSTEM', '--add-opens', 'java.base/java.util=ALL-UNNAMED', '--add-opens', 'java.base/java.lang=ALL-UNNAMED'];
    const lombok = plugins.find((name) => /lombok.*\.jar$/i.test(name));
    if (this.runtime.lombok) args.push(`-javaagent:${this.runtime.lombok}`);
    else if (lombok) args.push(`-javaagent:${path.join(this.runtime.server, 'plugins', lombok)}`);
    args.push('-jar', path.join(this.runtime.server, 'plugins', launcher), '-configuration', config, '-data', path.join(workspace, 'data'));
    this.progress('Iniciando el servicio de análisis de Java…');
    const child = spawn(this.runtime.java, args, { cwd: this.root, env: withProfile(childEnv(this.runtime.extraEnv)), stdio: 'pipe' });
    this.child = child;
    child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + String(chunk)).slice(-6000); });
    const connection = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
    this.connection = connection;
    child.on('error', (error) => { this.log(error.message); connection.dispose(); this.stopped = true; this.resolveInitialized?.(); });
    child.on('exit', (code) => { this.log(`JDT LS terminó: ${code ?? 'signal'} ${this.stderr}`); this.stopped = true; connection.dispose(); this.resolveInitialized?.(); });
    connection.onError((error) => this.log(String(error)));
    connection.onRequest('workspace/configuration', (params: { items: { section?: string }[] }) => params.items.map((item) => item.section === 'java' ? this.javaSettings() : null));
    connection.onRequest('client/registerCapability', () => null);
    connection.onRequest('client/unregisterCapability', () => null);
    connection.onRequest('window/workDoneProgress/create', () => null);
    connection.onRequest('window/showMessageRequest', () => null);
    connection.onNotification('window/logMessage', (params: { message: string }) => this.log(params.message));
    connection.onNotification('window/showMessage', (params: { message: string }) => this.progress(params.message));
    this.initialization = new Promise((resolve) => { this.resolveInitialized = resolve; });
    connection.onNotification('language/status', (status: { type: string; message: string }) => {
      if (status.type === 'ServiceReady') { this.serviceReady = true; this.resolveInitialized?.(); this.progress('Análisis de Java listo'); }
      else this.progress(status.message || 'Analizando el proyecto Java…');
    });
    connection.onNotification('$/progress', (params: { value?: { title?: string; message?: string; kind?: string } }) => {
      this.lastActivity = Date.now();
      const message = params.value?.message ?? params.value?.title;
      if (message) this.progress(message);
    });
    connection.onNotification('language/progressReport', (params: { task?: string; subTask?: string }) => { this.lastActivity = Date.now(); if (params.subTask || params.task) this.progress(params.subTask || params.task!); });
    connection.listen();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 120_000);
    try {
      const initialized = await this.request<{ capabilities?: { semanticTokensProvider?: { legend?: TokenLegend } } }>('initialize', {
        processId: process.pid,
        clientInfo: { name: 'OrcaJ', version: '0.4.0' },
        rootUri: pathToFileURL(this.root).href,
        workspaceFolders: [{ uri: pathToFileURL(this.root).href, name: path.basename(this.root) }],
        capabilities: {
          workspace: { configuration: true, workspaceFolders: true },
          textDocument: { synchronization: { didSave: true }, definition: { linkSupport: true }, implementation: { linkSupport: true }, references: {},
            semanticTokens: { requests: { full: true, range: false }, tokenTypes, tokenModifiers, formats: ['relative'], multilineTokenSupport: false, overlappingTokenSupport: false } },
          window: { workDoneProgress: true },
          general: { positionEncodings: ['utf-16'] }
        },
        initializationOptions: { settings: { java: this.javaSettings() }, extendedClientCapabilities: { classFileContentsSupport: true, progressReportProvider: true } }
      }, timeout.signal);
      this.semanticLegend = initialized.capabilities?.semanticTokensProvider?.legend;
      await connection.sendNotification('initialized', {});
      await connection.sendNotification('workspace/didChangeConfiguration', { settings: { java: this.javaSettings() } });
    } catch (error) {
      this.dispose();
      throw new Error(`No se pudo iniciar el servicio de análisis de Java: ${error instanceof Error ? error.message : error}`);
    } finally { clearTimeout(timer); }
  }

  private javaSettings(): Record<string, unknown> {
    return {
      home: this.runtime.projectJavaHome,
      configuration: { updateBuildConfiguration: 'automatic', ...(this.runtime.projectJavaHome ? { runtimes: [{ name: this.runtime.projectJavaName ?? 'JavaSE-1.8', path: this.runtime.projectJavaHome, default: true }] } : {}) },
      import: { maven: { enabled: true }, gradle: { enabled: true }, generatesMetadataFilesAtProjectRoot: false, exclusions: ['**/node_modules/**', '**/.git/**'] },
      maven: { downloadSources: this.tuning.downloadSources ?? true },
      autobuild: { enabled: this.tuning.autobuild ?? true },
      referencesCodeLens: { enabled: false },
      implementationCodeLens: { enabled: false }
    };
  }

  private async request<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    if (!this.connection || this.stopped) throw new Error(`El servicio de análisis de Java no está disponible${this.stderr ? `: ${this.stderr.slice(-500)}` : ''}`);
    const cancellation = new CancellationTokenSource();
    const abort = () => cancellation.cancel();
    if (signal?.aborted) throw new Error('Solicitud cancelada');
    signal?.addEventListener('abort', abort, { once: true });
    try { return await this.connection.sendRequest<T>(method, params, cancellation.token); }
    finally { signal?.removeEventListener('abort', abort); cancellation.dispose(); }
  }

  async sync(uri: string, text: string): Promise<void> {
    await this.start();
    const action = this.queue.then(async () => {
      const old = this.documents.get(uri);
      if (old?.text === text) return;
      const version = (old?.version ?? 0) + 1;
      if (!old) await this.connection!.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: 'java', version, text } });
      else await this.connection!.sendNotification('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
      this.documents.set(uri, { text, version });
    });
    this.queue = action.catch(() => {});
    return action;
  }

  async navigate(uri: string, text: string, position: Position, kind: NavigationKind, signal?: AbortSignal): Promise<Target[]> {
    await this.sync(uri, text);
    const params = { textDocument: { uri }, position, ...(kind === 'references' ? { context: { includeDeclaration: false } } : {}) };
    let targets = normalizeLocations(await this.request(`textDocument/${kind}`, params, signal));
    if (!targets.length && this.initialization) {
      this.progress('Terminando el análisis del proyecto, esperá un momento…');
      // Wait only on the first import; later requests should return an honest empty result.
      const imported = this.initialization;
      this.initialization = undefined;
      const timeout = new Promise<void>((resolve) => { const timer = setTimeout(resolve, 30_000); timer.unref(); });
      await Promise.race([imported, timeout]);
      if (signal?.aborted) throw new Error('Solicitud cancelada');
      targets = normalizeLocations(await this.request(`textDocument/${kind}`, params, signal));
    }
    // Still compiling or indexing: an empty answer now would be wrong, so wait for it to settle (at most 90 s) and ask once more.
    if (!targets.length && this.busy()) {
      this.progress('El proyecto se está recompilando; espero a que termine para resolver…');
      await this.untilQuiet(signal, 90_000);
      if (signal?.aborted) throw new Error('Solicitud cancelada');
      targets = normalizeLocations(await this.request(`textDocument/${kind}`, params, signal));
    }
    return targets;
  }

  private busy(): boolean { return Date.now() - this.lastActivity < 3000; }

  private async untilQuiet(signal: AbortSignal | undefined, maxMs: number): Promise<void> {
    const deadline = Date.now() + maxMs;
    while (this.busy() && !this.stopped && !signal?.aborted && Date.now() < deadline) await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 500); timer.unref(); });
  }

  async virtualText(uri: string, signal?: AbortSignal): Promise<string> {
    await this.start();
    try {
      const result = await this.request<{ text: string }>('workspace/textDocumentContent', { uri }, signal);
      return result.text;
    } catch (error) {
      if (signal?.aborted) throw error;
      return this.request<string>('java/classFileContents', { uri }, signal);
    }
  }

  async semanticTokens(uri: string, text: string, signal?: AbortSignal): Promise<SemanticSpan[]> {
    await this.sync(uri, text);
    if (!this.semanticLegend) return [];
    if (this.initialization) await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
      const abort = () => finish(new Error('Solicitud cancelada'));
      const timer = setTimeout(() => finish(), 30_000);
      timer.unref();
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      void this.initialization!.then(() => finish());
    });
    const result = await this.request<{ data: number[] } | null>('textDocument/semanticTokens/full', { textDocument: { uri } }, signal);
    return result?.data ? decodeSemanticTokens(text, result.data, this.semanticLegend).slice(0, 20_000) : [];
  }

  async close(uri: string): Promise<void> {
    if (!this.documents.delete(uri) || this.stopped) return;
    await this.connection?.sendNotification('textDocument/didClose', { textDocument: { uri } });
  }

  get healthy(): boolean { return !this.stopped; }
  get analysisReady(): boolean { return this.serviceReady && !this.stopped; }

  dispose(): void {
    this.stopped = true;
    this.resolveInitialized?.();
    this.connection?.dispose();
    this.child?.kill();
    const child = this.child;
    const kill = setTimeout(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); }, 3000);
    kill.unref();
    this.documents.clear();
  }
}
