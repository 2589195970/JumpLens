# Design

## Shared Language Capabilities

Syntax analysis provides instant colors, and the semantic tokens returned by JDT LS are layered on top for precise classification of classes, methods, fields, parameters and local variables. Semantic responses are bound to the text version, and stale responses are discarded. The One Dark and IDEA palettes are used for CodeMirror, read-only previews and Orca theme contributions alike.

Through contributes.syntaxes the plugin provides a TextMate grammar for .java, so that Orca's native source and commit diffs get the same categories of basic highlighting. Injecting semantic tokens into native diffs is not part of the published host API; the JDT semantic overlay is provided in JumpLens's own view.

## Commit Reading

A new unnamed reader page of type .jumplens-review is added, reached through the tab bar's new-item menu. On first use the reader binds to the current workspace and lists the Git repositories in it. After the user selects a repository and a commit, the left side is the first parent commit and the right side is the selected commit; for a root commit the left side is empty. Renames keep the paths of both sides, deletions and additions allow one side to be empty, and merge commits are compared with their first parent.

File content is read only through Git objects; both sides of the editor are read-only. The version identity includes the repository's absolute path, the full commit, the path within the repository, and the left/right side. Git calls use argument arrays; paths come from the file list of the selected commit.

## Historical Analysis

Navigation and semantic analysis prepare the source cache of the specified commit on demand. The cache is written only to the plugin cache directory, ignores symlinks and non-source files, and limits the file count and total size. The cache key is the repository plus the commit, and the completion marker is created after all files are written. The project of the same version starts its own language service, and results are shown as read-only source previews; the workspace's current files and the language service documents are not replaced.

## Verification

Covered behaviors include semantic token decoding, stale responses, palette classification, root commits, renames, deletions, multiple repositories, and historical files that no longer exist in the workspace. Run the existing unit tests, type checking, plugin validation and editor checks, and in Orca inspect the class and method colors and the historical previews of a real Java commit.
