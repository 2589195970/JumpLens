# JumpLens Code Navigation Interaction Specification

## Goals and Basis

Java navigation covers symbol resolution, candidate selection, source preview, file location and position history. Declaration, type and implementation each use their own navigation command. [IDEA source navigation](https://www.jetbrains.com/help/idea/navigating-through-the-source-code.html)

Code references are resolved by language semantics, including packages, imports, scopes, receiver types and method signatures. Resolution failure and the presence of multiple valid targets are handled separately. [IntelliJ PSI References](https://plugins.jetbrains.com/docs/intellij/psi-references.html)

## Handling of Identical Names

| Scenario | Behavior |
| --- | --- |
| Classes with the same name in different packages, current reference resolvable | Go to the declaration the current reference points to |
| Same method name with different parameter signatures | Resolve by parameter and receiver types |
| Interface or superclass with multiple implementations | Show all valid implementations to choose from |
| User searches for a source file by name | Show files with the same name, with their project paths |
| Physical path match of the current document is not unique | Show file identity candidates; after confirmation, establish the analysis context |
| Project analysis not ready or reference unresolvable | Show the reason and a retry entry |

Name search for classes, files and symbols has different entry points and scopes. [IDEA Search Everywhere](https://www.jetbrains.com/help/idea/searching-everywhere.html)

## Candidate Selection

A candidate row shows the symbol or file name, package name, project path and line number. Method candidates also show the signature from the source. Candidates from different projects and source roots keep independent identities.

Type a name, package name or path to filter candidates; the up/down keys switch candidates, Enter opens, and Esc closes and restores editor focus. Filtering supports case-insensitive name matching and CamelCase abbreviations. [IDEA Speed Search](https://www.jetbrains.com/help/idea/speed-search-in-the-tool-windows.html)

When a candidate is selected, a read-only source preview with syntax highlighting for the target language is shown. The preview does not change the original file, the original cursor or the navigation history; navigation is recorded only when opening is confirmed. Quick definition is used to view the target source at the current code position. [IDEA Quick Definition](https://www.jetbrains.com/help/idea/viewing-definition.html)

Reference results are organized by file, showing the call site and its code context. [IDEA Find Usages](https://www.jetbrains.com/help/idea/find-highlight-usages.html)

## Navigation Actions

- Declaration: locate the declaration from a call, type usage or field usage.
- Implementation: list implementations from an interface, abstract method or overridable method.
- Type: locate the type of a variable, field or method.
- Quick definition: view the declaration in a read-only preview.
- References: list the usage locations of the current symbol.
- File: locate source files by name, path or CamelCase abbreviation.
- Back and forward: restore the file, cursor selection and scroll position.

IDEA's position navigation and recent locations serve cross-file return and code context restoration. [IDEA Recent files and locations](https://www.jetbrains.com/help/idea/recent-files-and-changes.html)

## Extended Navigation Scope

| Capability | Interaction and acceptance scope |
| --- | --- |
| Superclasses and super methods | Go from an overriding method to the parent declaration; multiple parent interfaces supported |
| Class and method hierarchy | Show inheritance, implementation and call relationships, with further navigation |
| File structure | Filter the current class's fields and methods and locate members |
| Recent files and locations | Filter files and code snippets by recent access |
| Editor gutter markers | Show entry points for overrides, implementations and references |
| Hover with modifier key held | Show a link and definition information for navigable symbols |
| Project scope and dependency scope | Make the scope explicit when finding classes, files and references |
| Framework association | Provide relationship resolution separately for frameworks such as Spring and MyBatis |

Super methods, inheritance markers and member structure come from [IDEA source navigation](https://www.jetbrains.com/help/idea/navigating-through-the-source-code.html). Call and type hierarchies use [IDEA Source code hierarchy](https://www.jetbrains.com/help/idea/viewing-structure-and-hierarchy-of-the-source-code.html); recent locations use the position navigation rules above.

## Basic Editing

The navigation editor provides Java, Vue and JS/TS syntax colors, embedded CSS, SCSS and Sass highlighting in Vue, line numbers, code folding, bracket matching and completion, Tab indentation (four spaces for Java, two for frontend languages), search, replace, undo and redo. Saving and external-modification conflicts use Orca's document session.

## Acceptance Scenarios

| Scenario | Acceptance result |
| --- | --- |
| Two packages both have UserService | Go to the correct declaration according to the import |
| Two directories both have UserService.java | File search shows the complete difference; can filter and select |
| Three classes implement the same interface | The implementation list shows three items, which can be previewed and confirmed |
| Methods with the same name taking int and String | Each locates the correct overload |
| Editor content not yet saved | Queries and previews use the current buffer |
| Switch candidates without confirming | The original file and cursor stay in place |
| Close the candidate window | The editor regains focus |
| A → B → C, then go back twice | Restore the original cursor and scroll positions of B and A |
| Start a new jump after going back | The forward branch is updated to the new navigation path |
| Same content exists in two workspaces | Workspace indexes and document bindings are not mixed |
| Async query returns during editing | Stale candidates are discarded |
| Target is from the JDK or a third-party library | Shown as read-only source or decompiled content |

## Languages and Themes

Java uses JDT LS; Vue and JS/TS use the Vue language service in standalone TypeScript mode. Language services are isolated by language category and project root, while navigation history is shared per workspace. JS/TS reads the import and alias configuration from tsconfig/jsconfig, and Vue templates, scripts and components are mapped to physical sources by the language service. Vue 2 Options API additionally provides scope resolution for the members of the current component's template.

The candidate window reuses ShiftLens's search bar, full-width selection state and source split. The UI uses the current Orca theme's color variables, and code uses the selected One Dark / IDEA Dark palette. The main editor, candidates and commit reader share the categories class, method, field, parameter, local variable, constant and annotation. The Java language service returns semantic tokens, and stale results are discarded by document version after edits. Theme updates preserve the current document, selection, scroll position, candidate query and preview.

## Orca Integration Boundary

The current Orca plugin document API provides content and version, and the file path is confirmed through workspace matching. This document identity confirmation is independent of Java symbol resolution. IDEA has direct document and project identity; for the plugin to reach the same automatic binding capability, the host needs to provide a stable document URI and workspace identifier.

## Commit Versions and Read-only Navigation

Commit reading binds the workspace, repository, full commit and file path through `.jumplens-review`. The left side reads the first parent commit and the right side reads this commit; for root commits, additions, deletions and renames, the commit side that actually exists is kept.

Semantic analysis on each side uses that commit's separate source cache and language-service project. Definitions are shown as same-version read-only source previews, and closing returns to the diff position. Source files do not go through the editor's save interface; the reading position is stored in the reading descriptor file. When switching commits or files, old analysis and preview results still in flight are invalidated.

Native Orca Git diffs use the plugin-contributed Java TextMate grammar and editor theme of the same name; the JumpLens editor is responsible for full semantic coloring and historical definition previews.

Spring Bean, Mapper/XML and runtime reflection navigation need additional framework semantic support, and are accepted independently by their respective capabilities.
