export type Position = { line: number; character: number };
export type Range = { start: Position; end: Position };
export type Target = { uri: string; range: Range; label: string; preview?: string; symbol?: string; packageName?: string; module?: string; signature?: string; source?: 'project' | 'library' };
export type NavigationKind = 'definition' | 'implementation' | 'references' | 'typeDefinition';
export type SourcePreview = { text: string; firstLine: number; range: Range; path: string };
export type Viewport = { top: number; left: number };
export type LocationSnapshot = Target & { viewport?: Viewport };
/** `hostWorkspaceId` is Orca's own id (`workspace.list`), present when the workspace was found through the in-process API. */
export type Workspace = { root: string; selector: string; hostWorkspaceId?: string };
export type Progress = (message: string) => void;
export type Settings = { javaHome?: string; projectJavaHome?: string; languageServerHome?: string; extraEnv?: string };
export type DocumentContext = { uri: string; path: string; root: string; workspace: Workspace };

/** Orca stops idle workers; after a restart the worker knows no editor, and the editor reconnects when it sees this message. */
export const SESSION_LOST = 'Se perdió la conexión con el servicio (se reinició); volviendo a conectar…';

export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // Failed child processes (execFile) carry why they ended; "Command failed: …" alone hides a timeout or a crash.
  const process = error as Error & { code?: unknown; signal?: unknown; killed?: boolean; stdout?: unknown };
  // With --json the Orca CLI reports its failure on stdout, not stderr.
  const output = typeof process.stdout === 'string' ? process.stdout.trim().slice(0, 400) : '';
  const why = [process.killed ? 'terminado por timeout' : '', process.signal ? `señal ${String(process.signal)}` : '', process.code !== undefined ? `código ${String(process.code)}` : '', output ? `salida: ${output}` : ''].filter(Boolean);
  return why.length ? `${error.message} (${why.join(', ')})` : error.message;
}

export function normalizeLocations(value: unknown): Target[] {
  if (!value) return [];
  const items = Array.isArray(value) ? value : [value];
  const unique = new Map<string, Target>();
  for (const item of items) {
    const uri = item.targetUri ?? item.uri;
    const range = item.targetSelectionRange ?? item.range ?? item.targetRange;
    if (typeof uri !== 'string' || !range?.start || !range?.end) continue;
    const key = `${uri}:${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}`;
    unique.set(key, { uri, range, label: decodeURIComponent(uri.split('/').pop()?.split('?')[0] ?? uri) });
  }
  return [...unique.values()];
}
