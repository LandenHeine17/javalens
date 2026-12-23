"""
Runs a Python program and records a snapshot of its stack, objects and output before every line, in the
same trace format the Java tracer writes (see Tracer.java and web/src/types.ts), so every view works.

Started by PythonRunner.java:  python pytrace.py request.json result.json
Uses only the standard library, and runs on Python 3.8 and newer.

The program runs in this process under sys.settrace. Its files come from the request (so unsaved edits
count), through an import hook; nothing is written into the student's folder.
"""
import ast
import atexit
import collections
import dis
import enum
import gc
import importlib.abc
import importlib.machinery
import importlib.util
import inspect
import io
import itertools
import json
import linecache
import os
import re
import signal
import sys
import threading
import time
import traceback
import types
import warnings
import weakref

MAX_STEPS = 10_000
TIMEOUT = 3.0
COUNT_MAX_STEPS = 2_000_000
COUNT_TIMEOUT = 4.0
MAX_OBJECTS = 150
MAX_ITEMS = 100
MAX_FRAMES = 60
MAX_DEPTH = 150  # deeper than this = probably a missing base case
MAX_OUTPUT = 100_000
MAX_TEXT = 200  # characters of a string shown
MAX_ROWS = 50  # rows of a database table shown
MEMORY_LIMIT = 1 << 30  # a runaway list gets a MemoryError instead of freezing the computer

NOTHING = object()  # "no return value", since None is one
MAIN_LABEL = 'main program'  # the module's own top-level code
quote = json.encoder.encode_basestring_ascii


# ------------------------------------------------------------------ output and files

class Output(io.TextIOBase):
    """Collects what the program prints (stdout and stderr together, in order)."""
    encoding = 'utf-8'
    errors = 'replace'

    def __init__(self):
        self.parts = []
        self.chars = 0
        self.units = 0  # length as the web page counts it (UTF-16 units)
        self.muted = False  # while the tracer itself has to run some of the student's code
        self.buffer = self.Bytes(self)

    class Bytes(io.RawIOBase):
        """sys.stdout.buffer, for programs that write bytes."""
        def __init__(self, out):
            self.out = out

        def writable(self):
            return True

        def write(self, data):
            self.out.write(bytes(data).decode('utf-8', 'replace'))
            return len(data)

    def writable(self):
        return True

    def reconfigure(self, **_):
        pass  # sys.stdout.reconfigure(encoding='utf-8'), common in scripts written on Windows

    def write(self, s):
        if not isinstance(s, str):
            raise TypeError('write() argument must be str, not ' + type(s).__name__)
        if self.muted:
            return len(s)
        room = MAX_OUTPUT - self.chars
        if room > 0:
            kept = s[:room]
            self.parts.append(kept)
            self.chars += len(kept)
            self.units += len(kept) if kept.isascii() else len(kept.encode('utf-16-le', 'surrogatepass')) // 2
        return len(s)

    def text(self):
        return ''.join(self.parts)


class Source:
    """One of the program's files, and what its syntax tree says about its lines."""

    def __init__(self, rel, filename, code):
        self.rel = rel
        self.filename = filename
        self.code = code
        self.tree = None
        self.quiet = set()  # top-level lines not worth a step: def, class, import, docstring
        self.hidden = {}  # names those lines define -> what they were first seen holding
        self.stars = []  # (level, module) of each "from module import *"
        self.handlers = {}  # line of an except -> its handler
        self.finallys = set()  # first line of each finally block
        self.withs = set()  # lines of with statements

    def compile(self):
        self.tree = ast.parse(self.code, self.filename)
        self.scan()
        return compile(self.tree, self.filename, 'exec', dont_inherit=True)

    def scan(self):
        for i, node in enumerate(self.tree.body):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                first = min([node.lineno] + [d.lineno for d in node.decorator_list])
                self.quiet.update(range(first, max(node.lineno + 1, node.body[0].lineno)))
                self.hidden[node.name] = NOTHING
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                self.quiet.update(range(node.lineno, node.end_lineno + 1))
                if node.names[0].name == '*':
                    self.stars.append((node.level, node.module or ''))
                self.hidden.update(((a.asname or a.name).split('.')[0], NOTHING) for a in node.names)
            elif i == 0 and isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
                self.quiet.update(range(node.lineno, node.end_lineno + 1))
        for node in ast.walk(self.tree):
            if isinstance(node, ast.ExceptHandler):
                self.handlers[node.lineno] = node
            elif isinstance(node, (ast.With, ast.AsyncWith)):
                self.withs.add(node.lineno)
            elif getattr(node, 'finalbody', None):
                self.finallys.add(node.finalbody[0].lineno)

    def hides(self, name, value, module):
        """Is this top-level name just a def, class or import, and not a variable (or not one yet)?"""
        if issubclass(type(value), types.ModuleType):
            return True
        if name in self.hidden:
            if self.hidden[name] is NOTHING:
                self.hidden[name] = value
            return self.hidden[name] is value  # not after "area = area(3, 4)"
        for level, star in self.stars:
            try:
                full = importlib.util.resolve_name('.' * level + star, module.get('__package__'))
                if vars(sys.modules[full]).get(name, NOTHING) is value:
                    return True
            except (ImportError, KeyError, ValueError):
                pass  # not imported yet
        return False


class Program(importlib.abc.MetaPathFinder):
    """The program's files, importable as if they were on disk."""

    def __init__(self, req):
        self.main = req.get('mainPath') or 'main.py'
        self.root = req.get('root') or ''  # the real folder, so __file__ is right; '' for a lone program
        self.sources = {}  # path relative to the root -> Source
        self.by_filename = {}
        self.modules = {'__main__'}  # names of the student's modules
        self.add(self.main, req.get('code', ''))
        for i in range(int(req.get('fileCount', 0))):
            path, code = req.get('file.%d.path' % i), req.get('file.%d.code' % i)
            if path and code is not None and path not in self.sources:
                self.add(path, code)
        self.folders = {''}
        for path in self.sources:
            while '/' in path:
                path = path.rsplit('/', 1)[0]
                self.folders.add(path)
        self.search = []

    def add(self, rel, code):
        filename = os.path.join(self.root, *rel.split('/'))
        self.sources[rel] = self.by_filename[filename] = Source(rel, filename, code)
        lines = [l + '\n' for l in code.split('\n')]
        linecache.cache[filename] = (len(code), None, lines, filename)  # for tracebacks

    def use(self, start):
        """Imports look beside the file being run first, then in the project's folder and its src/."""
        for folder in (start.rpartition('/')[0], '', 'src'):
            if folder in self.folders and folder not in self.search:
                self.search.append(folder)
        real = [os.path.join(self.root, *f.split('/')) if f else self.root for f in self.search]
        sys.path[:0] = [p for p in real if p]
        sys.meta_path.insert(0, self)
        # The student's random.py or queue.py wins over a standard module this tracer already loaded.
        for rel in self.sources:
            name = rel.rpartition('/')[2][:-3]
            if rel.rpartition('/')[0] in self.search and name not in sys.builtin_module_names and name != '__main__':
                sys.modules.pop(name, None)

    def find_spec(self, fullname, path=None, target=None):
        tail = fullname.replace('.', '/')
        for folder in self.search:
            base = folder + '/' + tail if folder else tail
            for rel, package in ((base + '/__init__.py', True), (base + '.py', False)):
                if rel in self.sources:
                    src = self.sources[rel]
                    self.modules.add(fullname)
                    spec = importlib.util.spec_from_file_location(
                        fullname, src.filename or None, loader=Loader(src),
                        submodule_search_locations=[os.path.dirname(src.filename)] if package else None)
                    return spec
            if base in self.folders:  # a folder of modules without an __init__.py
                spec = importlib.machinery.ModuleSpec(fullname, None, is_package=True)
                spec.submodule_search_locations = [os.path.join(self.root, *base.split('/'))]
                return spec
        return None


class Loader(importlib.abc.Loader):
    def __init__(self, source):
        self.source = source

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        exec(self.source.compile(), module.__dict__)

    def get_source(self, fullname):
        return self.source.code


# ------------------------------------------------------------------ the tracer

OPNAMES = dis.opname
# Where a loop, "yield from" or "await" finds out that there is nothing left.
ENDS_QUIETLY = ('FOR_ITER', 'SEND', 'YIELD_FROM', 'END_ASYNC_FOR')
NONE = '{"k":"p","v":"None"}'
SCALARS = (bool, int, float, complex, str, type(None))
AS_TEXT = {'decimal', 'fractions', 'datetime', 'pathlib', 'pathlib._local', 'uuid', '_decimal', '_datetime'}
CLASS_ATTRIBUTE_NOISE = (types.FunctionType, staticmethod, classmethod, property, type,
                         types.MemberDescriptorType, types.GetSetDescriptorType, types.BuiltinFunctionType)

UNITTEST_ATTRIBUTES = ('_classSetupFailed', '_class_cleanups', 'tearDown_exceptions')


def plain(text):
    return '{"k":"p","v":' + quote(text) + '}'


def number_text(v):
    if isinstance(v, int) and v.bit_length() > 200:
        if v.bit_length() > 10_000:
            return 'an int of about %d digits' % (v.bit_length() * 0.30103)
        return int.__repr__(v)[:40] + '…'
    if isinstance(v, bool):
        return 'True' if v else 'False'
    for t in (int, float, complex):
        if isinstance(v, t):
            return t.__repr__(v)


def shorten(text, limit=MAX_TEXT):
    return text if len(text) <= limit else text[:limit - 1] + '…'


def describe_database(ask, value, known_as=None):
    """An SQLite database's tables as JSON. `ask` runs a query, `value` describes one cell (the C++ tracer uses this too)."""
    name = lambda s: '"' + s.replace('"', '""') + '"'
    file = next((row[2] for row in ask('PRAGMA database_list') if row[1] == 'main'), '')
    tables = []
    for (table,) in ask("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid")[:30]:
        refs = {row[3]: '%s.%s' % (row[2], row[4] or 'id') for row in ask('PRAGMA foreign_key_list(%s)' % name(table))}
        columns = ask('PRAGMA table_info(%s)' % name(table))
        cols = ['{"name":%s,"type":%s%s%s}' % (quote(c[1]), quote(c[2]), ',"pk":true' if c[5] else '',
                                               ',"ref":' + quote(refs[c[1]]) if c[1] in refs else '')
                for c in columns]
        # +"col" is the stored value: "col" alone could go through the program's own converters
        rows = ask('SELECT %s FROM %s LIMIT %d' % (', '.join('+%s AS "c"' % name(c[1]) for c in columns), name(table), MAX_ROWS))
        count = ask('SELECT COUNT(*) FROM %s' % name(table))[0][0]
        cell = lambda v: '{"k":"null"}' if v is None else value(v)
        tables.append('{"name":%s,"cols":[%s],"count":%d,"rows":[%s]}' % (
            quote(table), ','.join(cols), count, ','.join('[' + ','.join(map(cell, r)) + ']' for r in rows)))
    return '{"name":%s,"tables":[%s]}' % (quote(known_as or os.path.basename(file) or 'in memory'), ','.join(tables))


class Tracer:
    def __init__(self, program, out, count_only, on_stop):
        self.program = program
        self.out = out
        self.count_only = count_only
        self.on_stop = on_stop
        self.end = 'finished'
        self.counted = 0
        self.steps = []
        self.deadline = float('inf')

        self.recording = False
        self.start_code = None  # recording starts when this code object is called
        self.ids = {}  # frame -> id, for the calls that are running (or generators that are paused)
        self.next_id = 1
        self.resumed = set()  # ids of generators that have carried on after a yield
        # id(obj) -> [our id, obj, weak reference]. Objects are never kept alive longer than the program
        # does: files must close and __del__ must run when they would without us. Lists and dicts can't
        # have weak references, so those are held (obj) until nothing else holds them: see let_go().
        self.object_ids = {}
        self.held = {}  # the entries that hold their object
        self.next_object = 1
        probe = [0, []]
        self.only_us = sys.getrefcount(probe[1])  # the count when nothing else refers to an object
        self.classes = {}  # the student's classes seen so far, in order
        self.hidden_fields = set()  # what unittest itself keeps in a test object
        self.queue = []

        # The exception on its way up: which step showed it, until we see where it lands.
        self.pending = None  # index of that step
        self.pending_frames = set()
        self.unwinding = False
        self.ignored = False
        self.exception = None  # (type, text, id) of the last one
        self.raised = {}  # call id -> the last exception seen in that call
        self.closing = set()  # generators being closed early

        self.prev_frames = {}
        self.prev_heap = {}
        self.prev_statics = ''
        self.prev_dbs = ''
        self.connections = {}  # our id -> [entry, key, json]

    # -------------------------------------------------------------- events

    def start(self, seconds):
        self.deadline = time.monotonic() + seconds

    def stop(self, reason):
        self.end = reason
        self.on_stop()

    def on_call(self, frame, event, arg):
        if time.monotonic() > self.deadline:
            self.stop('timeout')
        code = frame.f_code
        if code.co_filename not in self.program.by_filename:
            return None
        is_module = code.co_name == '<module>'
        if not is_module and not code.co_flags & inspect.CO_OPTIMIZED:
            return None  # a class body
        if code.co_name == '__annotate__' or code.co_name.startswith('<generic parameters'):
            return None  # helpers Python makes for type hints
        if not self.recording:
            if code is not self.start_code:
                return None
            self.recording = True
            self.find_classes()
        if self.count_only:
            return self.on_count
        if frame in self.ids:
            self.resumed.add(self.ids[frame])
        else:
            self.ids[frame] = self.next_id
            self.next_id += 1
        return self.on_event

    def on_count(self, frame, event, arg):
        if event == 'line':
            self.counted += 1
            if self.counted >= COUNT_MAX_STEPS:
                self.stop('step_limit')
            if self.counted & 255 == 0 and time.monotonic() > self.deadline:
                self.stop('timeout')
        elif event == 'return' and frame.f_code is self.start_code:
            self.recording = False
        return self.on_count

    def on_event(self, frame, event, arg):
        if frame not in self.ids:
            return None
        if time.monotonic() > self.deadline:
            self.stop('timeout')
        before = self.prev_frames, self.prev_heap, self.prev_statics, self.prev_dbs
        steps = len(self.steps)
        try:
            if event == 'line':
                self.on_line(frame)
            elif event == 'exception':
                self.on_exception(frame, arg)
            elif event == 'return':
                self.on_return(frame, arg)
        except Exception:  # never the student's problem: leave this step out and carry on
            self.out.muted = False
            if len(self.steps) == steps:
                self.prev_frames, self.prev_heap, self.prev_statics, self.prev_dbs = before
            if event == 'return' and frame in self.ids and not self.pauses(frame):
                self.forget(frame)
        return self.on_event

    @staticmethod
    def last_op(frame):
        return OPNAMES[frame.f_code.co_code[frame.f_lasti]] if frame.f_lasti >= 0 else ''

    def pauses(self, frame):
        op = self.last_op(frame)
        return op.startswith('YIELD') or op == 'RESUME'

    def forget(self, frame):
        """This call is over."""
        self.raised.pop(self.ids.pop(frame), None)
        if frame.f_code is self.start_code:
            self.recording = False

    def on_line(self, frame):
        source = self.program.by_filename[frame.f_code.co_filename]
        line = frame.f_lineno
        self.unwinding = self.ignored = False
        if self.pending is not None and self.ids[frame] in self.pending_frames:
            if line in source.withs:
                return  # the with block cleans up; where the exception goes isn't known yet
            if line in source.handlers:
                if not self.handles(source.handlers[line], frame):
                    return  # this except is for something else
                self.landed(frame, line)
            elif line in source.finallys:
                self.landed(frame, line)
            else:
                self.landed(None, None)
        if frame.f_code.co_name == '<module>' and line in source.quiet:
            return
        self.snapshot(frame, 'line')

    def handles(self, handler, frame):
        if handler.type is None:
            return True
        self.out.muted = True
        try:
            wanted = eval(compile(ast.Expression(handler.type), '<except>', 'eval'), frame.f_globals, dict(frame.f_locals))
            return issubclass(self.raised.get(self.ids[frame], self.exception)[0], wanted)
        except Exception:
            return False
        finally:
            self.out.muted = False

    def landed(self, frame, line):
        """We now know where the pending exception goes: complete the step that showed it."""
        extra = ',"caught":true'
        if frame is not None:
            extra += ',"catchLine":%d' % line + self.file_field(frame, 'catchFile') + ',"catchFrame":%d' % self.ids[frame]
        self.steps[self.pending] += extra
        self.pending = None

    def on_exception(self, frame, arg):
        kind, value = arg[0], arg[1]
        if self.unwinding and self.exception and self.exception[2] == id(value):
            self.raised[self.ids[frame]] = self.exception
            return  # the same exception, passing through the caller
        if kind is GeneratorExit:
            self.closing.add(frame)
            return
        if kind is SystemExit or (kind in (StopIteration, StopAsyncIteration) and self.last_op(frame).startswith(ENDS_QUIETLY)):
            self.ignored = True  # sys.exit(), or a for loop reaching the end: not an error
            return
        self.out.muted = True
        try:
            text = str(value)
        except Exception:
            text = ''
        finally:
            self.out.muted = False
        self.exception = (kind, kind.__name__ + (': ' + shorten(text, 500) if text else ''), id(value))
        self.raised[self.ids[frame]] = self.exception
        if not self.unwinding:
            self.throw(frame, self.exception)

    def throw(self, frame, exception):
        self.snapshot(frame, 'exception', exception=exception[1])
        self.pending = len(self.steps) - 1
        self.pending_frames = set(self.ids.values())

    def on_return(self, frame, value):
        code = frame.f_code
        op = self.last_op(frame)
        if frame in self.closing:
            self.closing.discard(frame)
        elif op.startswith('RETURN'):
            if self.pending is not None and self.ids[frame] in self.pending_frames:
                self.landed(None, None)  # a for loop's last StopIteration, say
            if code.co_name != '<module>':
                self.snapshot(frame, 'return', value=value)
            elif code is self.start_code:
                self.snapshot(frame, 'return')
            else:
                self.find_classes()
        elif self.pauses(frame):
            if not code.co_flags & inspect.CO_COROUTINE:
                self.snapshot(frame, 'return', value=value, yields=True)
            return  # paused, not finished: it keeps its id
        else:  # an exception ends this call
            exception = self.raised.get(self.ids[frame], self.exception)
            if self.pending is None and not self.ignored and not self.unwinding and exception:
                self.exception = exception  # not one that was caught in the meantime
                self.throw(frame, exception)  # it carries on after a finally block, or a bare raise
            self.unwinding = True
        self.forget(frame)

    # -------------------------------------------------------------- snapshots

    def snapshot(self, frame, kind, value=NOTHING, exception=None, yields=False):
        frames = []
        f = frame
        while f is not None:
            if f in self.ids:
                frames.append(f)
            f = f.f_back
        frames.reverse()
        if len(frames) > MAX_DEPTH:
            self.stop('too_deep')
        hidden = 0
        if len(frames) > MAX_FRAMES:
            hidden = len(frames) - MAX_FRAMES
            frames = frames[:1] + frames[-(MAX_FRAMES - 1):]

        self.queue = []
        step = ['{"kind":"', kind, '","line":', str(frame.f_lineno), self.file_field(frame, 'file'),
                ',"out":', str(self.out.units)]
        if hidden:
            step.append(',"hiddenFrames":%d' % hidden)
        now = {}
        stack = []
        for f in frames:
            fid = self.ids[f]
            text = self.describe_frame(f, fid)
            if f is frame:
                if value is not NOTHING:
                    text += ',"ret":' + self.value(value)
                if yields:
                    text += ',"yields":true'
            if fid in self.resumed:
                text += ',"resumed":true'
            text += '}'
            now[fid] = text
            stack.append('{"id":%d,"same":1}' % fid if self.prev_frames.get(fid) == text else text)
        self.prev_frames = now
        step += [',"stack":[', ','.join(stack), ']']
        if exception is not None:
            step += [',"exception":', quote(exception)]

        statics = self.statics()
        if statics:
            step.append(',"staticsSame":1' if statics == self.prev_statics else ',"statics":[' + statics + ']')
        self.prev_statics = statics

        heap = self.heap()
        before = self.prev_heap
        step += [',"heap":{', ','.join('"%d":%s' % (i, t) for i, t in heap.items() if before.get(i) != t), '}']
        gone = sorted(i for i in before if i not in heap)
        if gone:
            step.append(',"gone":[' + ','.join(map(str, gone)) + ']')
        self.prev_heap = heap

        if self.connections:
            dbs = self.databases()
            if dbs:
                step.append(',"dbsSame":1' if dbs == self.prev_dbs else ',"dbs":[' + dbs + ']')
            self.prev_dbs = dbs
        self.steps.append(''.join(step))  # without its closing brace: see landed()
        self.queue = []
        self.let_go(heap)
        if len(self.steps) >= MAX_STEPS:
            self.stop('step_limit')

    def let_go(self, shown):
        """Stops holding the objects that only we still hold, which lets Python free what they hold in turn."""
        found = True
        while found:
            found = [key for key, e in self.held.items() if e[0] not in shown and sys.getrefcount(e[1]) <= self.only_us]
            for key in found:
                entry = self.held.pop(key)
                self.object_ids.pop(key, None)
                self.connections.pop(entry[0], None)
                entry[1] = None

    def entry(self, v):
        """What we remember about an object: always the same number for the same object."""
        key = id(v)
        entry = self.object_ids.get(key)
        if entry is not None and (entry[1] is v or entry[2] is not None and entry[2]() is v):
            return entry
        entry = [self.next_object, None, None]
        self.next_object += 1
        try:
            entry[2] = weakref.ref(v)
        except TypeError:
            entry[1] = v
            self.held[key] = entry
        self.object_ids[key] = entry
        if type(v).__module__ == 'sqlite3':
            self.found_database(v, entry)
        return entry

    def file_field(self, frame, name):
        rel = self.program.by_filename[frame.f_code.co_filename].rel
        return '' if rel == self.program.main else ',"%s":%s' % (name, quote(rel))

    def describe_frame(self, frame, fid):
        code = frame.f_code
        name = code.co_name
        cls = self.defining_class(frame)
        source = self.program.by_filename[code.co_filename]
        if name == '<module>':
            label = MAIN_LABEL if code is self.start_code else 'import ' + frame.f_globals.get('__name__', '?')
        elif name == '__init__' and cls:
            label = cls + '.__init__'
        else:
            label = {'<lambda>': 'lambda', '<genexpr>': 'generator expression', '<listcomp>': 'list comprehension',
                     '<dictcomp>': 'dict comprehension', '<setcomp>': 'set comprehension'}.get(name, name)
        items = []
        for var, v in list(frame.f_locals.items()):
            if var.startswith('.') or (var.startswith('__') and var.endswith('__')):
                continue
            if name == '<module>' and source.hides(var, v, frame.f_globals):
                continue
            items.append('{"name":%s,"type":%s,"v":%s}' % (quote(var), quote(self.type_name(v)), self.value(v)))
        return '{"id":%d,"method":%s,"cls":%s,"line":%d%s,"locals":[%s]' % (
            fid, quote(label), quote(cls or ''), frame.f_lineno, self.file_field(frame, 'file'), ','.join(items))

    def defining_class(self, frame):
        """The class whose body this method is written in (a parent class's method says the parent)."""
        code = frame.f_code
        qual = getattr(code, 'co_qualname', None)
        if qual is not None:
            owner = qual.rpartition('.')[0].rpartition('.')[2]
            return owner if owner != '<locals>' else ''
        if not code.co_argcount:
            return ''
        first = frame.f_locals.get(code.co_varnames[0])
        for t in (first if issubclass(type(first), type) else type(first)).__mro__:
            found = t.__dict__.get(code.co_name)
            found = getattr(found, '__func__', found)
            if getattr(found, '__code__', None) is code:
                return t.__name__
        return ''

    # -------------------------------------------------------------- values

    @staticmethod
    def type_name(v):
        if v is None:
            return 'None'
        t = type(v)
        return 'class' if issubclass(t, type) else t.__name__

    def scalar(self, v):
        """The text of a simple value inside a tuple shown in one piece, or None."""
        if v is None:
            return 'None'
        t = type(v)
        if t is str:
            return repr(v)
        if t in (bool, int, float, complex):
            return number_text(v)
        if t is tuple:
            return self.small_tuple(v)
        return None

    def small_tuple(self, v):
        if len(v) > 6:
            return None
        parts = [self.scalar(x) for x in v]
        if None in parts:
            return None
        text = '(' + ', '.join(parts) + (',)' if len(parts) == 1 else ')')
        return text if len(text) <= 40 else None

    def value(self, v, inside=False):
        """A value as JSON; objects become references, described in the heap section."""
        if v is None:
            return NONE
        t = type(v)
        if t is str:
            return '{"k":"s","v":' + quote(shorten(v)) + '}'
        if issubclass(t, enum.Enum):
            return plain('%s.%s' % (t.__name__, getattr(v, '_name_', '?')))
        if issubclass(t, (int, float, complex)):
            return plain(number_text(v))
        if t is tuple and inside:  # (row, col) in a set, a queue or a dict's keys: shown in one piece
            text = self.small_tuple(v)
            if text:
                return plain(text)
        if issubclass(t, type):
            if v.__module__ in self.program.modules:
                self.classes.setdefault(v)
            return plain('class ' + v.__name__)
        if t is types.FunctionType:
            return plain('lambda' if v.__name__ == '<lambda>' else 'function ' + v.__name__)
        if t in (types.BuiltinFunctionType, types.MethodType):
            return plain(('method ' if getattr(v, '__self__', None) is not None else 'function ') + getattr(v, '__name__', '?'))
        if t in (types.GeneratorType, types.CoroutineType):
            return plain(('generator ' if t is types.GeneratorType else 'coroutine ') + v.__name__)
        if t in (range, slice, bytes, bytearray, type(Ellipsis), type(NotImplemented)):
            return plain(shorten(repr(v), 80))
        if t is types.ModuleType:
            return plain('module ' + v.__name__)
        if t.__module__ in AS_TEXT:
            return plain(shorten(str(v), 80))
        oid = self.entry(v)[0]
        self.queue.append((oid, v))
        return '{"k":"r","id":%d}' % oid

    def heap(self):
        out = {}
        queue = self.queue
        i = 0
        while i < len(queue) and len(out) < MAX_OBJECTS:
            oid, obj = queue[i]
            i += 1
            if oid not in out:
                out[oid] = self.describe(obj)  # adds what it points at to the queue
        return out

    def described(self, kind, name, size, values, role):
        return '{"kind":"%s","role":"%s","type":%s,"len":%d,"items":[%s]}' % (kind, role, quote(name), size, ','.join(values))

    def describe(self, o):
        t = type(o)
        name = t.__name__
        value = self.value
        try:
            if issubclass(t, list):
                return self.described('list', name, list.__len__(o), [value(x, True) for x in list.__getitem__(o, slice(0, MAX_ITEMS))], 'list')
            if issubclass(t, tuple):
                if hasattr(t, '_fields'):
                    return self.fields(name, zip(t._fields, tuple.__iter__(o)))
                return self.described('list', name, tuple.__len__(o), [value(x, True) for x in tuple.__getitem__(o, slice(0, MAX_ITEMS))], 'list')
            if issubclass(t, dict):
                entries = []
                for k, v in itertools.islice(dict.items(o), MAX_ITEMS):
                    entries.append('{"k":%s,"v":%s}' % (value(k, True), value(v, True)))
                return '{"kind":"map","type":%s,"len":%d,"entries":[%s]}' % (quote(name), dict.__len__(o), ','.join(entries))
            for base, role in ((set, 'set'), (frozenset, 'set'), (collections.deque, 'queue')):
                if issubclass(t, base):
                    items = [value(x, True) for _, x in zip(range(MAX_ITEMS), base.__iter__(o))]
                    return self.described('list', name, base.__len__(o), items, role)
            if t.__module__ in self.program.modules:
                self.classes.setdefault(t)
                return self.fields(name, self.attributes(o, t))
        except Exception:
            pass  # an object in the middle of being built, or an unusual class
        return '{"kind":"opaque","type":%s}' % quote(name)

    def attributes(self, o, t):
        try:
            own = object.__getattribute__(o, '__dict__')
        except AttributeError:
            own = {}
        out = []
        if issubclass(t, BaseException):
            out.append(('args', o.args))
        for c in reversed(t.__mro__):
            slots = c.__dict__.get('__slots__', ())
            for s in (slots,) if isinstance(slots, str) else slots:
                if s not in ('__dict__', '__weakref__'):
                    if s.startswith('__'):
                        s = '_' + c.__name__.lstrip('_') + s
                    try:
                        out.append((s, object.__getattribute__(o, s)))
                    except AttributeError:
                        pass  # not set yet
        out += [(k, v) for k, v in own.items() if k not in self.hidden_fields]
        mangled = tuple('_' + c.__name__.lstrip('_') + '__' for c in t.__mro__)
        # self.__items is stored as _Stack__items: show the name the student wrote
        return [(next(('__' + k[len(m):] for m in mangled if k.startswith(m)), k), v) for k, v in out]

    def fields(self, name, pairs):
        items = ['{"name":%s,"type":%s,"v":%s}' % (quote(k), quote(self.type_name(v)), self.value(v, True))
                 for k, v in list(pairs)[:MAX_ITEMS]]
        return '{"kind":"object","type":%s,"fields":[%s]}' % (quote(name), ','.join(items))

    # -------------------------------------------------------------- class attributes

    def find_classes(self):
        for name in list(self.program.modules):
            module = sys.modules.get(name)
            for v in list(vars(module).values()) if module else ():
                if issubclass(type(v), type) and v.__module__ in self.program.modules:
                    self.classes.setdefault(v)

    def statics(self):
        main = sys.modules.get('__main__')
        if main is not None:
            for v in list(vars(main).values()):
                if issubclass(type(v), type) and v.__module__ in self.program.modules:
                    self.classes.setdefault(v)
        out = []
        for c in self.classes:
            if issubclass(c, enum.Enum) or hasattr(c, '_fields'):
                continue
            instance_fields = c.__dict__.get('__dataclass_fields__', ())
            items = []
            for name, v in list(c.__dict__.items()):
                if name.startswith('__') or name.startswith('_abc_') or name in UNITTEST_ATTRIBUTES or name in instance_fields or issubclass(type(v), CLASS_ATTRIBUTE_NOISE):
                    continue
                items.append('{"name":%s,"type":%s,"v":%s}' % (quote(name), quote(self.type_name(v)), self.value(v)))
            if items:
                out.append('{"cls":%s,"fields":[%s]}' % (quote(c.__name__), ','.join(items)))
        return ','.join(out)

    # -------------------------------------------------------------- SQLite databases

    def found_database(self, v, entry):
        sqlite3 = sys.modules['sqlite3']
        if issubclass(type(v), sqlite3.Cursor):
            self.entry(v.connection)
        elif issubclass(type(v), sqlite3.Connection):
            self.connections[entry[0]] = [entry, None, '']

    def databases(self):
        """The tables of every database the program has open, re-read only after something changed."""
        sqlite3 = sys.modules['sqlite3']
        out = []
        for entry in list(self.connections.values()):
            conn = entry[0][1] or entry[0][2]()
            if conn is None:
                continue
            text_factory = conn.text_factory
            self.out.muted = True  # the program may print every query (set_trace_callback)
            try:
                conn.text_factory = str
                cur = sqlite3.Connection.cursor(conn)
                cur.row_factory = None
                ask = lambda sql: cur.execute(sql).fetchall()
                key = (conn.total_changes, conn.in_transaction, ask('PRAGMA schema_version'), ask('PRAGMA data_version'))
                if key != entry[1]:
                    entry[2] = describe_database(ask, self.value)
                    entry[1] = key
                cur.close()
            except sqlite3.ProgrammingError:
                entry[2] = ''  # closed
            except Exception:
                pass  # busy, or something this can't show: keep what we had
            finally:
                conn.text_factory = text_factory
                self.out.muted = False
            if entry[2]:
                out.append(entry[2])
        return ','.join(out)


# ------------------------------------------------------------------ the classes, from the source

def outline(program):
    """Every class in the files the program used: parents, attributes and methods (the Classes tab)."""
    out = []
    for src in program.sources.values():
        if src.tree is None:
            continue
        for node in ast.walk(src.tree):
            if isinstance(node, ast.ClassDef):
                info = class_outline(node)
                if src.rel != program.main:
                    info['file'] = src.rel
                out.append(info)
    return out


def class_outline(node):
    show = lambda n: ast.unparse(n) if hasattr(ast, 'unparse') else getattr(n, 'id', getattr(n, 'attr', '?'))
    bases = [show(b).split('[')[0].rpartition('.')[2] for b in node.bases]
    fields, methods = {}, []
    abstract = False
    is_enum = any(b.endswith('Enum') or b == 'Flag' for b in bases)
    is_data = any('dataclass' in show(d) for d in node.decorator_list)
    for item in node.body:
        if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
            shared = not is_data and 'NamedTuple' not in bases and item.value is not None or 'ClassVar' in show(item.annotation)
            fields[item.target.id] = {'name': item.target.id, 'type': show(item.annotation), **({'static': True} if shared else {})}
        elif isinstance(item, ast.Assign):
            for target in item.targets:
                if isinstance(target, ast.Name) and not target.id.startswith('__'):
                    fields[target.id] = {'name': target.id, 'static': True}
        elif isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            marks = {show(d).rpartition('.')[2] for d in item.decorator_list}
            args = item.args
            params = [a.arg for a in getattr(args, 'posonlyargs', []) + args.args]
            me = params[0] if params and 'staticmethod' not in marks else None
            params = params[1:] if me else params
            params += (['*' + args.vararg.arg] if args.vararg else []) + [a.arg for a in args.kwonlyargs]
            params += ['**' + args.kwarg.arg] if args.kwarg else []
            method = {'name': item.name, 'params': params, 'line': item.lineno}
            if marks & {'staticmethod', 'classmethod'}:
                method['static'] = True
            if any(m.startswith('abstract') for m in marks):
                method['abstract'] = abstract = True
            if not marks & {'setter', 'deleter'}:
                methods.append(method)
            hints = {a.arg: show(a.annotation) for a in args.args if a.annotation is not None}
            for n in ast.walk(item):  # self.x = ...
                if not isinstance(n, ast.Attribute) or not isinstance(n.ctx, ast.Store) or getattr(n.value, 'id', None) != me or not me:
                    continue
                if 'classmethod' not in marks and n.attr not in fields:
                    fields[n.attr] = {'name': n.attr}
            for n in ast.walk(item):  # ...and its type, when the code says it
                target = n.target if isinstance(n, ast.AnnAssign) else n.targets[0] if isinstance(n, ast.Assign) else None
                if not isinstance(target, ast.Attribute) or target.attr not in fields or 'type' in fields[target.attr]:
                    continue
                hint = None
                if isinstance(n, ast.AnnAssign):
                    hint = show(n.annotation)
                elif isinstance(n.value, ast.Name):
                    hint = hints.get(n.value.id)
                elif isinstance(n.value, ast.Call) and isinstance(n.value.func, ast.Name) and n.value.func.id[:1].isupper():
                    hint = n.value.func.id
                if hint:
                    fields[target.attr]['type'] = hint
    return {'cls': node.name, 'kind': 'enum' if is_enum else 'abstract' if abstract else 'class', 'bases': bases, 'line': node.lineno,
            'fields': list(fields.values()), 'methods': methods}


# ------------------------------------------------------------------ running one test

class Skipped(Exception):
    pass


def pytest_stand_in():
    """A small stand-in for pytest (raises, approx, fixture, mark), so it doesn't have to be installed."""
    module = types.ModuleType('pytest')

    class Raises:
        def __init__(self, expected, match=None):
            self.expected, self.match, self.value, self.type = expected, match, None, None

        def __enter__(self):
            return self

        def __exit__(self, kind, value, tb):
            if kind is None:
                raise AssertionError('DID NOT RAISE %s' % getattr(self.expected, '__name__', self.expected))
            if not issubclass(kind, self.expected):
                return False
            self.value, self.type = value, kind
            if self.match is not None and not re.search(self.match, str(value)):
                raise AssertionError('Pattern %r not found in %r' % (self.match, str(value)))
            return True

    def raises(expected, *args, match=None, **kwargs):
        if not args:
            return Raises(expected, match)
        with Raises(expected) as info:
            args[0](*args[1:], **kwargs)
        return info

    class Approx:
        def __init__(self, expected, rel=None, abs=None):
            self.expected, self.rel, self.abs = expected, 1e-6 if rel is None else rel, 1e-12 if abs is None else abs

        def __eq__(self, actual):
            e = self.expected
            if isinstance(e, dict):
                return e.keys() == actual.keys() and all(Approx(e[k], self.rel, self.abs) == actual[k] for k in e)
            if isinstance(e, (list, tuple)):
                return len(e) == len(actual) and all(Approx(x, self.rel, self.abs) == y for x, y in zip(e, actual))
            return e == actual or abs(e - actual) <= max(self.rel * abs(e), self.abs)

        def __repr__(self):
            return 'approx(%r)' % (self.expected,)

    def fixture(fn=None, **options):
        def mark(f):
            f._lens_fixture = options
            return f
        return mark(fn) if callable(fn) else mark

    class Mark:
        def __getattr__(self, name):
            def decorate(*args, **kwargs):
                if name != 'parametrize' and len(args) == 1 and callable(args[0]) and not kwargs:
                    return args[0]

                def apply(f):
                    if name == 'parametrize':
                        f._lens_params = [(args[0], list(args[1]))] + getattr(f, '_lens_params', [])
                    return f
                return apply
            return decorate

    def fail(reason='', pytrace=True):
        raise AssertionError(reason or 'Failed')

    def skip(reason='', **_):
        raise Skipped(reason)

    module.raises, module.approx, module.fixture, module.mark = raises, Approx, fixture, Mark()
    module.fail, module.skip, module.param = fail, skip, lambda *values, **_: values
    return module


class TestRun:
    """One unittest or pytest-style test: its setup runs at full speed, recording starts at the test."""

    def __init__(self, program, tracer, path, cls, method, temp):
        self.temp = temp
        self.program, self.tracer, self.path, self.cls, self.method = program, tracer, path, cls, method
        self.cleanups = []
        self.values = {}
        sys.modules['pytest'] = pytest_stand_in()

    def load(self, path):
        folder, _, file = path.rpartition('/')
        name = '' if file == '__init__.py' else file[:-3]
        while folder and folder + '/__init__.py' in self.program.sources:  # the test is inside a package
            folder, _, package = folder.rpartition('/')
            name = package + '.' + name
        if folder not in self.program.search:
            self.program.search.insert(0, folder)
        return importlib.import_module(name)

    def run(self):
        self.module = self.load(self.path)
        import unittest
        cls = getattr(self.module, self.cls) if self.cls else None
        try:
            if cls is not None and issubclass(cls, unittest.TestCase):
                case = cls(self.method)
                self.tracer.hidden_fields = set(vars(case))
                self.cleanups += [cls.doClassCleanups] if hasattr(cls, 'doClassCleanups') else []
                self.setup(cls.setUpClass)
                self.cleanups += [cls.tearDownClass, case.doCleanups]
                self.setup(case.setUp)
                self.cleanups.append(case.tearDown)
                call = getattr(case, self.method)
            else:
                call = self.pytest_style(cls)
            self.tracer.start_code = inspect.unwrap(getattr(call, '__func__', getattr(call, 'func', call))).__code__
            failure = None
            try:
                call()
            except Exception as e:
                failure = e
            for clean in reversed(self.cleanups):
                try:
                    clean()
                except Exception as e:
                    failure = failure or e
        except SetupFailed as e:
            print('Setup failed before %s: %s' % (self.method, e))
            return
        if failure is None:
            print('Test passed: ' + self.method)
        elif isinstance(failure, (Skipped, unittest.SkipTest)):
            print('Test skipped: %s %s' % (self.method, failure))
        else:
            print('Test failed: %s\n  %s' % (self.method, describe_error(failure)))

    def setup(self, fn, *args):
        try:
            return fn(*args)
        except SetupFailed:
            raise
        except Exception as e:
            raise SetupFailed(describe_error(e))

    def pytest_style(self, cls):
        self.owner = self.setup(cls) if cls else None
        self.places = [self.module]
        folder = self.path.rpartition('/')[0]
        while True:
            conftest = (folder + '/' if folder else '') + 'conftest.py'
            if conftest in self.program.sources:
                self.places.append(self.setup(self.load, conftest))
            if not folder:
                break
            folder = folder.rpartition('/')[0]
        fn = getattr(self.owner or self.module, self.method)
        for name, options in (('setup_module', self.module), ('setup_class', cls), ('setup_method', self.owner)):
            hook = getattr(options, name, None) if options is not None else None
            if hook:
                self.setup(hook, *[fn] * min(1, len(inspect.signature(hook).parameters)))
        if self.owner is not None and hasattr(self.owner, 'teardown_method'):
            hook = self.owner.teardown_method
            self.cleanups.append(lambda: hook(*[fn] * min(1, len(inspect.signature(hook).parameters))))
        for names, sets in getattr(fn, '_lens_params', []):
            names = [n.strip() for n in names.split(',')] if isinstance(names, str) else list(names)
            if sets:
                first = sets[0]
                self.values.update(zip(names, first if len(names) > 1 or isinstance(first, tuple) and len(first) == 1 else [first]))
                if len(sets) > 1:
                    print('(%s has %d sets of values; this is the first)' % (self.method, len(sets)))
        for place in self.places:
            for name, f in list(vars(place).items()):
                if getattr(f, '_lens_fixture', {}).get('autouse'):
                    self.fixture(name)
        args = {name: self.fixture(name) for name in inspect.signature(fn).parameters}
        import functools
        return functools.partial(fn, **args) if args else fn

    def fixture(self, name):
        if name in self.values:
            return self.values[name]
        for place in [self.owner] * (self.owner is not None) + self.places:
            f = getattr(place, name, None)
            if f is None:
                continue
            f_name = [k for k, x in vars(place).items() if getattr(x, '_lens_fixture', {}).get('name') == name]
            f = getattr(place, f_name[0]) if f_name else f
            if not hasattr(f, '_lens_fixture'):
                continue
            result = self.setup(lambda: f(**{p: self.fixture(p) for p in inspect.signature(f).parameters}))
            if inspect.isgenerator(result):  # yield fixture: the rest is its cleanup
                gen, result = result, self.setup(next, result)
                self.cleanups.append(lambda: next(gen, None))
            self.values[name] = result
            return result
        if name == 'tmp_path':
            import pathlib
            import tempfile
            folder = tempfile.mkdtemp(dir=self.temp)  # deleted with the rest of this run's files
            self.values[name] = pathlib.Path(folder)
            return self.values[name]
        raise SetupFailed("JavaLens doesn't have the fixture '%s'" % name)


class SetupFailed(Exception):
    pass


def describe_error(e):
    return type(e).__name__ + (': ' + str(e) if str(e) else '')


# ------------------------------------------------------------------ main

def diagnostic(program, e, severity='error'):
    line = e.lineno or 1
    col = max(1, e.offset or 1)
    end = getattr(e, 'end_offset', None) or 0
    if (getattr(e, 'end_lineno', None) or line) != line or end <= col:
        end = col + 1
    d = {'line': line, 'col': col, 'endCol': end, 'message': e.msg, 'severity': severity}
    src = program.by_filename.get(e.filename)
    if src and src.rel != program.main:
        d['file'] = src.rel
    return d


def limit_memory(on=True):
    try:
        import resource
        soft, hard = resource.getrlimit(resource.RLIMIT_DATA)
        limit = hard if not on else MEMORY_LIMIT if hard == resource.RLIM_INFINITY else min(MEMORY_LIMIT, hard)
        resource.setrlimit(resource.RLIMIT_DATA, (limit, hard))
    except Exception:
        pass  # not on this system (Windows)


def print_traceback(program, e):
    """Python's own error message, without this tracer's frames at the start."""
    tb = e.__traceback__
    while tb is not None and tb.tb_frame.f_code.co_filename not in program.by_filename:
        tb = tb.tb_next
    sys.stderr.write(''.join(traceback.format_exception(type(e), e, tb)))


def wind_down(module, tracer):
    """What Python does when a program ends: waits for its threads, runs atexit functions, frees its objects."""
    threading._shutdown()
    atexit._run_exitfuncs()
    tracer.object_ids.clear()
    tracer.held.clear()
    tracer.connections.clear()
    names = vars(module)
    for name in list(names):
        if not name.startswith('__') and not issubclass(type(names.get(name)), (type, types.FunctionType, types.ModuleType)):
            names.pop(name, None)


def save_files():
    """Writes out what is still waiting in files the program didn't close, which os._exit doesn't do."""
    for o in gc.get_objects():
        if issubclass(type(o), io.IOBase) and type(o) is not Output:
            try:
                o.flush()
            except Exception:
                pass  # closed, or only for reading


def leave():
    if hasattr(os, 'killpg') and os.getpgrp() == os.getpid():
        os.killpg(os.getpid(), signal.SIGKILL)  # with every process the program started
    os._exit(0)


def main():
    if hasattr(os, 'setpgid'):
        try:
            os.setpgid(0, 0)  # a group of our own: see leave()
        except OSError:
            pass
    if hasattr(os, 'register_at_fork'):
        os.register_at_fork(after_in_child=lambda: sys.settrace(None))  # only this process is traced
    with open(sys.argv[1], encoding='utf-8') as f:
        req = json.load(f)
    result_path = os.path.abspath(sys.argv[2])
    del sys.path[0]  # this script's own folder
    program = Program(req)
    out = Output()
    count_only = req.get('count') == 'true'
    warned = []
    lock = threading.Lock()

    def write(result):
        with open(result_path + '.part', 'w', encoding='utf-8') as f:
            f.write(result)
        os.replace(result_path + '.part', result_path)

    def finish():
        """Writes the result and leaves at once, whatever the program is in the middle of."""
        if not lock.acquire(blocking=False):
            time.sleep(60)  # the other thread is already writing it
        limit_memory(False)
        if count_only:
            write('{"ok":true,"end":%s,"count":%d}' % (quote(tracer.end), tracer.counted))
        else:
            write('{"ok":true,"delta":true,"end":%s,"maxSteps":%d,"stdout":%s,"code":[],"classes":%s,"diagnostics":%s,"steps":[%s]}' % (
                quote(tracer.end), MAX_STEPS, quote(out.text()), json.dumps(outline(program)), json.dumps(warned),
                ','.join(s + '}' for s in tracer.steps)))
        save_files()
        leave()

    def refuse(diagnostics):
        with lock:
            write('{"ok":false,"error":"compile","diagnostics":%s}' % json.dumps(diagnostics))
            save_files()
            leave()

    tracer = Tracer(program, out, count_only, finish)
    test_method = req.get('runMethod')
    try:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter('always')
            main_code = program.sources[program.main].compile()
        for w in caught:
            if w.lineno:
                warned.append({'line': w.lineno, 'col': 1, 'endCol': 200, 'message': str(w.message), 'severity': 'warning'})
    except SyntaxError as e:
        refuse([diagnostic(program, e)])
    except (ValueError, RecursionError, MemoryError) as e:  # a null byte, or nesting too deep to parse
        refuse([{'line': 1, 'col': 1, 'endCol': 2, 'message': str(e), 'severity': 'error'}])

    limit_memory()
    sys.stdin = io.TextIOWrapper(io.BytesIO(req.get('stdin', '').encode('utf-8', 'surrogatepass')), encoding='utf-8')
    sys.stdout = sys.stderr = sys.__stdout__ = sys.__stderr__ = out
    start_file = (req.get('runFile') or program.main) if test_method else program.main
    program.use(start_file)
    sys.argv = [program.sources[program.main].filename]

    seconds = COUNT_TIMEOUT if count_only else TIMEOUT

    def watchdog():  # for a line that never ends by itself, like time.sleep(100)
        time.sleep(seconds + 0.3)
        tracer.end = 'timeout'
        finish()
    threading.Thread(target=watchdog, daemon=True).start()

    module = types.ModuleType('__main__')
    error = None
    sys.modules['__main__'] = module
    try:
        tracer.start(seconds)
        if test_method:
            run = TestRun(program, tracer, start_file, req.get('runClass'), test_method, os.path.dirname(result_path))
            sys.settrace(tracer.on_call)
            run.run()
        else:
            module.__file__ = program.sources[program.main].filename
            tracer.start_code = main_code
            sys.settrace(tracer.on_call)
            exec(main_code, module.__dict__)
    except SystemExit as e:
        if e.code is not None and not isinstance(e.code, int):
            out.write(str(e.code) + '\n')
    except BaseException as e:
        error = e
    finally:
        sys.settrace(None)
    if error is not None:
        limit_memory(False)  # room to report a MemoryError
        if isinstance(error, SyntaxError) and error.filename in program.by_filename and error.filename != module.__dict__.get('__file__'):
            refuse([diagnostic(program, error)])  # a mistake in a file the program imports
        if test_method and not tracer.steps and isinstance(error, (AttributeError, ImportError, KeyError)):
            refuse([{'line': 1, 'col': 1, 'endCol': 2, 'severity': 'error',
                     'message': "Can't run the test %s: %s" % (test_method, describe_error(error))}])
        print_traceback(program, error)
        error = None  # it holds on to every call it went through
    try:
        wind_down(module, tracer)
    except BaseException:
        traceback.print_exc()
    finish()


if __name__ == '__main__':
    main()
