# Security audit: JumpLens 0.4.0 (base of OrcaJ)

- Scope: commit `b607ae5` (JumpLens 0.4.0, identical to upstream). Read-only: nothing from the repo was executed.
- Method: full read of the project's own code, tests included (~3,200 lines across `src/`, `editor/` and `scripts/`, plus the manifest, `package.json`, `tsconfig.json`; `editor/vue-parser.ts` is Lezer-generated code and `syntaxes/java.tmLanguage.json` is a TextMate grammar of pure data, so for both only pattern searches were done), pattern searches (network, processes, FS, dynamic code), programmatic analysis of `package-lock.json`, and cross-checking against the documentation of the installed Orca 1.4.x host.
- Out of scope / untrusted: `dist/` (regenerated in Phase 2). Only two small files in `dist/web-runtime` were opened, to verify specific findings (H-02 and H-13).
- Citations use the `path:line` format.

## 1. Verdict

**Conditionally safe: it can be used built from source, on your own repositories, once the hashes are pinned and the unused permission is removed (items 1 and 2 of section 8) and the Windows patches are applied (item 4). Before opening any third-party repository, the trust gate (item 3) is also required.**

- The project's own code **contains no** telemetry, obfuscation, `eval`/`new Function`/`vm`, encoded blobs, reads of `~/.ssh`, `.npmrc` or `.git-credentials`, nor any sending of project data outward. All process calls use `execFile`/`spawn` with array arguments (no shell). The frontend does not use `innerHTML`, `outerHTML`, `document.write` or similar.
- The only network connections of the project's own code are **three downloads** of runtimes (Eclipse, Adoptium, Maven Central), with SHA-256 verification **before** unpacking or executing. But only the Lombok hash is pinned in the code (H-03, H-04).
- The real risk is not in the plugin's code but in what it does when opening a project: the plugin runs as `trusted-worker` (full user permissions), and the language servers it launches **execute code from the opened project** (Maven/Gradle builds, tsconfig `plugins` for Vue). **Opening an untrusted repository is equivalent to running it** (H-01, H-02). There is no trust confirmation like "Workspace Trust".
- The committed `dist/` (~1,440 files) was not reviewed and must not be used: always build from source.
- On Windows, as it stands, it **does not work** without patches (section 7); these are compatibility bugs, not security ones.

## 2. Findings by severity

### High

**H-01 · Code execution when opening an untrusted project (JDT LS)**
- `src/language-server.ts:111` enables Maven and Gradle import with `updateBuildConfiguration: 'automatic'` (`:110`). When a `.java` is opened, JDT LS imports the project: it runs the `build.gradle`/`settings.gradle` scripts, and if there is a `gradle/wrapper/gradle-wrapper.properties` it downloads and runs the Gradle distribution from the given URL; with Maven it resolves plugins and extensions declared in `pom.xml`/`.mvn/`.
- Aggravating factor (commit reading): `src/git-review.ts:12` copies `*.gradle`, `*.kts`, `*.properties`, `*.xml` into a snapshot of the commit and `src/review-worker.ts:75-78` starts JDT LS on that snapshot. Reviewing an old commit runs the build script **of that commit**.
- Scenario: clone someone else's repo, open a `.java`, and have its `build.gradle` run commands with your permissions.
- Fix: per-workspace trust gate (a setting with a list of trusted paths; without trust, do not start JDT LS or create snapshots with build files). Meanwhile, use it only on your own repos.

**H-02 · Code execution when opening an untrusted project (Vue/TS server)**
- `src/web-language-server.ts:33` launches `@vue/language-server` with `cwd` at the project root. That server (upstream, 2.2.12) reads `vueCompilerOptions.plugins` from the project's `tsconfig.json`/`jsconfig.json` and does a `require()` of the indicated module: `dist/web-runtime/node_modules/@vue/language-core/lib/utils/ts.js:133-139` (verified by hand in the committed `dist/`; the upstream code will be regenerated the same way from `node_modules`).
- Scenario: a malicious `tsconfig.json` with `"vueCompilerOptions": {"plugins": ["./x.js"]}` runs `x.js` when any `.ts`/`.vue` is opened.
- Fix: same trust gate as H-01 (the plugin cannot disable this loading without patching upstream).

### Medium

**H-03 · The JDT LS hash is not pinned: it is downloaded from the same origin as the file**
- `src/runtime.ts:123-127` downloads `${JDT_URL}.sha256` from `download.eclipse.org` and uses it to verify the `.tar.gz` downloaded from the same host (`:16`, `:127`). This protects against corruption, not against a compromised mirror. The `.tar.gz` is then unpacked and its jars are executed.
- The right approach is at `:41` and `:52`: the hash is compared after the download and **before** `tar`.
- Fix: pin the SHA-256 of `jdt-language-server-1.63.0-202610191322.tar.gz` in the code (verified in Phase 2 against Eclipse).

**H-04 · Java from Adoptium: unpinned version and checksum from the same API**
- `src/runtime.ts:106` queries `latest/25` (no concrete version) and the checksum comes from the same response (`:109-110`). It validates that the link starts with `https://github.com/adoptium/` and that the checksum has SHA-256 format (`:110`), but a compromised API delivers a consistent link and hash.
- Only applies on macOS/Linux and if no Java 25+ is installed (`:94-104`).
- Fix: pin version and hash per platform, or require an installed Java (`javaHome` setting).

**H-05 · Unused `workspace:write` permission**
- `orca-plugin.json:20-22`. In the Orca 1.4.x documentation (`bundled-skill-guides.js`), `workspace:write` enables `editor.open`, `workspace.open`, `workspace.rename`, `commands.run`, `project.setHidden` and `terminal.focus`. The code uses **none** of the `orca.editor/workspace/commands/terminal/project` APIs (sweep of `orca\.\w+` in `src/` and `editor/`: only `orca.panels`, `orca.settings`, `orca.log`, `orca.document`, `orca.plugin`).
- It opens files with the CLI (`src/worker.ts:115`: `orca file open ... --focus`), which does not depend on the capability. The README (`:88`) justifies it as "opening workspace files", but that does not go through the API.
- `workspace:read` (`orca-plugin.json:17-19`) is not used via API either (workspace reading goes through the CLI, `src/project.ts:20,33`).
- Since the worker is `trusted-worker`, capabilities do not limit what it can do; they only clutter the consent dialog.
- Fix: keep only `settings:own` (used in `src/worker.ts:67` and `editor/palette.ts:11-13`). A cleaner alternative: migrate to `orca.editor.open` + `workspace.list` and remove the CLI, keeping both permissions. Verify with `orca plugin check` and `inspect` (Phase 2).

**H-06 · Indirect access to credentials and network via JDT LS/Maven/Gradle**
- JDT LS goes through m2e/Gradle, which read `~/.m2/settings.xml` and `~/.gradle/gradle.properties` (private repository credentials can live here) and contact every repository declared by poms/scripts. `maven.downloadSources: true` (`src/language-server.ts:112`) adds traffic to those repos.
- In addition, the full environment is passed to it (`src/language-server.ts:52-55`, `{ ...process.env }` except `CLIENT_PORT/HOST`), including any exported token.
- This is not a leak by the plugin itself, but it widens the impact of H-01. Fix: pass a filtered environment (allowlist) and document it.

**H-07 · Reading of arbitrary files whose URI is returned by the language server**
- `src/worker.ts:168` (`targetText`, used by `preview` at `:183-184`) and `src/worker.ts:266-270` (`open`) read any `file:` URI returned by the LS, **without** `inside()` (the only requirement is that the URI be in the `permitted` set, `:257`/`:183`). In `open`, content outside the workspace goes back to the editor as a read-only virtual document.
- A malicious project could make the LS return a URI outside the workspace (symlinks, tsconfig `paths` with `resolveJsonModule`) and see its content in the panel. Mitigating factor: the content only goes back to the editor frame (the user's own screen). **Not verified** what network the `isolated` frame allows: Orca's documentation does not detail it (verify in Phase 2).
- Fix: an allowlist of roots (workspace, `~/.m2`, `~/.gradle`, JDK) and a `realpath` check in `targetText`.

**H-08 · Production dependency from Git, without `integrity`**
- `package-lock.json`: `node_modules/@emmetio/css-parser` 0.4.0 resolves to `git+ssh://git@github.com/ramya-rao-a/css-parser.git#370c480a…` and has no `integrity`. It is a **production** dependency of `volar-service-emmet@0.0.64` (of `@vue/language-server`), and ends up copied into `dist/web-runtime`.
- It is pinned by commit SHA (acceptable), but: (a) `npm ci` may try SSH to GitHub and fail without an SSH key; (b) a deleted repo breaks the build. The `package.json` of the copy in `dist/` has no install scripts or `prepare` (only `test`/`build`/`watch`).
- Fix: verify in Phase 2 that `npm ci --ignore-scripts` resolves (HTTPS), or pin it with `overrides` to a verified tarball.

### Low

**H-09 · Settings → execution chain, unvalidated** · `editor/palette.ts:13` lets the frame call `orca.settings.set(...)`; the worker reads `javaHome`, `projectJavaHome` and `languageServerHome` without validation (`src/worker.ts:67`) and runs `<javaHome>/bin/java -version` (`src/runtime.ts:76-78`), `<projectJavaHome>/bin/java` (`:139`) and launches jars from `languageServerHome` (`:120`). A compromised frame could point to its own executable. Mitigating factor: today the frame only writes `syntaxPalette` and does not use `innerHTML`. Fix: validate existing absolute paths and close the list of writable keys.

**H-10 · Binaries resolved via `PATH`** · `orca`, `rg`, `git`, `tar` and `java` are invoked by name (`src/project.ts:16-17`, `src/git-review.ts:17,83`, `src/runtime.ts:52,94`). Whoever controls the `PATH` (or the working directory on Windows) runs code; they would already have the user's account, so the impact is low.

**H-11 · `git` hardening** · The arguments are well validated (`src/git-review.ts:59-60`: rejects `-`, NUL, newlines, uses `--end-of-options`; the full hash is required at `:90`). Even so, `git` is run in arbitrary repos: add `-c core.fsmonitor=false`, `--no-ext-diff --no-textconv` and `GIT_OPTIONAL_LOCKS=0` (`:17,73,83`).

**H-12 · The workspace selector comes from the content of `.jumplens-review`** · `src/review-worker.ts:29-31`: a `.jumplens-review` file in a third-party repo can name another of the user's worktrees and show its commit history in the panel. Bounded by `workspaceBySelector` (`src/project.ts:31-38`: length, NUL, only existing local workspaces).

**H-13 · Three packages with install scripts (all `dev`)** · `esbuild@0.25.12`, `esbuild@0.28.2` (nested in `tsx`) and `fsevents@2.3.3` (optional, macOS only). With `--ignore-scripts` esbuild still works because the binary comes from the optional package `@esbuild/win32-x64`. No typosquats among the 193 packages (checked by name). 192 resolve from `registry.npmjs.org` with sha512 `integrity`; the exception is H-08. The runtime includes `request-light@0.7.0` (HTTP client of `vscode-json-languageservice`): no use for downloads was found, but it is worth **observing the traffic** of the Vue/TS server in Phase 2.

### Informational

- **I-01** The cache `~/.cache/orca-java-navigation` (`src/runtime.ts:13`) is trusted without re-verification after the first download (`:19-21,89-93,120`). Modifying it requires write access as the same user.
- **I-02** `matchDocument` sequentially reads up to 50,000 workspace files every time a file is opened (`src/project.ts:64-94`): a performance cost, not a security one.
- **I-03** The recursive watcher of the whole project (`src/web-language-server.ts:67`) filters `node_modules` only in the callback, not at registration. A performance cost on large repos.
- **I-04** `THIRD-PARTY-NOTICES.txt` (`scripts/build.mjs:55`) does not include the licenses of JDT LS, Lombok or Temurin (they are downloaded separately).
- **I-05** `scripts/preview.mjs:46` opens an HTTP server on `127.0.0.1:18739`; it is a development harness, not run in the build or packaged.
- **I-06** The snapshot write paths are protected against path traversal (`src/git-review.ts:103-104`: only regular blobs `100644/100755`, no symlinks, limits of 20,000 files and 64 MiB at `:107`, checked with `inside()`); extraction with `tar` happens after verifying the hash.
- **I-07** `clientInfo.version` is fixed at `0.4.0` (`src/language-server.ts:86`, `src/web-language-server.ts:55`): cosmetic, update when the version changes.

## 3. Network connections

Project's own code (the only use of `fetch`; there is no `http`, `https`, `net`, `tls`, `dgram`, `WebSocket` or `XMLHttpRequest` outside the local harness of I-05):

| Destination | What it downloads | When | Verification | Citation |
|---|---|---|---|---|
| `download.eclipse.org` | JDT LS 1.63.0 (`.tar.gz`) and its `.sha256` | Without `languageServerHome` and without cache | SHA-256 from the same origin (H-03) | `src/runtime.ts:16,123-127` |
| `api.adoptium.net` → `github.com/adoptium/…` | JDK 25 (Temurin) | Only macOS/Linux and without Java 25+ installed | Checksum from the same API (H-04) | `src/runtime.ts:94-111` |
| `repo.maven.apache.org` | `lombok-1.18.42.jar` | If not in cache | SHA-256 pinned in the code | `src/runtime.ts:145-153` |

Download cap of 600 MB and timeout of 600 s (`:24,32`); it is written with the `wx` flag (`:40`).

Indirect (child processes, not plugin code): JDT LS toward Maven Central and the Gradle repositories/distributions that each project declares (H-01, H-06). The Vue/TS server should not connect anywhere (verify with a network monitor in Phase 2).

## 4. Processes it launches

| Process | Purpose | Citation |
|---|---|---|
| `orca worktree ps / show`, `orca file open` | Detect the workspace and open files | `src/project.ts:20,33`; `src/worker.ts:115` |
| `rg --files` | List source files | `src/project.ts:57` |
| `git rev-parse / log / show / diff / diff-tree / ls-tree / cat-file` | Commit reading (read-only) | `src/git-review.ts:17,73,83` |
| `tar -xzf` | Unpack JDT LS / JDK after verifying the hash | `src/runtime.ts:52` |
| `java -version` | Validate JDK version | `src/runtime.ts:78,139` |
| `java … -jar equinox.launcher` with `-javaagent:lombok` | JDT LS (long-lived process) | `src/language-server.ts:46-55` |
| `node vue-language-server.js --stdio` (`process.execPath`) | Vue/TS server | `src/web-language-server.ts:33` |
| `/usr/libexec/java_home` | Java detection (macOS only) | `src/runtime.ts:97,131` |
| `node --check`, `node --import tsx` | Build time only | `scripts/build.mjs:8,10` |

No argument is interpolated into a shell. The values that can come from untrusted content are: the workspace selector (H-12, passed as a separate argument after `--worktree`), the git revision (validated), and workspace paths (always absolute and verified with `realpath` + `inside()`: `src/worker.ts:110-111`).

## 5. File system and environment

- The worker's own FS code writes only to `~/.cache/orca-java-navigation/` (`jdtls-1.63.0`, `jdk-25`, `lombok-1.18.42.jar`, `workspaces/<hash>`, `revisions/<hash>`).
- But there are indirect writes into the project: the editor saves the user's edits through Orca's document session (`editor/main.ts:137`), and it is registered with `priority: "default"` for all `.java`, `.vue`, `.ts`, `.js`, etc. (`orca-plugin.json:30-42`), so it becomes the default editor for all that code. In addition, child processes write into the project (Gradle creates `.gradle/` and `build/`; JDT LS/Maven, metadata).
- It reads: workspace sources; `file:` URIs returned by the LS (H-07); the project JDK's `release` (`src/runtime.ts:136`).
- Environment variables: it reads only `JAVA_HOME` (`:94`); it passes the full environment to JDT LS (H-06).
- No references in the project's own code to `~/.ssh`, `.git-credentials`, `.npmrc`, tokens or the home directory except the cache.

## 6. Requested verifications

**`src/runtime.ts` (downloads)**
- URLs: `download.eclipse.org/jdtls/milestones/1.63.0/…`, `api.adoptium.net` + `github.com/adoptium/`, `repo.maven.apache.org/maven2/org/projectlombok/…`. All are official.
- SHA-256: **hardcoded only for Lombok** (`:150`; compare it with the one published on Maven Central in Phase 2). JDT LS and Adoptium come from the same origin (H-03, H-04).
- Order: the verification (`:41`) precedes `tar` (`:52`) and the `rename` to the destination (`:53`, `:151`). If it fails, an error is thrown and the `finally` deletes the file and the staging (`:55-58`, `:152`).
- Unpacking: delegated to the system `tar`; neither GNU tar nor bsdtar writes outside the destination by default. On Windows, a GNU tar on the `PATH` would interpret `C:\…` as a remote host (use `--force-local`); the `tar.exe` in `System32` does not have that problem.

**Editor → worker boundary** (`src/worker.ts`, `src/review-worker.ts`)
- All inputs go through `object()`/`source()` (`src/worker.ts:21-28`; 2 MiB cap), positions and `kind` are validated (`:225`, `:95-100`), and URIs/paths must be in a per-panel allowed set (`:131,136,176,183,257`). `open` toward the workspace requires `realpath` + `inside()` (`:110-111`). `review-*` validates the repository against the list (`src/review-worker.ts:22-25`) and `generation` against the current version.
- A malicious file opened in the editor **cannot**, by itself, make the worker execute anything or write outside the cache. The read and execution paths are those of H-01, H-02, H-07 and H-09.

**Frontend**: no `innerHTML`/`eval`; text is inserted with `textContent`, `new Option` or CodeMirror. No `localStorage`, `window.open` or `postMessage`.

## 7. Windows compatibility (blocks Phase 2)

| # | Problem | Citation |
|---|---|---|
| W-1 | **`rg` is not resolved.** `bundled()` only recognizes `.app/Contents/` (macOS); on Windows it uses `rg` from the `PATH`, which does not exist, even though Orca ships `resources\ripgrep\win32-x64\rg.exe`. The ENOENT error is not the `code === 1` that is tolerated, so `sourceFiles` throws, `matchDocument` fails and `attach` cannot bind any file. | `src/project.ts:9-17,57-58`; `src/worker.ts:128` |
| W-2 | `findJava` looks for `bin/java` without `.exe`: the `javaHome` setting is rejected on Windows. | `src/runtime.ts:62,68,86` |
| W-3 | No `win32` branch to download JDK 25 (`os` only `mac`/`linux`): a JDK 25 must be installed and W-2 fixed. With an older JDK in `JAVA_HOME` (`:94`) the Java service does not start. | `src/runtime.ts:102-104` |
| W-4 | Java 8 detection only on macOS; on Windows `projectJavaHome` must be set by hand. | `src/runtime.ts:130-133`; `orca-plugin.json:67` |
| W-5 | `spawn(process.execPath, …)` assumes a plain Node; if the worker runs under the Orca/Electron binary, it would launch another instance. **Verify in Phase 2.** | `src/web-language-server.ts:33` |
| W-6 | `item.path.split('/')` in the candidate selector shows the full path with `\`. Cosmetic. | `editor/main.ts:181` |
| W-7 | Tests with symlinks (require Developer Mode or admin on Windows): they will fail without that, not because of a security problem. | `src/git-review.test.ts:25`; `scripts/web-integration.ts:19` |
| W-8 | Build for Node 22 (`target: 'node22'`) and the README asks for 22+. Requires updating Node. | `scripts/build.mjs:9` |

Works on Windows without changes: JDT LS download and startup (`config_win`, `src/language-server.ts:36`), `orca.exe` on the `PATH` (`execFile('orca')` resolves it), `git`, `tar.exe` from `System32`.

## 8. Recommended changes before installing

In priority order:

1. **Pin the JDT LS SHA-256** and compare Lombok's with the published one (H-03). Pin Adoptium or require an installed Java (H-04).
2. **Remove `workspace:write`** (and evaluate `workspace:read`) from the manifest (H-05).
3. **Per-workspace trust gate** before starting JDT LS, the Vue/TS server or creating snapshots with build files (H-01, H-02). Until it exists: use only your own repos.
4. **Fix Windows compatibility** W-1, W-2, W-3 (and verify W-5).
5. Validate the path settings and close the keys writable from the frame (H-09).
6. Root allowlist for LS file reads (H-07).
7. Filtered environment for JDT LS (H-06) and `git` hardening (H-11).
8. Resolve the `git+ssh` dependency (H-08).

## 9. How `dist/` is generated (to regenerate it and compare)

`npm run build` → `scripts/build.mjs`:

1. `scripts/generate-syntax.mjs` generates `editor/vue-parser.ts` with Lezer from `editor/vue-syntax.grammar` (the parser is generated code, not reviewable by hand). Versioned file: after the build, `git diff` must be empty.
2. `scripts/generate-appearance.ts` (via `node --import tsx`, `build.mjs:8`) writes `themes/*.json` (versioned) and `dist/palette.css`.
3. esbuild bundles `src/worker.ts` → `dist/worker.mjs` (ESM, Node 22, all packages included, unminified; `build.mjs:9`) and `node --check` validates syntax only (`:10`).
4. esbuild bundles `editor/main.ts` → `dist/editor.js` and `editor/review.ts` → `dist/review.js` (minified, Chrome 130; `:11-12`).
5. Copies HTML/CSS/template (`:13-18`).
6. **`dist/web-runtime/node_modules`**: it is deleted and rebuilt by copying, from the installed `node_modules`, `@vue/language-server` and `typescript` with their recursive `dependencies`, without `.map`, `.md`/`.yml` or `.d.ts` (except in `typescript`) (`:19-54`). That is, it is a copy of npm packages; with a reproducible `npm ci` it must match what is committed byte for byte.
7. Writes `THIRD-PARTY-NOTICES.txt` and copies the Vue grammar license (`:55-56`).

`npm run package` (`scripts/package.mjs:4-7`) copies `orca-plugin.json`, `README.md`, `dist`, `docs`, `LICENSE`, `syntaxes`, `themes` to `releases/jumplens-<version>` (to be renamed in Phase 2).

Recommended comparison in Phase 2: `git status`/`git diff --stat` on `dist/`, `themes/` and `editor/vue-parser.ts` after `npm ci --ignore-scripts && npm run build`.

## 9 bis. Status of the findings on the `own` branch

| Finding | Status |
|---|---|
| H-01, H-02 (code from the opened project) | **Pending.** Requires a trust gate; use only with your own repos. |
| H-03 JDT LS hash | **Fixed**: SHA-256 pinned in `src/runtime.ts` (verified against the real Eclipse file). |
| H-04 Adoptium | **Fixed**: build `jdk-25.0.5.1+2` pinned per platform with hash; `api.adoptium.net` is no longer queried. The Windows hash was checked against the one published by GitHub and against the real file. |
| H-05 permissions | **Fixed and then deliberately reverted.** `workspace:read`/`workspace:write` were removed for being unused. They were later declared again because they are **now used**: `workspace.readContext`/`workspace.list` (identify the focused workspace) and `editor.open` (open tabs) replace calls to the Orca CLI, which cost ~1 s each (attach: 1,473 ms → 208 ms). The CLI remains as a fallback if the API fails. The worker is already `trusted-worker`, so the change is about consent, not real power. |
| H-06 JDT LS environment | **Fixed**: allowlist of variables (`childEnv`); the rest is passed only if named in the `extraEnv` setting. It also applies to the Vue server. |
| H-07 LS file reads | Pending. |
| H-08 `git+ssh` dependency | Verified: `npm ci --ignore-scripts` resolves it without SSH. No changes. |
| H-09 unvalidated settings | **Fixed**: `validateSettings` requires absolute paths to existing folders before running anything. |
| H-11 `git` | **Fixed**: `core.fsmonitor=false`, `--no-ext-diff`, `--no-textconv`, no locks or prompts. |
| W-1, W-2, W-3 (Windows) | **Fixed.** W-5 is still to be verified on install. |

## 10. What could not be verified without executing

- Whether `process.execPath` in the Orca worker is Node (W-5).
- What network and what CSP the `isolated` frame allows (H-07).
- Whether the Vue/TS server or JDT LS make unexpected connections (observe traffic).
- Whether `npm ci` resolves the `git+ssh` dependency (H-08).
- Whether `orca plugin check` accepts the manifest without `workspace:write`/`workspace:read` and whether `contributes.newFiles` (`orca-plugin.json:94-101`) keeps working without them (H-05). Orca's documentation lists no capability for `newFiles`, but it was not tested.
- Whether the Orca CLI invoked from the worker is independent of the plugin's capabilities (this is an inference: it runs as a separate process with the user's permissions, not via the host API).
