import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Editor from './Editor';
import MemoryView from './MemoryView';
import MemoryMap from './MemoryMap';
import AddressSpace from './AddressSpace';
import AlgoView from './AlgoView';
import { buildLayout } from './memoryLayout';
import CallTree from './CallTree';
import Growth from './Growth';
import CompareView from './CompareView';
import LogicView from './LogicView';
import ClassesView from './ClassesView';
import TablesView from './TablesView';
import Timeline from './Timeline';
import Splitter from './Splitter';
import {
  AArrowDown, AArrowUp, ArrowDownUp, Binary, Boxes, BookOpen, Bug, Check, ChevronDown, CircleAlert, CircleCheck, FlaskConical, Hash, Keyboard, Layers,
  LoaderCircle, Network, Moon, PanelLeftClose, PanelLeftOpen, Play, RectangleVertical, Scale, Share2, ChevronsDown, ChevronsUp, Sparkles, Sun, Table2, Terminal, ToggleLeft, TrendingUp, TriangleAlert,
} from 'lucide-react';
import { exceptionName, firstSeen, handlerKind, indexVariableNames, lineCounts, stepChanges, unwoundFrames } from './analysis';
import { defaultSample, samples } from './samples';
import { decodeShare, encodeShare } from './share';
import { gridIndexVars } from './grid';
import { LANGS, asLang, callText, forAnalysis, langFields, langOfPath, type Lang } from './lang';
import { fetchRun } from './trace';
import { findTests, hasMain, MAIN, pickTarget, targetFields, testKey, type RunTarget, type TestMethod } from './runTarget';
import type { ClassInfo, CodeClass, Diagnostic, EndReason, Project, RunResult, Step } from './types';

const END_MESSAGES: Record<EndReason, string | null> = {
  finished: null,
  timeout: 'Stopped at the time limit of a few seconds, so only the steps so far are shown. If the program should have finished by now, look for an infinite loop.',
  step_limit: 'Stopped after 10,000 steps. Showing the first steps only.',
  too_deep: 'Recursion went more than 150 calls deep. Is the base case missing?',
};

/**
 * VS Code mode (?host=vscode): the page runs inside the JavaLens VS Code extension's panel.
 * The program is edited in VS Code's own editor, so ours is hidden; the extension sends the code
 * in and we send the current line and compile errors back (see vscode/src/extension.ts).
 */
const params = new URLSearchParams(location.search);
const IN_VSCODE = params.get('host') === 'vscode';
const toHost = (msg: unknown) => {
  if (IN_VSCODE) window.parent.postMessage(msg, '*');
};

/** Request fields for the program's other files (the server's flat "file.N.path" / "file.N.code" format). */
export function projectFields(project: Project | null): Record<string, string> {
  if (!project) return {};
  const out: Record<string, string> = { mainPath: project.mainPath, fileCount: String(project.files.length) };
  project.files.forEach((f, i) => {
    out[`file.${i}.path`] = f.path;
    out[`file.${i}.code`] = f.code;
  });
  if (project.classpath?.length) out.classpath = project.classpath.join('\n');
  if (project.workDir) out.workDir = project.workDir;
  if (project.root) out.root = project.root;
  if (project.python) out.python = project.python;
  if (project.cxx) out.cxx = project.cxx;
  return out;
}
/** Tells the server which runs come from this page, so it can skip one that a newer one has replaced. */
const CLIENT = Math.random().toString(36).slice(2);
let runNumber = 0;

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

const STACKED_QUERY = '(max-width: 900px)';
const DEFAULT_CODE_SPLIT = 0.47;
const DEFAULT_OUTPUT_HEIGHT = 150;
const MIN_DIAGRAM = 120; // px the diagram always keeps
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Where an exception goes from here, in plain words (the banner under the tabs). */
function exceptionPath(step: Step, code: string): string {
  const name = exceptionName(step.exception);
  const input = name === 'EOFError' ? ' The program asked for more input than there is: type it in the Input box.' : '';
  const ended = step.stack.filter((f) => unwoundFrames(step).has(f.id)).reverse().map((f) => callText(f.method));
  const endsEarly = ended.length ? ` ${ended.join(', ')} ${ended.length === 1 ? 'ends' : 'end'} early, without returning.` : '';
  if (!step.caught) return `Nothing catches this ${name}, so the program stops here.${input}`;
  if (step.catchLine === undefined) return name === 'StopIteration' ? 'The loop or library code asking for the next item catches it: there are no more.' : `Library code catches it.`;
  const where = `line ${step.catchLine}${step.catchFile ? ` of ${baseName(step.catchFile)}` : ''}`;
  const catcher = step.stack.find((f) => f.id === step.catchFrame)?.method;
  const inMethod = catcher ? ` in ${callText(catcher)}` : '';
  if (!step.catchFile && handlerKind(code, step.catchLine) === 'finally')
    return `It jumps to the finally block at ${where}${inMethod}; after that block runs, the exception carries on.${endsEarly}`;
  return `Caught at ${where}${inMethod}.${endsEarly}`;
}

type Status = { kind: 'idle' | 'running' | 'ok' | 'compile' | 'error'; text: string };
type Tab = 'memory' | 'map' | 'space' | 'algo' | 'tree' | 'classes' | 'logic' | 'tables' | 'growth' | 'compare';
const TAB_LIST: [Tab, string, typeof Layers][] = [
  ['memory', 'Memory', Layers],
  ['map', 'Memory map', Binary],
  ['space', 'Memory layout', RectangleVertical],
  ['algo', 'Sort & Search', ArrowDownUp],
  ['tree', 'Call tree', Network],
  ['classes', 'Classes', Boxes],
  ['logic', 'Logic', ToggleLeft],
  ['tables', 'Tables', Table2],
  ['growth', 'Growth', TrendingUp],
  ['compare', 'Compare', Scale],
];
const TABS: Tab[] = TAB_LIST.map(([t]) => t);
/** Tabs that only make sense for some languages: the two memory models are the JVM's, and Tables reads SQLite (sqlite3). */
const ONLY: Partial<Record<Tab, Lang[]>> = { map: ['java'], space: ['java'], compare: ['java'], tables: ['python', 'cpp'] };
/** Tabs that make their own runs instead of showing the trace's steps. */
const OWN_RUN = new Set<Tab>(['growth', 'compare']);

function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem('javalens.' + key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown) {
  try {
    localStorage.setItem('javalens.' + key, JSON.stringify(value));
  } catch {
    /* storage unavailable: fine */
  }
}

/** Each language keeps its own program in the browser. */
const codeKey = (lang: Lang) => (lang === 'java' ? 'javalens.code' : 'javalens.code.' + lang);
function savedCode(lang: Lang): string {
  try {
    return localStorage.getItem(codeKey(lang)) || defaultSample(lang).code;
  } catch {
    return defaultSample(lang).code;
  }
}

export default function App() {
  const [lang, setLang] = useState<Lang>(() => (IN_VSCODE ? 'java' : asLang(load<string>('lang', 'java'))));
  const [code, setCode] = useState(() => (IN_VSCODE ? '' : savedCode(lang))); // VS Code sends the file
  const [stdin, setStdin] = useState('');
  const [project, setProject] = useState<Project | null>(null); // other files of the program (VS Code)
  const [chosenTarget, setChosenTarget] = useState<RunTarget | null>(null); // main or a test, as picked next to Run
  const [startAtCall, setStartAtCall] = useState<number | null>(null); // the Compare tab's "step through this call"
  const [showStdin, setShowStdin] = useState(false);
  const [live, setLive] = useState(true);
  const [steps, setSteps] = useState<Step[]>([]);
  const [classes, setClasses] = useState<ClassInfo[]>([]);
  const [codeSeg, setCodeSeg] = useState<CodeClass[]>([]);
  const [stdout, setStdout] = useState('');
  const [end, setEnd] = useState<EndReason>('finished');
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [status, setStatus] = useState<Status>({ kind: 'idle', text: '' });
  const [index, setIndexRaw] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(2);
  const [fontSize, setFontSize] = useState(() => load('fontSize', 16));
  const [pickedTab, setTab] = useState<Tab>(() => load('tab', 'memory'));
  const tabs = TAB_LIST.filter(([t]) => ONLY[t]?.includes(lang) ?? true);
  const tab: Tab = tabs.some(([t]) => t === pickedTab) ? pickedTab : 'memory';
  const [showCounts, setShowCounts] = useState(() => load('counts', false));
  const [showCode, setShowCode] = useState(!IN_VSCODE);
  // Panel sizes, remembered: code vs visualizer (fraction of the width, or height when stacked),
  // and the Output box (pixels, or closed).
  const [codeSplit, setCodeSplit] = useState(() => load('codeSplit', DEFAULT_CODE_SPLIT));
  const [outputHeight, setOutputHeight] = useState(() => load('outputHeight', DEFAULT_OUTPUT_HEIGHT));
  const [outputOpen, setOutputOpen] = useState(() => load('outputOpen', true));
  // The top folded into one slim bar, for small or zoomed-in screens.
  const [compactTop, setCompactTop] = useState(() => load('compactTop', false));
  const [stacked, setStacked] = useState(() => window.matchMedia?.(STACKED_QUERY).matches ?? false);
  // VS Code: the panel follows the active file, and each file keeps its own step and view tab.
  const positions = useRef(new Map<string, { step: number; tab: Tab }>());
  const fileId = useRef<string | null>(null);
  const targets = useRef(new Map<string, RunTarget | null>()); // each file's pick next to Run
  const chosenRef = useRef(chosenTarget); // for the message handler, which keeps the first render's state
  chosenRef.current = chosenTarget;
  const pendingStep = useRef<number | null>(null); // where the next run of a newly shown file starts
  const here = useRef({ step: 0, tab: 'memory' as Tab });
  const mainRef = useRef<HTMLElement>(null);
  const rightRef = useRef<HTMLElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  // The first visit follows the computer's light/dark setting; after that, the user's choice.
  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    params.get('theme') === 'light' ? 'light' : params.get('theme') === 'dark' ? 'dark' : load('theme', window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'),
  );
  const abortRef = useRef<AbortController | null>(null);
  const [appVersion, setAppVersion] = useState<{ version: string; latest: string | null; url: string | null; classMode?: boolean } | null>(null);
  const [shareNote, setShareNote] = useState<string | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null); // shown to copy by hand when the clipboard isn't available

  // Opened from a share link (#s=...), or one pasted into an open JavaLens tab: load its program,
  // input, tab and step, then tidy the address bar so a refresh keeps later edits.
  useEffect(() => {
    if (IN_VSCODE) return;
    const open = () =>
      decodeShare(location.hash).then((s) => {
        if (!s) return;
        setLang(asLang(s.lang));
        setCode(s.code);
        setStdin(s.stdin ?? '');
        if (s.stdin) setShowStdin(true);
        if (s.tab && (TABS as string[]).includes(s.tab)) setTab(s.tab as Tab);
        setPlaying(false);
        setIndexRaw(s.step ?? 0); // the run that follows keeps this step (it only clamps it)
        history.replaceState(null, '', location.pathname + location.search);
      });
    open();
    window.addEventListener('hashchange', open);
    return () => window.removeEventListener('hashchange', open);
  }, []);

  const share = async () => {
    const hash = await encodeShare({ code, stdin: stdin || undefined, tab, step: index || undefined, lang: lang === 'java' ? undefined : lang });
    const url = location.origin + location.pathname + location.search + hash;
    // The clipboard can be refused, or wait forever on a permission prompt: give it a moment, then
    // show the link ready to copy by hand.
    const copied = await Promise.race([
      navigator.clipboard?.writeText(url).then(() => true, () => false) ?? Promise.resolve(false),
      new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
    ]);
    if (copied) {
      setShareNote('Link copied');
      setTimeout(() => setShareNote(null), 2500);
    } else {
      setShareUrl(url);
    }
  };

  // Version + "update available" (the server asks GitHub Releases; see AppInfo.java).
  useEffect(() => {
    fetch('/version')
      .then((r) => (r.ok ? r.json() : null))
      .then(setAppVersion)
      .catch(() => {});
  }, []);

  // The class-mode sandbox runs only Java.
  useEffect(() => {
    if (appVersion?.classMode && lang !== 'java') switchLang('java');
  }, [appVersion, lang]);

  useEffect(() => save('fontSize', fontSize), [fontSize]);
  useEffect(() => save('tab', pickedTab), [pickedTab]);
  useEffect(() => {
    if (!IN_VSCODE) save('lang', lang);
  }, [lang]);
  useEffect(() => save('counts', showCounts), [showCounts]);
  useEffect(() => save('codeSplit', codeSplit), [codeSplit]);
  useEffect(() => save('outputHeight', outputHeight), [outputHeight]);
  useEffect(() => save('outputOpen', outputOpen), [outputOpen]);
  useEffect(() => save('compactTop', compactTop), [compactTop]);
  // Narrow windows (or a zoomed-in panel) put the code above the visualizer instead of beside it.
  useEffect(() => {
    const mq = window.matchMedia?.(STACKED_QUERY);
    if (!mq) return;
    const onChange = () => setStacked(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    save('theme', theme);
  }, [theme]);

  const setIndex = setIndexRaw;
  const jumpTo = setIndexRaw;

  const tests = useMemo(() => findTests(code, project, lang), [code, project, lang]);
  const target = useMemo(() => pickTarget(chosenTarget, code, tests, lang), [chosenTarget, code, tests, lang]);
  const testGroups = useMemo(() => {
    const byClass = new Map<string, TestMethod[]>();
    for (const t of tests) byClass.set(t.cls, [...(byClass.get(t.cls) ?? []), t]);
    return [...byClass];
  }, [tests]);

  const run = useCallback(async (source: string, input: string, proj: Project | null, tgt: RunTarget, language: Lang, fromCall: number | null = null) => {
    if (!source.trim()) return; // nothing to run yet (VS Code mode before the file arrives)
    abortRef.current?.abort(); // cancel an older run that is still in flight
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setStatus({ kind: 'running', text: 'running…' });
    try {
      const fields = { code: source, stdin: input, client: CLIENT, runNumber: String(++runNumber), ...langFields(language), ...projectFields(proj), ...targetFields(tgt), ...(fromCall ? { startAtCall: String(fromCall) } : {}) };
      const data: RunResult = await fetchRun(fields, ctrl.signal);
      if (data.ok) {
        setCodeSeg(data.code ?? []);
        setClasses(data.classes ?? []);
        setSteps(data.steps);
        setStdout(data.stdout);
        setEnd(data.end);
        setDiagnostics(data.diagnostics);
        // Keep the current position when re-running after an edit, so the view doesn't jump around.
        // A file just switched to in VS Code starts where it was left instead.
        const start = pendingStep.current;
        pendingStep.current = null;
        setIndexRaw((i) => Math.min(start ?? i, Math.max(0, data.steps.length - 1)));
        setStatus({ kind: 'ok', text: `${data.steps.length} steps · ${data.ms} ms` });
      } else if (data.error === 'compile') {
        // Keep showing the last good trace; just mark the errors in the editor.
        setDiagnostics(data.diagnostics);
        const n = data.diagnostics.filter((d) => d.severity === 'error').length;
        setStatus({ kind: 'compile', text: `${n} ${language === 'python' ? 'syntax' : 'compile'} error${n === 1 ? '' : 's'}` });
      } else {
        setStatus({ kind: 'error', text: data.message });
      }
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setStatus({ kind: 'error', text: IN_VSCODE ? 'Cannot reach the JavaLens server. Close this panel and run JavaLens: Visualize again.' : 'Cannot reach the server. Is it running? (./gradlew run)' });
    }
  }, []);

  // Remember the code so a page refresh mid-lecture doesn't lose it.
  useEffect(() => {
    if (IN_VSCODE) return; // the file lives in VS Code
    try {
      localStorage.setItem(codeKey(lang), code);
    } catch {
      /* storage unavailable: fine */
    }
  }, [code, lang]);

  // Live mode: re-run shortly after typing stops (a little later in class mode, where a whole class
  // shares the teacher's laptop).
  const liveDelay = appVersion?.classMode ? 1200 : 500;
  useEffect(() => {
    if (!live) return;
    const t = setTimeout(() => run(code, stdin, project, target, lang, startAtCall), liveDelay);
    return () => clearTimeout(t);
  }, [code, stdin, project, target, lang, startAtCall, live, run, liveDelay]);

  // Compare tab: run again, starting the step-by-step views at that compare call.
  const stepThrough = (n: number) => {
    setStartAtCall(n);
    pendingStep.current = 0;
    setPlaying(false);
    setTab('memory');
    if (!live) run(code, stdin, project, target, lang, n);
  };
  const pickTargetFromMenu = (t: RunTarget) => {
    setChosenTarget(t);
    setStartAtCall(null);
  };

  const loadSample = (name: string) => {
    const s = samples[lang].find((x) => x.name === name);
    if (s) show(s.code, lang);
  };
  const switchLang = (to: Lang) => {
    if (to !== lang) show(savedCode(to), to);
  };
  const show = (source: string, language: Lang) => {
    setLang(language);
    setSteps([]);
    setDiagnostics([]);
    setCode(source);
    jumpTo(0);
    setPlaying(false);
    setProject(null);
    setChosenTarget(null);
    setStartAtCall(null);
    if (!live) run(source, stdin, null, MAIN, language);
  };

  // Click a line number: jump to the next time that line runs (wrapping around to the start).
  const jumpToLine = (line: number) => {
    const find = (from: number, to: number) => {
      for (let i = from; i < to; i++) if (steps[i].line === line && steps[i].kind === 'line') return i;
      return -1;
    };
    let i = find(index + 1, steps.length);
    if (i < 0) i = find(0, index + 1);
    if (i >= 0) {
      setPlaying(false);
      jumpTo(i);
    }
  };

  // ---- VS Code mode: code and theme come in; the current line and compile errors go out.
  useEffect(() => {
    if (!IN_VSCODE) return;
    const onMessage = (e: MessageEvent) => {
      if (e.source !== window.parent) return;
      const msg = e.data as { type?: string; id?: string; code?: string; theme?: string } & Partial<Project>;
      if (msg.type === 'code' && typeof msg.code === 'string') {
        if (msg.id && msg.id !== fileId.current) {
          // Another file: remember where this one was, and go back to where that one was (or its start).
          if (fileId.current) positions.current.set(fileId.current, { ...here.current });
          if (fileId.current) targets.current.set(fileId.current, chosenRef.current);
          setChosenTarget(targets.current.get(msg.id) ?? null);
          setStartAtCall(null);
          const saved = positions.current.get(msg.id);
          pendingStep.current = saved?.step ?? 0;
          if (saved) setTab(saved.tab);
          setPlaying(false);
          fileId.current = msg.id;
        }
        setCode(msg.code);
        setLang(langOfPath(msg.mainPath));
        setProject(
          msg.mainPath
            ? { mainPath: msg.mainPath, files: msg.files ?? [], classpath: msg.classpath ?? [], workDir: msg.workDir ?? null, root: msg.root ?? null, python: msg.python ?? null, cxx: msg.cxx ?? null }
            : null,
        );
      }
      if (msg.type === 'theme' && (msg.theme === 'dark' || msg.theme === 'light')) setTheme(msg.theme);
    };
    window.addEventListener('message', onMessage);
    toHost({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, []);
  const currentLine = steps[index]?.line ?? null;
  const currentKind = steps[index]?.kind ?? null;
  const currentFile = steps[index]?.file ?? null;
  useEffect(
    () => toHost({ type: 'line', line: currentLine, kind: currentKind, file: currentFile }),
    [currentLine, currentKind, currentFile],
  );
  useEffect(() => toHost({ type: 'diagnostics', diagnostics }), [diagnostics]);
  // Read by the message handler above, which is set up once.
  useEffect(() => {
    here.current = { step: index, tab };
  }, [index, tab]);
  const analysisCode = useMemo(() => forAnalysis(code, lang), [code, lang]);

  const indexNames = useMemo(() => indexVariableNames(analysisCode), [analysisCode]);
  const gridVars = useMemo(() => gridIndexVars([analysisCode, ...(project?.files.map((f) => forAnalysis(f.code, lang)) ?? [])].join('\n')), [analysisCode, project, lang]);
  const layout = useMemo(() => buildLayout(lang === 'java' ? steps : [], codeSeg), [steps, codeSeg, lang]);
  const counts = useMemo(() => (showCounts ? lineCounts(steps, index) : null), [showCounts, steps, index]);
  const step = steps[index];
  const born = useMemo(() => firstSeen(steps), [steps]);
  const changes = useMemo(() => stepChanges(steps[index - 1], steps[index], (id) => born.get(id) === index), [steps, index, born]);
  const atEnd = index === steps.length - 1;
  // The last step also shows what comes after it: "Test passed", or an uncaught exception's message.
  const output = !step ? '' : atEnd ? stdout : stdout.slice(0, step.out);

  const stdinPanel = (
    <div className="stdin">
      <div className="panel-title">
        <Keyboard size={13} /> Program input <span className="muted">(what the user would type)</span>
      </div>
      <textarea value={stdin} onChange={(e) => setStdin(e.target.value)} placeholder="e.g. 5" spellCheck={false} />
    </div>
  );

  const StatusIcon = status.kind === 'running' ? LoaderCircle : status.kind === 'ok' ? CircleCheck : status.kind === 'idle' ? null : CircleAlert;

  return (
    <div className="app" style={{ ['--fs' as string]: `${fontSize}px` }}>
      <header className={compactTop ? 'hidden' : undefined}>
        <div className="brand" title={appVersion ? `JavaLens ${appVersion.version}` : 'JavaLens'}>
          <span className="logo-mark" aria-hidden>
            <Layers size={16} strokeWidth={2.4} />
          </span>
          Java<span>Lens</span>
        </div>

        {!IN_VSCODE && !appVersion?.classMode && (
          <label className="select-wrap" title="The language of the program">
            <select value={lang} onChange={(e) => switchLang(e.target.value as Lang)} aria-label="Language">
              {LANGS.map(([l, name]) => <option key={l} value={l}>{name}</option>)}
            </select>
            <ChevronDown size={14} className="select-caret" />
          </label>
        )}
        {!IN_VSCODE && (
        <label className="select-wrap" title="Load an example program">
          <BookOpen size={15} />
          <select onChange={(e) => loadSample(e.target.value)} value="">
            <option value="" disabled>
              Examples
            </option>
            {samples[lang].map((s) => (
              <option key={s.name} value={s.name}>{s.name}</option>
            ))}
          </select>
          <ChevronDown size={14} className="select-caret" />
        </label>
        )}

        <div className="group">
          <button className="btn primary" onClick={() => run(code, stdin, project, target, lang, startAtCall)} title="Run the program now">
            <Play size={15} fill="currentColor" /> Run
          </button>
          {tests.length > 0 && (
            <label className="select-wrap" title="What to run: the program's main, or one test (the setup before it isn't shown)">
              <FlaskConical size={15} />
              <select value={target} onChange={(e) => pickTargetFromMenu(e.target.value)} aria-label="What to run">
                {hasMain(code, lang) && <option value={MAIN}>{lang === 'python' ? 'the program' : 'main()'}</option>}
                {testGroups.map(([cls, list]) => (
                  <optgroup key={cls} label={cls ? cls.slice(cls.lastIndexOf('.') + 1) : lang === 'cpp' ? 'Test cases' : 'Test functions'}>
                    {list.map((t) => (
                      <option key={testKey(t)} value={testKey(t)}>{t.method}{/^\w+$/.test(t.method) && lang !== 'cpp' ? '()' : ''}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <ChevronDown size={14} className="select-caret" />
            </label>
          )}
          {startAtCall !== null && (
            <button className="on" onClick={() => setStartAtCall(null)} title="Start from the beginning again">
              from compare call #{startAtCall.toLocaleString()} ✕
            </button>
          )}
          <label className="switch" title="Re-run automatically as you type">
            <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
            <span className="switch-track" aria-hidden>
              <span className="switch-thumb" />
            </span>
            Live
          </label>
          {!IN_VSCODE && (
            <button
              onClick={share}
              className={shareNote ? 'on' : ''}
              title="Copy a link that reopens this program, its input, this tab and this step"
            >
              {shareNote ? <Check size={15} /> : <Share2 size={15} />} <span className="lbl">{shareNote ?? 'Share'}</span>
            </button>
          )}
          {shareUrl && (
            <input
              className="share-url"
              readOnly
              autoFocus
              value={shareUrl}
              aria-label="Share link: copy it with Ctrl+C"
              title="Copy this link (Ctrl+C / ⌘C). Click elsewhere to close."
              onFocus={(e) => e.target.select()}
              onBlur={() => setShareUrl(null)}
              onKeyDown={(e) => e.key === 'Escape' && e.currentTarget.blur()}
            />
          )}
        </div>

        <div className="spacer" />

        <div className="segmented" role="group" aria-label="Tools">
          <button onClick={() => setShowStdin(!showStdin)} className={showStdin ? 'on' : ''} title="What the program reads as typed input">
            <Keyboard size={15} /> <span className="lbl">Input</span>
          </button>
          <button onClick={() => setShowCounts(!showCounts)} className={showCounts ? 'on' : ''} title="Show how many times each line has run">
            <Hash size={15} /> <span className="lbl">Counts</span>
          </button>
        </div>

        <div className="segmented" role="group" aria-label="Layout">
          {!IN_VSCODE && (
            <button onClick={() => setShowCode(!showCode)} className={!showCode ? 'on' : ''} title={showCode ? 'Hide the code to give the diagram the whole screen' : 'Show the code'}>
              {showCode ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />} <span className="lbl">Code</span>
            </button>
          )}
          <button onClick={() => setFontSize((f) => Math.max(12, f - 2))} title="Smaller text">
            <AArrowDown size={16} />
          </button>
          <button onClick={() => setFontSize((f) => Math.min(32, f + 2))} title="Bigger text">
            <AArrowUp size={16} />
          </button>
          <button
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            aria-label="Toggle light / dark theme"
          >
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>

        {!IN_VSCODE && appVersion?.latest && appVersion.url && (
          <a className="update-chip" href={appVersion.url} target="_blank" rel="noreferrer" title="Download the new version">
            <Sparkles size={14} /> Update {appVersion.latest}
          </a>
        )}

        {status.kind !== 'idle' && (
          <div className={`status ${status.kind}`} title={status.text}>
            {StatusIcon && <StatusIcon size={14} className={status.kind === 'running' ? 'spin' : undefined} />}
            <span>{status.text}</span>
          </div>
        )}
      </header>

      <main
        ref={mainRef}
        className={showCode ? (stacked ? 'stacked' : '') : 'no-code'}
        style={
          showCode
            ? { [stacked ? 'gridTemplateRows' : 'gridTemplateColumns']: `minmax(0, ${codeSplit}fr) 12px minmax(0, ${1 - codeSplit}fr)` }
            : undefined
        }
      >
        {showCode && (
          <section className="left card">
            <div className="editor-wrap">
              <Editor
                code={code}
                onChange={setCode}
                step={step}
                diagnostics={diagnostics}
                fontSize={fontSize}
                counts={counts}
                onLineClick={jumpToLine}
                theme={theme}
                lang={lang}
              />
            </div>
            {showStdin && stdinPanel}
          </section>
        )}
        {showCode && (
          <Splitter
            direction={stacked ? 'rows' : 'columns'}
            label={stacked ? 'Code and visualizer heights' : 'Code and visualizer widths'}
            value={codeSplit}
            reset={DEFAULT_CODE_SPLIT}
            onChange={setCodeSplit}
            fromDrag={(start, d) => {
              const size = stacked ? mainRef.current?.clientHeight : mainRef.current?.clientWidth;
              return clamp(start + d / (size || 1), 0.2, 0.8);
            }}
          />
        )}

        <section className="right card" ref={rightRef}>
          <Timeline
            steps={steps}
            index={index}
            setIndex={setIndex}
            playing={playing}
            setPlaying={setPlaying}
            speed={speed}
            setSpeed={setSpeed}
            compact={compactTop}
            extra={
              compactTop && (
                <div className="compact-extra">
                  {!live && (
                    <button onClick={() => run(code, stdin, project, target, lang, startAtCall)} title="Run the program now" aria-label="Run">
                      <Play size={14} fill="currentColor" />
                    </button>
                  )}
                  <select value={tab} onChange={(e) => setTab(e.target.value as Tab)} aria-label="View" title="View">
                    {tabs.map(([t, label]) => (
                      <option key={t} value={t}>{label}</option>
                    ))}
                  </select>
                  {StatusIcon && (
                    <span className={`status-icon ${status.kind}`} title={status.text}>
                      <StatusIcon size={15} className={status.kind === 'running' ? 'spin' : undefined} />
                    </span>
                  )}
                  <button onClick={() => setCompactTop(false)} title="Show the full top bar again" aria-label="Expand the top bar">
                    <ChevronsDown size={15} />
                  </button>
                </div>
              )
            }
          />
          {!compactTop && !OWN_RUN.has(tab) && step && (
            <div className="changes" aria-live="polite" title="What the last step changed">
              <span className="changes-label">{index === 0 ? 'start' : 'changed'}</span>
              {index === 0 ? (
                <span className="muted">{callText(step.stack[step.stack.length - 1]?.method ?? 'main')} is about to run</span>
              ) : changes.length ? (
                changes.map((c, i) => (
                  <span className="change" key={i}>
                    {c}
                  </span>
                ))
              ) : (
                <span className="muted">nothing (a condition or jump)</span>
              )}
            </div>
          )}
          <nav className={'tabs' + (compactTop ? ' hidden' : '')} role="tablist">
            {tabs.map(([t, label, Icon]) => (
              <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'tab active' : 'tab'} onClick={() => setTab(t)}>
                <Icon size={15} /> {label}
              </button>
            ))}
            {!showCode && step && (
              <span className="tab-line">
                {step.file && <b>{baseName(step.file)} · </b>}line {step.line}
              </span>
            )}
            <button
              className="tab-collapse"
              onClick={() => setCompactTop(true)}
              title="Fold the top into one slim bar (more room for the diagram)"
              aria-label="Collapse the top bar"
            >
              <ChevronsUp size={15} />
            </button>
          </nav>
          {!OWN_RUN.has(tab) && step?.exception && (
            <div className={'banner ' + (step.caught ? 'catch' : 'error')}>
              <Bug size={16} />
              <span>
                <b>{step.exception}</b>
                <br />
                {exceptionPath(step, code)}
              </span>
            </div>
          )}
          {!OWN_RUN.has(tab) && atEnd && END_MESSAGES[end] && (
            <div className="banner warn">
              <TriangleAlert size={16} /> {END_MESSAGES[end]}
            </div>
          )}

          <div className="view-scroll" ref={viewRef}>
            {tab === 'memory' && <MemoryView step={step} prev={steps[index - 1]} indexNames={indexNames} steps={steps} index={index} gridVars={gridVars} showStatics={lang !== 'java'} showPlaces={lang === 'cpp'} />}
            {tab === 'map' && <MemoryMap step={step} prev={steps[index - 1]} layout={layout} />}
            {tab === 'algo' && <AlgoView steps={steps} index={index} code={code} project={project} stdin={stdin} samples={samples[lang]} lang={lang} />}
            {tab === 'space' && <AddressSpace steps={steps} step={step} prev={steps[index - 1]} index={index} layout={layout} />}
            {tab === 'tree' && <CallTree steps={steps} index={index} onPick={jumpTo} fontSize={fontSize} />}
            {tab === 'classes' && <ClassesView lang={lang} classes={classes} steps={steps} index={index} />}
            {tab === 'logic' && <LogicView code={code} project={project} lang={lang} steps={steps} index={index} />}
            {tab === 'tables' && <TablesView step={step} prev={steps[index - 1]} />}
            {tab === 'growth' && <Growth code={code} stdin={stdin} lang={lang} extra={{ ...langFields(lang), ...projectFields(project), ...targetFields(target) }} />}
            {tab === 'compare' && (
              <CompareView code={code} stdin={stdin} extra={{ ...projectFields(project), ...targetFields(target) }} onStepThrough={stepThrough} />
            )}
          </div>
          {!showCode && showStdin && stdinPanel}
          {!OWN_RUN.has(tab) && (
            <>
              {outputOpen && (
                <Splitter
                  direction="rows"
                  label="Output height"
                  value={outputHeight}
                  reset={DEFAULT_OUTPUT_HEIGHT}
                  onChange={setOutputHeight}
                  fromDrag={(start, d) => {
                    // dragging up makes Output taller; the diagram keeps at least MIN_DIAGRAM, and on a
                    // small panel Output stays within the same cap as its CSS (styles.css .output)
                    const card = rightRef.current?.getBoundingClientRect();
                    const view = viewRef.current?.getBoundingClientRect();
                    const max = card && view
                      ? Math.min(card.bottom - view.top - MIN_DIAGRAM, Math.max(0.35 * card.height, card.height - 360))
                      : 600;
                    return Math.round(clamp(start - d, 56, Math.max(56, max)));
                  }}
                />
              )}
              <div
                className={'output' + (outputOpen ? '' : ' closed')}
                style={outputOpen ? { ['--out-h' as string]: `${outputHeight}px` } : undefined}
              >
                <button
                  className="panel-title output-toggle"
                  onClick={() => setOutputOpen(!outputOpen)}
                  aria-expanded={outputOpen}
                  title={outputOpen ? 'Hide the output' : 'Show the output'}
                >
                  <Terminal size={13} /> Output
                  {!outputOpen && output && <span className="muted">({output.split('\n').filter(Boolean).length} lines)</span>}
                  <ChevronDown size={13} className={'chev' + (outputOpen ? '' : ' closed')} />
                </button>
                {outputOpen && <pre>{output || <span className="muted">nothing printed yet</span>}</pre>}
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
