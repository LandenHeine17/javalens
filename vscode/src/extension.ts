// JavaLens for VS Code.
//
// "JavaLens: Visualize" starts the bundled JavaLens server (server/javalens.jar, run with the user's
// JDK 25) and opens a panel beside the editor. The panel shows the JavaLens page in VS Code mode
// (?host=vscode), inside an iframe. Python and C++ programs work the same way; the server runs them with
// the user's Python or C++ compiler, and the 'code' message also has root (the real folder the paths are
// relative to) and python or cxx (the interpreter or compiler to use). Messages flow:
//
//   extension -> page   { type: 'code', code,         the main file, on open and on every edit,
//                         mainPath, files,            plus the rest of its project (every source file
//                         classpath, workDir }        under its source roots, e.g. src/ and test/), so
//                                                     imports work; the project's jars (lib/*.jar) and
//                                                     its folder, where the program runs to find data files
//                       { type: 'theme', theme }      'dark' | 'light', following VS Code's theme
//   page -> extension   { type: 'ready' }             the page is listening
//                       { type: 'line', line, file }  the step being shown -> highlight that line
//                                                     (file: set when it's in another file of the project)
//                       { type: 'diagnostics', ... }  compile errors -> squiggles in the editor
import * as vscode from 'vscode';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const MIN_JAVA = 25;
const JDK_DOWNLOAD = 'https://adoptium.net/temurin/releases/?version=25';

interface Server {
  process: ChildProcess | null;
  url: Promise<string>;
}
let server: Server | null = null;
let panel: vscode.WebviewPanel | null = null;
let boundDoc: vscode.TextDocument | null = null; // the file the panel runs (its main, or one of its tests)
let sourceRoot: string | null = null; // the folder its package starts in, e.g. .../src
let sourceRoots: string[] = []; // sourceRoot first, then the project's other ones, e.g. .../test
let projectDir: string | null = null; // the folder the program runs in (holds data/, lib/, .classpath)
let jars: string[] = []; // the project's library jars
let projectFiles: string[] | null = null; // cached list of the other source files under sourceRoots
let python: string | null = null; // the interpreter for a Python program (null: the server finds one)
let sendTimer: NodeJS.Timeout | undefined;
let followingStep = false; // we're opening a file to show a step: don't treat it as the user switching files
const MAX_FILES = 300;
const MAX_DIRS = 1000;
const SKIP_DIRS = new Set(['bin', 'out', 'build', 'target', 'node_modules', '.git', '.gradle', '.idea', '.vscode', '.metals']);
const SKIP_DIRS_PYTHON = new Set(['venv', 'env', '__pycache__', 'site-packages']); // "env" can be a Java package
type Lang = 'java' | 'python' | 'cpp';
const langOf = (file: string): Lang | null =>
  /\.(cpp|cc|cxx|c\+\+|h|hpp|hh|hxx|h\+\+|inl|ipp|tpp)$/i.test(file) ? 'cpp' : file.endsWith('.py') ? 'python' : file.endsWith('.java') ? 'java' : null;
const supported = (doc: vscode.TextDocument | undefined) =>
  !!doc && (doc.languageId === 'java' || (doc.languageId === 'python' && langOf(doc.fileName) === 'python') || (['cpp', 'c'].includes(doc.languageId) && langOf(doc.fileName) === 'cpp'));
let output: vscode.OutputChannel;
let diagnostics: vscode.DiagnosticCollection;
let lineDecoration: vscode.TextEditorDecorationType;

export function activate(context: vscode.ExtensionContext) {
  output = vscode.window.createOutputChannel('JavaLens');
  diagnostics = vscode.languages.createDiagnosticCollection('javalens');
  lineDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('editor.stackFrameHighlightBackground'),
    borderColor: new vscode.ThemeColor('editorInfo.foreground'),
    borderWidth: '0 0 0 3px',
    borderStyle: 'solid',
    overviewRulerColor: new vscode.ThemeColor('editorInfo.foreground'),
    overviewRulerLane: vscode.OverviewRulerLane.Center,
  });

  context.subscriptions.push(
    output,
    diagnostics,
    lineDecoration,
    vscode.commands.registerCommand('javalens.visualize', () => visualize(context)),

    // Edits to any file of the program re-run it.
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (panel && inProject(e.document.uri.fsPath)) scheduleSend();
    }),
    // Switching to another file with a main() method or tests visualizes that one instead.
    // (Files without either, like a model class, are part of the current program: stay put.)
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      const doc = editor?.document;
      if (!panel || followingStep || !doc || !supported(doc) || doc === boundDoc) return;
      if (runnable(doc.getText(), langOf(doc.fileName))) bind(doc);
    }),
    // Another interpreter or compiler set for JavaLens.
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (panel && boundDoc && (e.affectsConfiguration('javalens.pythonPath') || e.affectsConfiguration('javalens.cppCompiler'))) bind(boundDoc);
    }),
    // New or deleted source files change the project.
    (() => {
      const watcher = vscode.workspace.createFileSystemWatcher('**/*.{java,py,cpp,cc,cxx,h,hpp,hh,hxx,inl,ipp,tpp}', false, true, false);
      const changed = (uri: vscode.Uri) => {
        if (panel && rootOf(uri.fsPath)) {
          projectFiles = null;
          scheduleSend();
        }
      };
      watcher.onDidCreate(changed);
      watcher.onDidDelete(changed);
      return watcher;
    })(),
    vscode.window.onDidChangeActiveColorTheme(() => post({ type: 'theme', theme: themeName() })),
    { dispose: stopServer },
  );
}

export function deactivate() {
  stopServer();
}

// ------------------------------------------------------------------ the panel

async function visualize(context: vscode.ExtensionContext) {
  const editor = vscode.window.activeTextEditor;
  const doc = supported(editor?.document) ? editor!.document : boundDoc;
  if (!doc) {
    vscode.window.showInformationMessage('Open a .java, .py or .cpp file first, then run JavaLens: Visualize.');
    return;
  }

  if (panel) {
    bind(doc);
    panel.reveal(vscode.ViewColumn.Beside, true);
    return;
  }

  let url: string;
  try {
    url = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'Starting JavaLens…' },
      () => startServer(context),
    );
  } catch (e) {
    stopServer();
    await showStartError(e as Error);
    return;
  }

  // asExternalUri makes the local server reachable from the webview (also over Remote/WSL/Codespaces).
  const external = await vscode.env.asExternalUri(vscode.Uri.parse(url));
  const origin = external.toString(true).replace(/\/$/, '');

  panel = vscode.window.createWebviewPanel('javalens', 'JavaLens', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, {
    enableScripts: true,
    retainContextWhenHidden: true, // keep the trace and position when the tab is in the background
  });
  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'icon.png');
  panel.webview.html = webviewHtml(origin);
  panel.webview.onDidReceiveMessage(onPageMessage);
  panel.onDidDispose(() => {
    panel = null;
    clearHighlights();
    diagnostics.clear();
    boundDoc = null;
  });
  bind(doc);
}

/** The panel's page: a full-size iframe of the JavaLens server, plus a relay for messages. */
function webviewHtml(origin: string): string {
  const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const src = `${origin}/?host=vscode&theme=${themeName()}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${origin}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>html, body, iframe { margin: 0; padding: 0; width: 100%; height: 100%; border: 0; overflow: hidden; display: block; }</style>
</head>
<body>
<iframe id="lens" src="${src}" title="JavaLens"></iframe>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const frame = document.getElementById('lens');
  window.addEventListener('message', (e) => {
    if (e.source === frame.contentWindow) vscode.postMessage(e.data); // page -> extension
    else frame.contentWindow.postMessage(e.data, ${JSON.stringify(origin)}); // extension -> page
  });
</script>
</body>
</html>`;
}

function bind(doc: vscode.TextDocument) {
  if (boundDoc && boundDoc !== doc) {
    clearHighlights();
    diagnostics.clear();
  }
  boundDoc = doc;
  projectFiles = null;
  python = null;
  const lang = langOf(doc.fileName);
  if (lang === 'cpp') {
    findCppProject(doc);
  } else if (lang === 'python') {
    findPythonProject(doc);
    findPython(doc).then((found) => {
      if (boundDoc !== doc || !found) return;
      python = found;
      sendCode();
    });
  } else {
    sourceRoot = findSourceRoot(doc);
    findProject(doc, sourceRoot);
  }
  if (panel) panel.title = `JavaLens: ${path.basename(doc.fileName)}`;
  sendCode();
}

const PYTHON_TEXT = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g; // strings and comments

/** A file the panel can run: it has a main() or tests (picked next to Run). */
function runnable(code: string, lang: Lang | null): boolean {
  // Python: something at the top level that does things (not just definitions and variables), or a test.
  if (lang === 'python') return /^(?:if\s+__name__|for\s|while\s|with\s|[A-Za-z_][\w.]*\s*\()|^\s*(?:async\s+)?def\s+test\w*\s*\(/m.test(code.replace(PYTHON_TEXT, '""'));
  if (lang === 'cpp') return /^[^\n/#]*\bmain\s*\([^;{]*\)\s*(?:\{|->|try\b)|^\s*(?:TEST|TEST_F|TEST_CASE|SCENARIO)\s*\(/m.test(code);
  return /\bvoid\s+main\s*\(/.test(code) || /@(?:org\.junit\.(?:jupiter\.api\.)?)?Test\b/.test(code);
}

/**
 * Where the main file's package starts: for src/edu/unl/raikes/memory/Application.java with
 * "package edu.unl.raikes.memory;" that's src/. Without a package, the file's own folder.
 */
function findSourceRoot(doc: vscode.TextDocument): string {
  const dir = path.dirname(doc.uri.fsPath);
  const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(doc.getText())?.[1];
  if (!pkg) return dir;
  const parts = pkg.split('.');
  const tail = dir.split(path.sep).slice(-parts.length);
  return tail.join('.') === pkg ? path.join(dir, ...parts.map(() => '..')) : dir;
}

const PROJECT_MARKERS = ['.classpath', '.project', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'lib'];
const OTHER_ROOTS = ['src', 'test', 'tests', 'src/main/java', 'src/test/java'];
const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const inside = (file: string, dir: string) => file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/**
 * The project around the main file: its folder (found by .classpath, pom.xml, lib/ ... a few levels
 * up, else the workspace folder), its other source roots (Eclipse's .classpath, or src/ and test/,
 * src/main/java and src/test/java), and its jars (.classpath's libraries, or lib/**.jar).
 */
function findProject(doc: vscode.TextDocument, root: string) {
  const workspace = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath ?? null;
  projectDir = null;
  for (let dir = root, i = 0; i < 5; i++, dir = path.dirname(dir)) {
    if (PROJECT_MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) {
      projectDir = dir;
      break;
    }
    if (dir === workspace || path.dirname(dir) === dir) break;
  }
  projectDir ??= workspace ?? root;

  const entries = readEclipseClasspath(projectDir);
  const resolve = (p: string) => path.resolve(projectDir!, p);
  // Without a package, files in other folders can't be part of the program.
  const hasPackage = /^\s*package\s+[\w.]+\s*;/m.test(doc.getText());
  const candidates = !hasPackage ? [] : entries ? entries.src.map(resolve) : OTHER_ROOTS.map(resolve);
  sourceRoots = [root];
  for (const c of candidates) {
    if (isDir(c) && !sourceRoots.some((r) => r === c || inside(r, c) || inside(c, r))) sourceRoots.push(c);
  }

  const isLib = (p: string) => p.endsWith('.jar') && !/-(sources|javadoc)\.jar$/.test(p);
  if (entries) {
    jars = entries.lib.map(resolve).filter((p) => isLib(p) && fs.existsSync(p));
  } else {
    jars = [];
    const walk = (dir: string, depth: number) => {
      let list: fs.Dirent[];
      try {
        list = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of list) {
        const full = path.join(dir, e.name);
        if (e.isDirectory() && depth < 3) walk(full, depth + 1);
        else if (isLib(e.name) && jars.length < 100) jars.push(full);
      }
    };
    walk(path.join(projectDir, 'lib'), 0);
  }
}

const PYTHON_MARKERS = ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile', '.venv', 'venv', '.git'];

/**
 * A Python program's project: the nearest folder above it that looks like one (pyproject.toml, .venv,
 * .git...), else its own folder (or the one above, for a file in src/ or tests/). It runs in the
 * workspace folder, like the Python extension's Run button does.
 */
function findPythonProject(doc: vscode.TextDocument) {
  const workspace = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath ?? null;
  const own = path.dirname(doc.uri.fsPath);
  let root: string | null = null;
  for (let dir = own; workspace && (dir === workspace || inside(dir, workspace)); dir = path.dirname(dir)) {
    if (PYTHON_MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) {
      root = dir;
      break;
    }
    if (path.dirname(dir) === dir) break; // the workspace is a whole drive
  }
  root ??= workspace && own !== workspace && /^(src|tests?)$/.test(path.basename(own)) ? path.dirname(own) : own;
  sourceRoot = root;
  sourceRoots = [root];
  projectDir = workspace ?? own;
  jars = [];
}

/**
 * A C++ program's project: the nearest folder above it with a build file, else its own folder (or the one
 * above, for a file in src/ or tests/). It runs in its own folder, like the C++ extension's Run button does,
 * or from src/ in the one above.
 */
function findCppProject(doc: vscode.TextDocument) {
  const workspace = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath ?? null;
  const own = path.dirname(doc.uri.fsPath);
  let above = own !== workspace && /^(src|source|app|tests?)$/i.test(path.basename(own)) ? path.dirname(own) : own;
  if (above === os.homedir()) above = own; // ~/src isn't one project
  const hasBuildFile = (dir: string) => {
    if (['Makefile', 'makefile', 'meson.build'].some((m) => fs.existsSync(path.join(dir, m)))) return true;
    try { // a subfolder's CMakeLists.txt doesn't name a project
      return /^\s*project\s*\(/im.test(fs.readFileSync(path.join(dir, 'CMakeLists.txt'), 'utf8'));
    } catch {
      return false;
    }
  };
  let root: string | null = null;
  for (let dir = own; workspace && (dir === workspace || inside(dir, workspace)); dir = path.dirname(dir)) {
    if (hasBuildFile(dir)) {
      root = dir;
      break;
    }
    if (path.dirname(dir) === dir) break; // the workspace is a whole drive
  }
  sourceRoot = root ?? above;
  sourceRoots = [sourceRoot];
  projectDir = above;
  jars = [];
}

/** The interpreter to run with: the setting, the one picked in the Python extension, or the project's own .venv. */
async function findPython(doc: vscode.TextDocument): Promise<string | null> {
  const set = vscode.workspace.getConfiguration('javalens').get<string>('pythonPath', '');
  if (set) return set;
  try {
    const ext = vscode.extensions.getExtension('ms-python.python');
    const api = ext && (ext.isActive ? ext.exports : await ext.activate());
    const env = await api?.environments?.resolveEnvironment(api.environments.getActiveEnvironmentPath(doc.uri));
    const exe = env?.executable?.uri?.fsPath;
    if (exe) return exe;
  } catch (e) {
    output.appendLine('Could not ask the Python extension for its interpreter: ' + e);
  }
  const exe = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  for (const dir of [sourceRoot, projectDir]) {
    for (const venv of ['.venv', 'venv']) {
      const file = dir && path.join(dir, venv, ...exe);
      if (file && fs.existsSync(file)) return file;
    }
  }
  return null;
}

/** An Eclipse project's source folders and library jars, from its .classpath file (null if it has none). */
function readEclipseClasspath(dir: string): { src: string[]; lib: string[] } | null {
  let xml: string;
  try {
    xml = fs.readFileSync(path.join(dir, '.classpath'), 'utf8');
  } catch {
    return null;
  }
  const out = { src: [] as string[], lib: [] as string[] };
  for (const tag of xml.match(/<classpathentry\b[^>]*>/g) ?? []) {
    const kind = /\bkind="([^"]*)"/.exec(tag)?.[1];
    const p = /\bpath="([^"]*)"/.exec(tag)?.[1];
    if (p && (kind === 'src' || kind === 'lib')) out[kind].push(p);
  }
  return out;
}

/** The source root a file is under (the longest match), or null. */
function rootOf(file: string): string | null {
  let best: string | null = null;
  for (const r of sourceRoots) if (inside(file, r) && (!best || r.length > best.length)) best = r;
  return best;
}

const rel = (file: string) => path.relative(rootOf(file) ?? sourceRoot!, file).split(path.sep).join('/');

function inProject(file: string): boolean {
  return !!sourceRoot && !!boundDoc && langOf(file) === langOf(boundDoc.fileName) && (file === boundDoc?.uri.fsPath || !!rootOf(file));
}

/** Every source file (in the program's language) under the source root (skipping build output), cached until files are added or removed. */
function listProjectFiles(): string[] {
  if (projectFiles) return projectFiles;
  const found: string[] = [];
  const lang = boundDoc && langOf(boundDoc.fileName);
  let dirs = 0;
  const walk = (dir: string) => {
    if (++dirs > MAX_DIRS) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (found.length >= MAX_FILES) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        // Without a package, files in subfolders can't belong to the program: don't look there.
        if (recursive && !SKIP_DIRS.has(e.name) && !(lang === 'python' && SKIP_DIRS_PYTHON.has(e.name)) && !e.name.startsWith('.') && !e.name.startsWith('cmake-build')) walk(full);
      } else if (langOf(e.name) === (lang ?? 'java')) {
        found.push(full);
      }
    }
  };
  const recursive = lang === 'python' || lang === 'cpp' || !!boundDoc && /^\s*package\s+[\w.]+\s*;/m.test(boundDoc.getText());
  for (const root of sourceRoots) walk(root);
  projectFiles = found;
  return found;
}

/** A file's current text: the editor's (unsaved edits included) if it's open, else from disk. */
function readSource(file: string): string | null {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file);
  if (open) return open.getText();
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function scheduleSend() {
  clearTimeout(sendTimer);
  sendTimer = setTimeout(sendCode, 150);
}

function sendCode() {
  if (!boundDoc || !sourceRoot) return;
  const main = boundDoc.uri.fsPath;
  const mainPath = rel(main);
  const seen = new Set([mainPath]); // the same path in src/ and test/: the first root wins
  const files = listProjectFiles()
    .filter((f) => f !== main)
    .map((f) => ({ path: rel(f), code: readSource(f) }))
    .filter((f): f is { path: string; code: string } => f.code !== null && !seen.has(f.path) && !!seen.add(f.path));
  // id tells the page which file this is, so it can keep each file's own step and view.
  const lang = langOf(main);
  const root = lang === 'python' || lang === 'cpp' ? sourceRoot : null;
  const cxx = lang === 'cpp' ? vscode.workspace.getConfiguration('javalens').get<string>('cppCompiler', '') || null : null;
  post({ type: 'code', id: boundDoc.uri.toString(), code: boundDoc.getText(), mainPath, files, classpath: jars, workDir: projectDir, root, python, cxx });
}

function post(msg: unknown) {
  panel?.webview.postMessage(msg);
}

function themeName(): 'dark' | 'light' {
  const kind = vscode.window.activeColorTheme.kind;
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
}

interface PageDiagnostic {
  line: number;
  col: number;
  endCol: number;
  message: string;
  severity: 'error' | 'warning';
  file?: string; // relative to the source root; absent for the main file
}

/** A path the page sent (relative to a source root), or the main file when absent. */
function uriFor(file: string | null | undefined): vscode.Uri | null {
  if (!file) return boundDoc?.uri ?? null;
  for (const root of sourceRoots) {
    const full = path.resolve(root, ...file.split('/'));
    if (inside(full, root) && fs.existsSync(full)) return vscode.Uri.file(full);
  }
  return null;
}

function onPageMessage(msg: { type?: string; line?: number | null; file?: string | null; diagnostics?: PageDiagnostic[] }) {
  if (msg.type === 'ready') {
    post({ type: 'theme', theme: themeName() });
    sendCode();
  } else if (msg.type === 'line') {
    highlightLine(msg.line ?? null, msg.file ?? null);
  } else if (msg.type === 'diagnostics' && boundDoc) {
    diagnostics.clear();
    if (!vscode.workspace.getConfiguration('javalens').get<boolean>('showCompileErrors', true)) return;
    const byFile = new Map<string, { uri: vscode.Uri; list: vscode.Diagnostic[] }>();
    for (const d of msg.diagnostics ?? []) {
      const uri = uriFor(d.file);
      if (!uri) continue;
      const line = Math.max(0, d.line - 1);
      const range = new vscode.Range(line, Math.max(0, d.col - 1), line, Math.max(d.col, d.endCol - 1));
      const severity = d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
      const diag = new vscode.Diagnostic(range, d.message, severity);
      diag.source = 'JavaLens';
      const entry = byFile.get(uri.toString()) ?? { uri, list: [] };
      entry.list.push(diag);
      byFile.set(uri.toString(), entry);
    }
    for (const { uri, list } of byFile.values()) diagnostics.set(uri, list);
  }
}

/**
 * Highlight the line the visualizer is showing. When a step is in another file of the program
 * (stepping into Year's constructor, say), open that file where the main file is, like a debugger does.
 */
async function highlightLine(line: number | null, file: string | null) {
  const uri = uriFor(file);
  for (const editor of vscode.window.visibleTextEditors) {
    if (!uri || editor.document.uri.toString() !== uri.toString()) editor.setDecorations(lineDecoration, []);
  }
  if (!uri || line === null || line < 1) return;

  let editors = vscode.window.visibleTextEditors.filter((e) => e.document.uri.toString() === uri.toString());
  if (!editors.length) {
    const column = vscode.window.visibleTextEditors.find((e) => inProject(e.document.uri.fsPath))?.viewColumn ?? vscode.ViewColumn.One;
    followingStep = true;
    try {
      editors = [await vscode.window.showTextDocument(uri, { viewColumn: column, preserveFocus: true, preview: true })];
    } catch {
      return;
    } finally {
      setTimeout(() => (followingStep = false), 300);
    }
  }
  for (const editor of editors) {
    if (line > editor.document.lineCount) continue;
    const range = new vscode.Range(line - 1, 0, line - 1, 0);
    editor.setDecorations(lineDecoration, [range]);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }
}

function clearHighlights() {
  for (const editor of vscode.window.visibleTextEditors) editor.setDecorations(lineDecoration, []);
}

// ------------------------------------------------------------------ the JavaLens server

/** Starts the server once (later calls reuse it) and resolves to its URL. */
function startServer(context: vscode.ExtensionContext): Promise<string> {
  if (server) return server.url;
  const entry: Server = { process: null, url: Promise.resolve('') };
  entry.url = (async () => {
    const java = await findJava();
    const jar = path.join(context.extensionPath, 'server', 'javalens.jar');
    if (!fs.existsSync(jar)) throw new Error(`The JavaLens server is missing from the extension (${jar}). Reinstall the extension.`);
    output.appendLine(`Starting: ${java.exe} -jar ${jar} --embedded`);

    const proc = spawn(java.exe, ['-jar', jar, '--embedded'], { stdio: ['ignore', 'pipe', 'pipe'] });
    entry.process = proc;
    return await new Promise<string>((resolve, reject) => {
      let log = '';
      const timer = setTimeout(() => reject(new Error('The JavaLens server did not start within 20 seconds.\n' + log)), 20_000);
      const onData = (chunk: Buffer) => {
        const text = chunk.toString();
        log += text;
        output.append(text);
        const m = /listening on (http:\/\/127\.0\.0\.1:\d+)\//.exec(log);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      proc.stdout?.on('data', onData);
      proc.stderr?.on('data', onData);
      proc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        output.appendLine(`JavaLens server exited (code ${code}).`);
        reject(new Error(`The JavaLens server stopped (exit code ${code}).\n` + log));
        if (server === entry) server = null; // start a fresh one next time
      });
    });
  })();
  entry.url.catch(() => {
    if (server === entry) server = null;
  });
  server = entry;
  return entry.url;
}

function stopServer() {
  if (server?.process && server.process.exitCode === null) server.process.kill();
  server = null;
}

class JavaNotFound extends Error {}

/** The JDK to run the server with: the setting, then JAVA_HOME, then the Java extension's setting, then PATH. */
async function findJava(): Promise<{ exe: string; version: number; home: string }> {
  const exeName = process.platform === 'win32' ? 'java.exe' : 'java';
  const homes = [
    vscode.workspace.getConfiguration('javalens').get<string>('javaHome', ''),
    process.env.JAVA_HOME ?? '',
    vscode.workspace.getConfiguration('java.jdt.ls').get<string>('java.home', '') ?? '',
    vscode.workspace.getConfiguration('java').get<string>('home', '') ?? '',
  ].filter(Boolean);
  const candidates = [...homes.map((h) => path.join(h, 'bin', exeName)), 'java'];

  const problems: string[] = [];
  for (const exe of candidates) {
    if (exe !== 'java' && !fs.existsSync(exe)) {
      problems.push(`${exe}: not found`);
      continue;
    }
    try {
      const info = await javaInfo(exe);
      const javac = path.join(info.home, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac');
      if (info.version < MIN_JAVA) problems.push(`${exe}: Java ${info.version} (JavaLens needs ${MIN_JAVA} or newer)`);
      else if (!fs.existsSync(javac)) problems.push(`${exe}: Java ${info.version} is a JRE, not a JDK (no javac)`);
      else {
        output.appendLine(`Using Java ${info.version} at ${info.home}`);
        return { exe, ...info };
      }
    } catch {
      problems.push(`${exe}: could not run it`);
    }
  }
  output.appendLine('No suitable Java found:\n  ' + problems.join('\n  '));
  throw new JavaNotFound(`JavaLens needs a JDK ${MIN_JAVA} or newer.`);
}

function javaInfo(exe: string): Promise<{ version: number; home: string }> {
  return new Promise((resolve, reject) => {
    execFile(exe, ['-XshowSettings:properties', '-version'], { timeout: 15_000 }, (err, stdout, stderr) => {
      const text = stdout + stderr;
      const spec = /java\.specification\.version = (\d+)/.exec(text);
      const home = /java\.home = (.+)/.exec(text);
      if (!spec || !home) return reject(err ?? new Error('unexpected output'));
      resolve({ version: Number(spec[1]), home: home[1].trim() });
    });
  });
}

async function showStartError(e: Error) {
  if (e instanceof JavaNotFound) {
    const pick = await vscode.window.showErrorMessage(
      `${e.message} Install one, or point the "javalens.javaHome" setting at it.`,
      'Download JDK 25',
      'Open Settings',
      'Show Details',
    );
    if (pick === 'Download JDK 25') vscode.env.openExternal(vscode.Uri.parse(JDK_DOWNLOAD));
    if (pick === 'Open Settings') vscode.commands.executeCommand('workbench.action.openSettings', 'javalens.javaHome');
    if (pick === 'Show Details') output.show();
    return;
  }
  output.appendLine(String(e.message));
  const pick = await vscode.window.showErrorMessage('JavaLens could not start its server.', 'Show Details');
  if (pick) output.show();
}
