## ADDED Requirements

### Requirement: Consistent symbol colors
Code editing, previews and commit reading SHALL use unified symbol categories and the selected palette. Java SHALL distinguish classes, methods, fields, parameters, local variables, constants, annotations and keywords. When the semantic service is not ready, syntax highlighting SHALL be preserved.

### Requirement: Commit version identity
Each commit side SHALL be bound to a repository, full commit, path and left/right side. Additions, deletions, renames and root commits SHALL correctly show the side that exists. All commit sources SHALL be read-only.

### Requirement: Historical navigation
The language service for historical code SHALL analyze the separate cache of the corresponding commit. Preview targets SHALL come from the same-version cache or its dependency sources, and SHALL NOT automatically open the workspace's current file at the same path.

### Requirement: Native Git diff highlighting
The plugin SHALL provide a Java grammar contribution and One Dark / IDEA themes for Orca's native code and diff editors to select.
