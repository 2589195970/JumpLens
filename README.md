# OrcaJ

> **OrcaJ is an audited fork of [JumpLens](https://github.com/2589195970/JumpLens)** by 2589195970 (MIT license, preserved in `LICENSE`). All credit for the original plugin belongs to its author. This fork is always built from source (`dist/` is not versioned) and is maintained with its own changes: see `AUDIT.md` for the security review.
>
> The rest of this README is the original project's, translated to English. Note that the installation instructions below point to the original upstream repository (`2589195970/JumpLens`), not to this fork. The plugin identifier of this fork is `orcaj`.

---

# JumpLens · Code Navigation (original README)

**From call to definition, making code relationships one jump away.**

Semantic navigation, source previews, and theme-aware highlighting for Java, Vue, JavaScript and TypeScript in Orca.

Edit code and use semantic navigation in Java, Vue, JavaScript and TypeScript file tabs in Orca. The editor provides syntax coloring, line numbers, folding, bracket completion, Tab indentation, search, replace, undo and redo. Java uses Eclipse JDT LS; Vue and JS/TS use a separate Vue / TypeScript language service.

## Git Commit Reading

In the tab bar's "+" menu, choose "OrcaJ Commit Reader". Select a Git repository in the current workspace, enter a commit hash or reference, and click "View commit". The file list contains only the changes of this commit relative to its first parent; the left side is the parent commit and the right side is this commit. For a root commit the left side is empty; additions, deletions and renames keep their respective left and right paths.

Both sides of the reader are read-only and support previous/next change and collapsing unchanged regions. Java classes, methods, fields, parameters, local variables, constants and annotations get distinct colors; semantic coloring is layered on once the language service is ready. Cmd/Ctrl+B, F12 or Cmd/Ctrl+click previews the definition from the same version, and Esc closes it. When there are several definitions, switch between them with the candidate selector at the top of the preview.

Historical versions get a separate source cache per repository and full commit, located at `~/.cache/orca-java-navigation/revisions`. The cache contains Java/frontend sources and project configuration, ignores symlinks and build artifacts, and holds at most 20,000 files and 64 MiB per version. Historical analysis and previews read the corresponding commit, while the workspace sources remain independent. JDK and language-service dependency sources are provided through read-only previews.

A `.jumplens-review` file stores the workspace address, repository, full commit and current file, so reopening it restores the same version. It stores the reading position; the source content is provided by Git objects. Binary files and files exceeding the reading size limit show a notice.

## Code Colors

At the top right of the source page and the commit reader you can choose **One Dark** or **IDEA Dark**; the main editor, candidate previews and dependency previews share the same palette. Static members are italic and deprecated symbols are struck through. Semantic analysis runs in the background and stale results are discarded after edits, so syntax colors remain available at all times.

For native Git diffs, choose **JumpLens One Dark** or **JumpLens IDEA Dark** under "Settings → Appearance → Dark editor theme". The plugin's Java TextMate grammar distinguishes classes, methods, annotations and other categories in native source and diff views; full JDT semantic coloring and same-version definition previews are provided by the JumpLens editor and the commit reader.

## Usage

Open a `.java`, `.vue`, `.ts`, `.tsx`, `.js` or `.jsx` file in the workspace and choose the "JumpLens" view on the file tab. The module extensions `.mjs`, `.cjs`, `.mts` and `.cts` are supported as well.

The toolbar provides back, forward, definition, implementation, references and file search. "More actions" contains go to type, definition preview and reconnect language service. The candidate window uses ShiftLens's compact search bar, full-width selection state and left/right split layout.

| Action | Shortcut |
| --- | --- |
| Go to definition | Cmd/Ctrl + click, Cmd/Ctrl+B, F12 |
| Go to implementation | Cmd/Ctrl+Alt+B |
| Find references | Shift+F12 |
| Go to type | Cmd/Ctrl+Shift+B |
| Quick definition | Alt+Space |
| Find source file | Cmd+Shift+O, Windows/Linux Ctrl+Shift+N |
| Back / Forward | macOS Cmd+[ / Cmd+], Windows/Linux Ctrl+Alt+Left arrow / Right arrow |

Multiple implementations or references are shown in the candidate selection window. Candidates show the symbol, package name, project path, signature and line number; type a name or path to filter, use the up/down keys to select, Enter to open, and Esc to return to the code. On the right is a read-only source preview with syntax highlighting. The preview selects Java, Vue, JS/TS, JSON, HTML, CSS, SCSS or Sass highlighting by the target's extension. JDK and dependency library sources are shown in a read-only overlay that Esc closes. Edits are synchronized through Orca's document session and use Orca's existing save flow; when an external file modification causes a conflict, the host's conflict handling is used.

Project detection happens in the background. For projects split into frontend and backend, you can open the workspace that contains both; each language is analyzed separately by project root. Orca's plugin editor API provides the file content, and the plugin matches the original file within the current local workspace; when identical content or types have multiple candidates, the user chooses the path.

When searching for source files by name, files with the same name are listed separately by their full project path. Declaration jumps for code symbols are resolved by the corresponding language service. For the detailed interactions, feature scope and acceptance scenarios, see the [Code Navigation Interaction Specification](docs/idea-navigation.md).

## Languages and Themes

| Language | Parsing and navigation |
| --- | --- |
| Java | Definitions, types, implementations, references, overloads and dependency sources |
| Vue | Script imports, template expressions, components and cross-file references with JS/TS |
| JavaScript / TypeScript / JSX / TSX | Definitions, types, implementations and references, reading path aliases from tsconfig/jsconfig |
| Vue 2 Options API | Locating and referencing methods, props, data and computed from the current component's template; local bindings and object properties are distinguished by scope |

Directives, hyphenated bound attributes, event modifiers, dynamic arguments and slot scopes in Vue templates are colored by syntax. `<style lang="scss">`, `<style lang="sass">` and plain CSS style blocks use their own parsers, distinguishing selectors, properties, variables, values, units and comments.

The Vue/TS language service ships with the plugin and reads the project's existing `tsconfig.json` / `jsconfig.json` and Vue type dependencies. Resolving component and framework types requires the corresponding dependencies to be installed in the project. Vue 2 template local scopes are resolved by the language service; the supplementary resolution inside components avoids the local bindings of loops, slots and arrow functions.

UI borders, toolbars and secondary text use the theme variables injected by Orca, while the code area uses the selected One Dark / IDEA Dark palette. Symbol categories and colors are centralized in `src/semantic.ts` and `src/palette.ts`; the native theme and CodeMirror styles are generated at build time, and the main editor, candidate previews and commit reader use the same classification. Switching themes preserves the document, cursor and query state.

## Environment and Settings

On first analysis, JDT LS 1.63.0 is downloaded from the official Eclipse site, a standalone Java 25 runtime from Eclipse Adoptium, and Lombok 1.18.42 is prepared. Downloads include SHA-256 verification, and files are cached in `~/.cache/orca-java-navigation`. JDT LS's project metadata and indexes are also stored in the cache.

Plugin settings let you specify the language-service JDK, the project JDK and the JDT LS installation directory. The language service requires Java 25, while business projects can use Java 8. On macOS, an installed Java 8 is detected automatically as the default project JDK. After changing settings, click "Reconnect".

The current version supports local workspaces. Java compile-time definitions, implementations and references use JDT LS; Spring Bean configuration navigation and Mapper/XML bidirectional jumps belong to a separate feature scope.

## Installation

Requires Orca 1.4.248 or later with the plugin system enabled.

(These instructions install the original upstream plugin, not this fork.) From Orca's plugin settings, add the repository `2589195970/JumpLens`, or run:

```sh
orca plugin install 2589195970/JumpLens --json
```

The plugin identifier is `2589195970.jumplens`. The repository contains the runtime files and can be installed directly.

The install command returns the authorization information and fingerprint for that version. After checking them, install with the returned `--approve` command:

```sh
orca plugin install 2589195970/JumpLens --json --approve <fingerprint>
```

The plugin runs as a standalone Node worker; with the current user's permissions it reads project files, starts Java child processes, downloads official runtime components, and calls the Orca CLI to open files. The declared host permissions are reading the workspace, opening workspace files, and reading/writing the plugin's own settings.

## Development and Verification

Requires Node.js 22 or later and a working Orca CLI.

```sh
git clone https://github.com/2589195970/JumpLens.git
cd JumpLens
npm ci --ignore-scripts
orca plugin types . --json
npm run build
npm run typecheck
npm test
orca plugin test . --json
npm run test:integration
npm run test:integration:web
npm run check
```

The real JDT LS integration tests cover cross-file definitions, overloaded methods, Chinese and emoji coordinates, unsaved changes, multiple implementations, references and JDK virtual sources. `editor/sync.test.ts` uses Orca's bundled test utilities to verify saving, conflict and read-only document behavior.

`src/project.ts` handles workspace and file identity; `src/language-server.ts` connects to JDT LS; `src/web-language-server.ts` connects to the Vue/TS service; `src/worker.ts` connects the host and the editor; `editor/main.ts` implements the editing and navigation UI. The release package contains the manifest, documentation, editor and the runtime files of each language service. The Vue service is pinned to 2.2.12 in standalone TypeScript mode and TypeScript is pinned to 5.9.3; dependencies are managed by the lock file.

## Local Packaging

```sh
npm run package
orca plugin inspect ./releases/jumplens-0.4.0 --json
orca plugin install ./releases/jumplens-0.4.0 --json
```

## License

The project uses the [MIT License](LICENSE). Third-party components in the runtime files keep their own licenses; for the source of the Vue grammar, see [VUE-SYNTAX-LICENSE.txt](editor/VUE-SYNTAX-LICENSE.txt).

The Java TextMate grammar comes from `language-support/java/java.tmLanguage.json` at Red Hat `vscode-java` commit `28e59628a8ea73b35cf96ad018d929f8a10eabe4`; that file states it derives from the VS Code / Atom Java grammar, is licensed under MIT, and its original notice and license are kept in `syntaxes/`.
