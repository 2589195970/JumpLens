import { realpath } from 'node:fs/promises';
import type { OrcaWorkerApi } from 'orca/worker';
import type { Workspace } from './types';

/**
 * Orca's in-process API answers in milliseconds; every call to its CLI costs about a second of process start-up.
 * These helpers use the API (`workspace:read`) to find the focused workspace; callers fall back to the CLI when they return nothing.
 */
type Listed = { id: string; kind: 'worktree' | 'folder'; name: string; path: string; branch: string | null; hostId: string | null };
export type FocusedContext = { workspaceId?: string; branch: string; displayName: string } | null;

const branchName = (branch: string | null | undefined): string => (branch ?? '').replace(/^refs\/heads\//, '');

/** The focused workspace among the listed ones: by id when Orca's ids match, else by name + branch, and only when that is unambiguous. */
export function pickWorkspace(context: FocusedContext, workspaces: readonly Listed[]): Listed | undefined {
  if (!context) return undefined;
  const local = workspaces.filter((entry) => entry.kind === 'worktree' && (!entry.hostId || entry.hostId === 'local'));
  const byId = context.workspaceId ? local.filter((entry) => entry.id === context.workspaceId) : [];
  if (byId.length === 1) return byId[0];
  const byName = local.filter((entry) => entry.name === context.displayName && branchName(entry.branch) === branchName(context.branch));
  return byName.length === 1 ? byName[0] : undefined;
}

export async function hostActiveWorkspace(host: OrcaWorkerApi['host'], log: (message: string) => void): Promise<Workspace | undefined> {
  if (!host.has('workspace.list') || !host.has('workspace.readContext')) return undefined;
  const [context, list] = await Promise.all([host.call('workspace.readContext'), host.call('workspace.list')]);
  const picked = pickWorkspace(context, list.workspaces);
  log(`API de Orca: en foco id=${context?.workspaceId ?? '-'} nombre=${context?.displayName ?? '-'} rama=${context?.branch ?? '-'} | ${list.workspaces.length} workspaces | elegido=${picked?.id ?? 'ninguno'}`);
  if (!picked) return undefined;
  // `path:` is a selector the CLI understands too, so the fallback keeps working with this workspace.
  return { root: await realpath(picked.path), selector: `path:${picked.path}`, hostWorkspaceId: picked.id };
}
