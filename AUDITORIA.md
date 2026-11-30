# Auditoría de seguridad: JumpLens 0.4.0 (base de OrcaJ)

- Alcance: commit `b607ae5` (JumpLens 0.4.0, idéntico al upstream). Solo lectura: no se ejecutó nada del repo.
- Método: lectura completa del código propio, tests incluidos (~3.200 líneas entre `src/`, `editor/` y `scripts/`, más manifiesto, `package.json`, `tsconfig.json`; `editor/vue-parser.ts` es código generado por Lezer y `syntaxes/java.tmLanguage.json` es una gramática TextMate de datos, de ambos solo se buscaron patrones), búsqueda de patrones (red, procesos, FS, código dinámico), análisis programático del `package-lock.json` y contraste con la documentación del host Orca 1.4.x instalado.
- Fuera de alcance / no confiable: `dist/` (se regenera en la Fase 2). Solo se abrieron dos archivos pequeños de `dist/web-runtime` para verificar hallazgos puntuales (H-02 y H-13).
- Citas con formato `ruta:línea`.

## 1. Veredicto

**Condicionalmente seguro: se puede usar compilado desde el código fuente, sobre repositorios propios, una vez fijados los hashes y quitado el permiso sin uso (puntos 1 y 2 de la sección 8) y aplicados los parches de Windows (punto 4). Antes de abrir cualquier repositorio de terceros hace falta además la compuerta de confianza (punto 3).**

- El código propio **no contiene** telemetría, ofuscación, `eval`/`new Function`/`vm`, blobs codificados, lectura de `~/.ssh`, `.npmrc`, `.git-credentials` ni envío de datos del proyecto hacia afuera. Todas las llamadas a procesos usan `execFile`/`spawn` con argumentos en arreglo (sin shell). El frontend no usa `innerHTML`, `outerHTML`, `document.write` ni similares.
- Las únicas conexiones de red del código propio son **tres descargas** de runtimes (Eclipse, Adoptium, Maven Central), con verificación SHA-256 **antes** de descomprimir o ejecutar. Pero solo el hash de Lombok está fijado en el código (H-03, H-04).
- El riesgo real no está en el código del plugin sino en lo que hace al abrir un proyecto: el plugin corre como `trusted-worker` (permisos completos del usuario), y los servidores de lenguaje que lanza **ejecutan código del proyecto abierto** (build de Maven/Gradle, `plugins` de tsconfig para Vue). **Abrir un repositorio no confiable equivale a ejecutarlo** (H-01, H-02). No hay confirmación de confianza tipo "Workspace Trust".
- `dist/` commiteado (~1.440 archivos) no se revisó y no debe usarse: compilar siempre desde fuente.
- En Windows, tal como está, **no funciona** sin parches (sección 7); son bugs de compatibilidad, no de seguridad.

## 2. Hallazgos por severidad

### Alto

**H-01 · Ejecución de código al abrir un proyecto no confiable (JDT LS)**
- `src/language-server.ts:111` activa la importación de Maven y Gradle con `updateBuildConfiguration: 'automatic'` (`:110`). Al abrir un `.java`, JDT LS importa el proyecto: ejecuta los scripts de `build.gradle`/`settings.gradle`, y si hay `gradle/wrapper/gradle-wrapper.properties` descarga y ejecuta la distribución de Gradle de la URL indicada; con Maven resuelve plugins y extensiones declarados en `pom.xml`/`.mvn/`.
- Agravante (lectura de commits): `src/git-review.ts:12` copia `*.gradle`, `*.kts`, `*.properties`, `*.xml` a un snapshot del commit y `src/review-worker.ts:75-78` arranca JDT LS sobre ese snapshot. Revisar un commit antiguo ejecuta el script de build **de ese commit**.
- Escenario: clonar un repo ajeno, abrir un `.java` y que su `build.gradle` ejecute comandos con tus permisos.
- Fix: compuerta de confianza por workspace (setting con lista de rutas confiables; sin confianza, no iniciar JDT LS ni crear snapshots con archivos de build). Usarlo solo en repos propios mientras tanto.

**H-02 · Ejecución de código al abrir un proyecto no confiable (servidor Vue/TS)**
- `src/web-language-server.ts:33` lanza `@vue/language-server` con `cwd` en la raíz del proyecto. Ese servidor (upstream, 2.2.12) lee `vueCompilerOptions.plugins` del `tsconfig.json`/`jsconfig.json` del proyecto y hace `require()` del módulo indicado: `dist/web-runtime/node_modules/@vue/language-core/lib/utils/ts.js:133-139` (verificado a mano en el `dist/` commiteado; el código upstream se regenerará igual desde `node_modules`).
- Escenario: un `tsconfig.json` malicioso con `"vueCompilerOptions": {"plugins": ["./x.js"]}` ejecuta `x.js` al abrir cualquier `.ts`/`.vue`.
- Fix: misma compuerta de confianza que H-01 (el plugin no puede desactivar esta carga sin parchear upstream).

### Medio

**H-03 · El hash de JDT LS no está fijado: se descarga del mismo origen que el archivo**
- `src/runtime.ts:123-127` baja `${JDT_URL}.sha256` de `download.eclipse.org` y lo usa para verificar el `.tar.gz` bajado del mismo host (`:16`, `:127`). Protege contra corrupción, no contra un mirror comprometido. El `.tar.gz` luego se descomprime y sus jars se ejecutan.
- Lo correcto está en `:41` y `:52`: el hash se compara después de la descarga y **antes** de `tar`.
- Fix: fijar el SHA-256 de `jdt-language-server-1.63.0-202610191322.tar.gz` en el código (verificado en la Fase 2 contra Eclipse).

**H-04 · Java de Adoptium: versión sin fijar y checksum del mismo API**
- `src/runtime.ts:106` consulta `latest/25` (sin versión concreta) y el checksum sale de la misma respuesta (`:109-110`). Se valida que el link empiece con `https://github.com/adoptium/` y que el checksum tenga formato SHA-256 (`:110`), pero un API comprometido entrega link y hash coherentes.
- Solo aplica en macOS/Linux y si no hay un Java 25+ instalado (`:94-104`).
- Fix: fijar versión y hash por plataforma o exigir Java instalado (setting `javaHome`).

**H-05 · Permiso `workspace:write` sin uso**
- `orca-plugin.json:20-22`. En la documentación de Orca 1.4.x (`bundled-skill-guides.js`), `workspace:write` habilita `editor.open`, `workspace.open`, `workspace.rename`, `commands.run`, `project.setHidden` y `terminal.focus`. El código no usa **ninguna** API `orca.editor/workspace/commands/terminal/project` (barrido de `orca\.\w+` en `src/` y `editor/`: solo `orca.panels`, `orca.settings`, `orca.log`, `orca.document`, `orca.plugin`).
- Abre archivos con la CLI (`src/worker.ts:115`: `orca file open ... --focus`), que no depende de la capability. El README (`:88`) lo justifica como "abrir archivos del workspace", pero eso no pasa por la API.
- `workspace:read` (`orca-plugin.json:17-19`) tampoco se usa por API (la lectura de workspaces va por CLI, `src/project.ts:20,33`).
- Como el worker es `trusted-worker`, las capabilities no limitan lo que puede hacer; solo ensucian el diálogo de consentimiento.
- Fix: dejar solo `settings:own` (usado en `src/worker.ts:67` y `editor/palette.ts:11-13`). Alternativa más limpia: migrar a `orca.editor.open` + `workspace.list` y eliminar la CLI, conservando ambos permisos. Verificar con `orca plugin check` e `inspect` (Fase 2).

**H-06 · Acceso indirecto a credenciales y red vía JDT LS/Maven/Gradle**
- JDT LS pasa por m2e/Gradle, que leen `~/.m2/settings.xml` y `~/.gradle/gradle.properties` (aquí pueden vivir credenciales de repositorios privados) y contactan todo repositorio que declaren los poms/scripts. `maven.downloadSources: true` (`src/language-server.ts:112`) suma tráfico a esos repos.
- Además se le pasa el entorno completo (`src/language-server.ts:52-55`, `{ ...process.env }` salvo `CLIENT_PORT/HOST`), incluyendo cualquier token exportado.
- No es una fuga del plugin en sí, pero amplía el impacto de H-01. Fix: pasar un entorno filtrado (lista permitida) y documentarlo.

**H-07 · Lectura de archivos arbitrarios cuyo URI devuelve el servidor de lenguaje**
- `src/worker.ts:168` (`targetText`, usado por `preview` en `:183-184`) y `src/worker.ts:266-270` (`open`) leen cualquier `file:` URI devuelto por el LS, **sin** `inside()` (solo se exige que el URI esté en el conjunto `permitted`, `:257`/`:183`). En `open` el contenido fuera del workspace vuelve al editor como documento virtual de solo lectura.
- Un proyecto malicioso podría hacer que el LS devuelva un URI fuera del workspace (symlinks, `paths` de tsconfig con `resolveJsonModule`) y ver su contenido en el panel. Mitigante: el contenido solo vuelve al frame del editor (la propia pantalla del usuario). **No verificado** qué red permite el frame `isolated`: la documentación de Orca no lo detalla (verificar en la Fase 2).
- Fix: lista de raíces permitidas (workspace, `~/.m2`, `~/.gradle`, JDK) y comprobación con `realpath` en `targetText`.

**H-08 · Dependencia de producción desde Git, sin `integrity`**
- `package-lock.json`: `node_modules/@emmetio/css-parser` 0.4.0 resuelve a `git+ssh://git@github.com/ramya-rao-a/css-parser.git#370c480a…` y no tiene `integrity`. Es dependencia **de producción** de `volar-service-emmet@0.0.64` (de `@vue/language-server`), y termina copiada a `dist/web-runtime`.
- Queda fijada por SHA de commit (aceptable), pero: (a) `npm ci` puede intentar SSH a GitHub y fallar sin clave SSH; (b) un repo borrado rompe el build. El `package.json` de la copia en `dist/` no tiene scripts de instalación ni `prepare` (solo `test`/`build`/`watch`).
- Fix: verificar en la Fase 2 que `npm ci --ignore-scripts` resuelve (HTTPS) o fijarlo con `overrides` a un tarball verificado.

### Bajo

**H-09 · Cadena settings → ejecución, sin validar** · `editor/palette.ts:13` permite al frame llamar `orca.settings.set(...)`; el worker lee `javaHome`, `projectJavaHome` y `languageServerHome` sin validar (`src/worker.ts:67`) y ejecuta `<javaHome>/bin/java -version` (`src/runtime.ts:76-78`), `<projectJavaHome>/bin/java` (`:139`) y lanza jars de `languageServerHome` (`:120`). Un frame comprometido podría apuntar a un ejecutable propio. Mitigante: el frame hoy solo escribe `syntaxPalette` y no usa `innerHTML`. Fix: validar rutas absolutas existentes y cerrar la lista de claves escribibles.

**H-10 · Binarios resueltos por `PATH`** · `orca`, `rg`, `git`, `tar` y `java` se invocan por nombre (`src/project.ts:16-17`, `src/git-review.ts:17,83`, `src/runtime.ts:52,94`). Quien controle el `PATH` (o el directorio de trabajo en Windows) ejecuta código; ya tendría la cuenta del usuario, así que el impacto es bajo.

**H-11 · Endurecimiento de `git`** · Los argumentos están bien validados (`src/git-review.ts:59-60`: rechaza `-`, NUL, saltos de línea, usa `--end-of-options`; el hash completo se exige en `:90`). Aun así se ejecuta `git` en repos arbitrarios: agregar `-c core.fsmonitor=false`, `--no-ext-diff --no-textconv` y `GIT_OPTIONAL_LOCKS=0` (`:17,73,83`).

**H-12 · El selector de workspace viene del contenido de `.jumplens-review`** · `src/review-worker.ts:29-31`: un archivo `.jumplens-review` en un repo ajeno puede nombrar otro worktree del usuario y mostrar su historial de commits en el panel. Acotado por `workspaceBySelector` (`src/project.ts:31-38`: longitud, NUL, solo workspaces locales existentes).

**H-13 · Tres paquetes con script de instalación (todos `dev`)** · `esbuild@0.25.12`, `esbuild@0.28.2` (anidado en `tsx`) y `fsevents@2.3.3` (opcional, solo macOS). Con `--ignore-scripts` esbuild sigue funcionando porque el binario viene del paquete opcional `@esbuild/win32-x64`. Sin typosquats entre los 193 paquetes (revisados por nombre). 192 resuelven desde `registry.npmjs.org` con `integrity` sha512; la excepción es H-08. En el runtime figura `request-light@0.7.0` (cliente HTTP de `vscode-json-languageservice`): no se encontró uso para descargas, pero conviene **observar el tráfico** del servidor Vue/TS en la Fase 2.

### Informativo

- **I-01** El caché `~/.cache/orca-java-navigation` (`src/runtime.ts:13`) se confía sin reverificar tras la primera descarga (`:19-21,89-93,120`). Modificarlo exige acceso de escritura del mismo usuario.
- **I-02** `matchDocument` lee secuencialmente hasta 50.000 archivos del workspace cada vez que se abre un archivo (`src/project.ts:64-94`): costo de rendimiento, no de seguridad.
- **I-03** El watcher recursivo de todo el proyecto (`src/web-language-server.ts:67`) filtra `node_modules` solo en el callback, no al registrar. Costo de rendimiento en repos grandes.
- **I-04** `THIRD-PARTY-NOTICES.txt` (`scripts/build.mjs:55`) no incluye licencias de JDT LS, Lombok ni Temurin (se descargan aparte).
- **I-05** `scripts/preview.mjs:46` abre un servidor HTTP en `127.0.0.1:18739`; es un arnés de desarrollo, no se ejecuta en el build ni se empaqueta.
- **I-06** Las rutas de escritura en el snapshot están protegidas contra path traversal (`src/git-review.ts:103-104`: solo blobs regulares `100644/100755`, sin symlinks, límites de 20.000 archivos y 64 MiB en `:107`, comprobación con `inside()`); la extracción con `tar` ocurre tras verificar el hash.
- **I-07** `clientInfo.version` está fijo en `0.4.0` (`src/language-server.ts:86`, `src/web-language-server.ts:55`): cosmético, actualizar al cambiar la versión.

## 3. Conexiones de red

Código propio (único uso de `fetch`; no hay `http`, `https`, `net`, `tls`, `dgram`, `WebSocket` ni `XMLHttpRequest` fuera del arnés local de I-05):

| Destino | Qué baja | Cuándo | Verificación | Cita |
|---|---|---|---|---|
| `download.eclipse.org` | JDT LS 1.63.0 (`.tar.gz`) y su `.sha256` | Sin `languageServerHome` y sin caché | SHA-256 del mismo origen (H-03) | `src/runtime.ts:16,123-127` |
| `api.adoptium.net` → `github.com/adoptium/…` | JDK 25 (Temurin) | Solo macOS/Linux y sin Java 25+ instalado | Checksum del mismo API (H-04) | `src/runtime.ts:94-111` |
| `repo.maven.apache.org` | `lombok-1.18.42.jar` | Si no está en caché | SHA-256 fijado en el código | `src/runtime.ts:145-153` |

Tope de descarga de 600 MB y timeout de 600 s (`:24,32`); se escribe con flag `wx` (`:40`).

Indirectas (procesos hijos, no código del plugin): JDT LS hacia Maven Central y los repositorios/distribuciones Gradle que declare cada proyecto (H-01, H-06). El servidor Vue/TS no debería conectarse a ningún lado (verificar con monitor de red en la Fase 2).

## 4. Procesos que lanza

| Proceso | Para qué | Cita |
|---|---|---|
| `orca worktree ps / show`, `orca file open` | Detectar el workspace y abrir archivos | `src/project.ts:20,33`; `src/worker.ts:115` |
| `rg --files` | Listar archivos fuente | `src/project.ts:57` |
| `git rev-parse / log / show / diff / diff-tree / ls-tree / cat-file` | Lectura de commits (solo lectura) | `src/git-review.ts:17,73,83` |
| `tar -xzf` | Descomprimir JDT LS / JDK tras verificar hash | `src/runtime.ts:52` |
| `java -version` | Validar versión de JDK | `src/runtime.ts:78,139` |
| `java … -jar equinox.launcher` con `-javaagent:lombok` | JDT LS (proceso de larga vida) | `src/language-server.ts:46-55` |
| `node vue-language-server.js --stdio` (`process.execPath`) | Servidor Vue/TS | `src/web-language-server.ts:33` |
| `/usr/libexec/java_home` | Detección de Java (solo macOS) | `src/runtime.ts:97,131` |
| `node --check`, `node --import tsx` | Solo durante el build | `scripts/build.mjs:8,10` |

Ningún argumento se interpola en un shell. Los valores que pueden venir de contenido no confiable son: el selector de workspace (H-12, se pasa como argumento separado tras `--worktree`), la revisión de git (validada) y rutas del workspace (siempre absolutas y verificadas con `realpath` + `inside()`: `src/worker.ts:110-111`).

## 5. Sistema de archivos y entorno

- El código de FS propio del worker escribe solo en `~/.cache/orca-java-navigation/` (`jdtls-1.63.0`, `jdk-25`, `lombok-1.18.42.jar`, `workspaces/<hash>`, `revisions/<hash>`).
- Pero hay escrituras indirectas en el proyecto: el editor guarda las ediciones del usuario a través de la sesión de documento de Orca (`editor/main.ts:137`), y está registrado con `priority: "default"` para todos los `.java`, `.vue`, `.ts`, `.js`, etc. (`orca-plugin.json:30-42`), por lo que pasa a ser el editor por defecto de todo ese código. Además, los procesos hijos escriben en el proyecto (Gradle crea `.gradle/` y `build/`; JDT LS/Maven, metadatos).
- Lee: fuentes del workspace; URIs `file:` devueltos por el LS (H-07); `release` del JDK del proyecto (`src/runtime.ts:136`).
- Variables de entorno: lee solo `JAVA_HOME` (`:94`); a JDT LS le pasa el entorno completo (H-06).
- Sin referencias en el código propio a `~/.ssh`, `.git-credentials`, `.npmrc`, tokens ni al home salvo el caché.

## 6. Verificaciones pedidas

**`src/runtime.ts` (descargas)**
- URLs: `download.eclipse.org/jdtls/milestones/1.63.0/…`, `api.adoptium.net` + `github.com/adoptium/`, `repo.maven.apache.org/maven2/org/projectlombok/…`. Todas son oficiales.
- SHA-256: **hardcodeado solo Lombok** (`:150`; contrastarlo con el publicado en Maven Central en la Fase 2). JDT LS y Adoptium vienen del mismo origen (H-03, H-04).
- Orden: la verificación (`:41`) precede a `tar` (`:52`) y a `rename` al destino (`:53`, `:151`). Si falla, se lanza error y el `finally` borra el archivo y el staging (`:55-58`, `:152`).
- Descompresión: delegada a `tar` del sistema; ni GNU tar ni bsdtar escriben fuera del destino por defecto. En Windows, un GNU tar en el `PATH` interpretaría `C:\…` como host remoto (usar `--force-local`); el `tar.exe` de `System32` no tiene ese problema.

**Frontera editor → worker** (`src/worker.ts`, `src/review-worker.ts`)
- Todas las entradas pasan por `object()`/`source()` (`src/worker.ts:21-28`; tope de 2 MiB), posiciones y `kind` se validan (`:225`, `:95-100`), y los URIs/rutas deben estar en un conjunto permitido por panel (`:131,136,176,183,257`). `open` hacia el workspace exige `realpath` + `inside()` (`:110-111`). `review-*` valida repositorio contra la lista (`src/review-worker.ts:22-25`) y `generation` contra la versión actual.
- Un archivo malicioso abierto en el editor **no** puede, por sí mismo, hacer que el worker ejecute nada ni escriba fuera del caché. Las vías de lectura y ejecución son las de H-01, H-02, H-07 y H-09.

**Frontend**: sin `innerHTML`/`eval`; el texto se inserta con `textContent`, `new Option` o CodeMirror. Sin `localStorage`, `window.open` ni `postMessage`.

## 7. Compatibilidad con Windows (bloquea la Fase 2)

| # | Problema | Cita |
|---|---|---|
| W-1 | **`rg` no se resuelve.** `bundled()` solo reconoce `.app/Contents/` (macOS); en Windows usa `rg` del `PATH`, que no existe, aunque Orca trae `resources\ripgrep\win32-x64\rg.exe`. El error ENOENT no es el `code === 1` que se tolera, así que `sourceFiles` lanza, `matchDocument` falla y `attach` no puede vincular ningún archivo. | `src/project.ts:9-17,57-58`; `src/worker.ts:128` |
| W-2 | `findJava` busca `bin/java` sin `.exe`: la setting `javaHome` se rechaza en Windows. | `src/runtime.ts:62,68,86` |
| W-3 | Sin rama `win32` para descargar el JDK 25 (`os` solo `mac`/`linux`): hace falta un JDK 25 instalado y W-2 corregido. Con un JDK anterior en `JAVA_HOME` (`:94`) el servicio Java no arranca. | `src/runtime.ts:102-104` |
| W-4 | Detección de Java 8 solo en macOS; en Windows hay que fijar `projectJavaHome` a mano. | `src/runtime.ts:130-133`; `orca-plugin.json:67` |
| W-5 | `spawn(process.execPath, …)` asume un Node plano; si el worker corre bajo el binario de Orca/Electron, lanzaría otra instancia. **Verificar en la Fase 2.** | `src/web-language-server.ts:33` |
| W-6 | `item.path.split('/')` en el selector de candidatos muestra la ruta completa con `\`. Cosmético. | `editor/main.ts:181` |
| W-7 | Tests con symlinks (requieren Modo desarrollador o admin en Windows): fallarán sin eso, no por un problema de seguridad. | `src/git-review.test.ts:25`; `scripts/web-integration.ts:19` |
| W-8 | Build para Node 22 (`target: 'node22'`) y README pide 22+. Requiere actualizar Node. | `scripts/build.mjs:9` |

Funciona en Windows sin cambios: descarga y arranque de JDT LS (`config_win`, `src/language-server.ts:36`), `orca.exe` en el `PATH` (`execFile('orca')` lo resuelve), `git`, `tar.exe` de `System32`.

## 8. Cambios recomendados antes de instalar

Orden de prioridad:

1. **Fijar el SHA-256 de JDT LS** y contrastar el de Lombok con el publicado (H-03). Pinear Adoptium o exigir Java instalado (H-04).
2. **Quitar `workspace:write`** (y evaluar `workspace:read`) del manifiesto (H-05).
3. **Compuerta de confianza por workspace** antes de iniciar JDT LS, el servidor Vue/TS o crear snapshots con archivos de build (H-01, H-02). Mientras no exista: usar solo repos propios.
4. **Corregir compatibilidad Windows** W-1, W-2, W-3 (y verificar W-5).
5. Validar las settings de rutas y cerrar las claves escribibles desde el frame (H-09).
6. Allowlist de raíces para lectura de archivos del LS (H-07).
7. Entorno filtrado para JDT LS (H-06) y endurecimiento de `git` (H-11).
8. Resolver la dependencia `git+ssh` (H-08).

## 9. Cómo se genera `dist/` (para regenerarlo y comparar)

`npm run build` → `scripts/build.mjs`:

1. `scripts/generate-syntax.mjs` genera `editor/vue-parser.ts` con Lezer desde `editor/vue-syntax.grammar` (el parser es código generado, no revisable a mano). Archivo versionado: tras el build, `git diff` debe quedar vacío.
2. `scripts/generate-appearance.ts` (vía `node --import tsx`, `build.mjs:8`) escribe `themes/*.json` (versionados) y `dist/palette.css`.
3. esbuild empaqueta `src/worker.ts` → `dist/worker.mjs` (ESM, Node 22, todos los paquetes incluidos, sin minificar; `build.mjs:9`) y `node --check` valida solo la sintaxis (`:10`).
4. esbuild empaqueta `editor/main.ts` → `dist/editor.js` y `editor/review.ts` → `dist/review.js` (minificados, Chrome 130; `:11-12`).
5. Copia HTML/CSS/plantilla (`:13-18`).
6. **`dist/web-runtime/node_modules`**: se borra y se reconstruye copiando, desde el `node_modules` instalado, `@vue/language-server` y `typescript` con sus `dependencies` recursivas, sin `.map`, `.md`/`.yml` ni `.d.ts` (salvo en `typescript`) (`:19-54`). Es decir, es una copia de paquetes de npm; con `npm ci` reproducible debe coincidir byte a byte con lo commiteado.
7. Escribe `THIRD-PARTY-NOTICES.txt` y copia la licencia de la gramática Vue (`:55-56`).

`npm run package` (`scripts/package.mjs:4-7`) copia `orca-plugin.json`, `README.md`, `dist`, `docs`, `LICENSE`, `syntaxes`, `themes` a `releases/jumplens-<versión>` (hay que renombrar en la Fase 2).

Comparación recomendada en la Fase 2: `git status`/`git diff --stat` sobre `dist/`, `themes/` y `editor/vue-parser.ts` tras `npm ci --ignore-scripts && npm run build`.

## 9 bis. Estado de los hallazgos en la rama `own`

| Hallazgo | Estado |
|---|---|
| H-01, H-02 (código del proyecto abierto) | **Pendiente.** Requiere compuerta de confianza; usar solo con repos propios. |
| H-03 hash de JDT LS | **Corregido**: SHA-256 fijado en `src/runtime.ts` (verificado contra el archivo real de Eclipse). |
| H-04 Adoptium | **Corregido**: build `jdk-25.0.5.1+2` fijado por plataforma con hash; ya no se consulta `api.adoptium.net`. Hash de Windows contrastado con el publicado por GitHub y con el archivo real. |
| H-05 permisos | **Corregido y luego revertido a propósito.** Se quitaron `workspace:read`/`workspace:write` por no usarse. Después se volvieron a declarar porque ahora **sí se usan**: `workspace.readContext`/`workspace.list` (identificar el workspace en foco) y `editor.open` (abrir pestañas) reemplazan llamadas a la CLI de Orca, que cuestan ~1 s cada una (attach: 1.473 ms → 208 ms). La CLI queda como respaldo si la API falla. El worker ya es `trusted-worker`, así que el cambio es de consentimiento, no de poder real. |
| H-06 entorno de JDT LS | **Corregido**: lista de variables permitidas (`childEnv`); el resto se pasa solo si se nombra en el setting `extraEnv`. También aplica al servidor Vue. |
| H-07 lectura de archivos del LS | Pendiente. |
| H-08 dependencia `git+ssh` | Verificado: `npm ci --ignore-scripts` la resuelve sin SSH. Sin cambios. |
| H-09 settings sin validar | **Corregido**: `validateSettings` exige rutas absolutas a carpetas existentes antes de ejecutar nada. |
| H-11 `git` | **Corregido**: `core.fsmonitor=false`, `--no-ext-diff`, `--no-textconv`, sin bloqueos ni prompts. |
| W-1, W-2, W-3 (Windows) | **Corregidos.** W-5 sigue por verificar al instalar. |

## 10. Lo que no se pudo verificar sin ejecutar

- Si `process.execPath` en el worker de Orca es Node (W-5).
- Qué red y qué CSP permite el frame `isolated` (H-07).
- Si el servidor Vue/TS o JDT LS hacen conexiones inesperadas (observar tráfico).
- Si `npm ci` resuelve la dependencia `git+ssh` (H-08).
- Que `orca plugin check` acepte el manifiesto sin `workspace:write`/`workspace:read` y que `contributes.newFiles` (`orca-plugin.json:94-101`) siga funcionando sin ellos (H-05). La documentación de Orca no lista ninguna capability para `newFiles`, pero no se probó.
- Que la CLI de Orca invocada desde el worker no dependa de las capabilities del plugin (es una inferencia: corre como proceso aparte con permisos del usuario, no vía la API del host).
