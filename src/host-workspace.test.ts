import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickWorkspace } from './host-workspace';

const entry = (id: string, name: string, branch: string | null, extra: Partial<{ kind: 'worktree' | 'folder'; hostId: string | null }> = {}) => ({ id, kind: 'worktree' as const, name, path: `/w/${name}`, branch, hostId: 'local', ...extra });

test('the focused workspace is found by id when Orca\'s ids match', () => {
  const list = [entry('a', 'one', 'main'), entry('b', 'two', 'main')];
  assert.equal(pickWorkspace({ workspaceId: 'b', branch: 'main', displayName: 'whatever' }, list)?.id, 'b');
});

test('without a matching id it falls back to name and branch, ignoring refs/heads/', () => {
  const list = [entry('a', 'PERSHING-688', 'refs/heads/PERSHING-688'), entry('b', 'other', 'refs/heads/main')];
  assert.equal(pickWorkspace({ workspaceId: 'unrelated-id-format', branch: 'PERSHING-688', displayName: 'PERSHING-688' }, list)?.id, 'a');
  assert.equal(pickWorkspace({ branch: 'refs/heads/main', displayName: 'other' }, list)?.id, 'b');
});

test('an ambiguous or missing focus never guesses (the caller falls back to the CLI)', () => {
  const twins = [entry('a', 'same', 'main'), entry('b', 'same', 'main')];
  assert.equal(pickWorkspace({ branch: 'main', displayName: 'same' }, twins), undefined);
  assert.equal(pickWorkspace(null, twins), undefined);
  assert.equal(pickWorkspace({ branch: 'main', displayName: 'nothing' }, twins), undefined);
});

test('remote hosts and folder workspaces are never picked', () => {
  const list = [entry('r', 'same', 'main', { hostId: 'ssh:box' }), entry('f', 'same', 'main', { kind: 'folder' })];
  assert.equal(pickWorkspace({ workspaceId: 'r', branch: 'main', displayName: 'same' }, list), undefined);
  assert.equal(pickWorkspace({ workspaceId: 'f', branch: 'main', displayName: 'same' }, list), undefined);
  assert.equal(pickWorkspace({ branch: 'main', displayName: 'same' }, [entry('l', 'same', 'main', { hostId: null })])?.id, 'l');
});
