"""
Runs a C++ program under a debugger and records a snapshot of its stack, objects and output before every
line, in the same trace format the Java and Python tracers write (see web/src/types.ts).

Started by CppRunner.java, inside the debugger's own Python:
    gdb  -batch -x cpptrace.py              (Linux, Windows)
    lldb --batch -o "command script import cpptrace.py"     (macOS)
with JAVALENS_JOB naming a JSON file: the compiled program, its source files, and where the result goes.

The debugger is only used for breakpoints, registers, memory and type information. Values are decoded
here from raw memory: that is many times faster than asking the debugger to print them, and it makes both
debuggers show the same thing. The standard library's types are read by their private fields, for the two
libraries in use: libstdc++ (GCC) and libc++ (macOS).

cpp/lens_runtime.cpp is compiled into the program: it sends its output to a file and keeps a log of every
new and delete, which is how arrays get their length and deleted memory is recognized.
"""
import bisect
import functools
import json
import os
import re
import signal
import sqlite3
import struct
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pytrace import MAX_DEPTH, MAX_FRAMES, MAX_ITEMS, MAX_OBJECTS, MAX_OUTPUT, MAX_STEPS, describe_database, plain, quote, shorten  # noqa: E402

PTR = 8  # only 64-bit programs
END_OF_BLOCK = re.compile(r'\}(\s*else\s*\{?|[\s)\]},;]*)')
LOG_SIZE = 24 << 20  # lens_log in lens_runtime.cpp
# What reading an object goes wrong with when it isn't filled in yet, or has a layout this doesn't know.
BROKEN = (struct.error, TypeError, IndexError, StopIteration, AttributeError, KeyError, ZeroDivisionError)
ERRORS = re.compile(r'\b(exception|\w+_error|bad_\w+|out_of_range|invalid_argument)$')
WITH_TEXT = ('runtime_error', 'logic_error', 'out_of_range', 'invalid_argument', 'domain_error', 'length_error', 'range_error', 'overflow_error',
             'underflow_error')
ESCAPES = {0: '\\0', 7: '\\a', 8: '\\b', 9: '\\t', 10: '\\n', 13: '\\r', 39: "\\'", 92: '\\\\'}
SIGNALS = {
    'SIGSEGV': 'Segmentation fault: the program used memory that isn\'t its own (a null or deleted pointer, or an index outside an array)',
    'SIGBUS': 'Bus error: the program used memory that isn\'t its own (a null or deleted pointer, or an index outside an array)',
    'SIGFPE': 'Arithmetic error: a whole number was divided by zero',
    'SIGILL': 'Illegal instruction: the program did something undefined, like a function that ends without its return',
    'SIGTRAP': 'Illegal instruction: the program did something undefined, like a function that ends without its return',
}


# ------------------------------------------------------------------ types

class T:
    """A type's name and memory layout. Classes read their fields when they're first needed."""

    def __init__(self, kind, name, size=0, target=None, count=0, signed=True, load=None):
        self.kind = kind  # int, char, bool, float, enum, ptr, ref, array, class, void, func, other
        self.name = name  # as the program writes it: see clean_type
        self.size = size
        self.target = target  # what a pointer points at, or an array holds
        self.count = count
        self.signed = signed
        self.values = {}  # enum: number -> name
        self.targs = []  # template arguments that are types
        self.load = load
        self._fields = None
        self.found = {}

    @property
    def fields(self):
        """[(name, offset, T, is it a base class?, (bit offset, bits) of a bit field or None)]"""
        if self._fields is None:
            self._fields = self.load() if self.load else []
        return self._fields

    @property
    def std(self):
        return self.name.split('<')[0] if self.kind == 'class' and self.is_std else ''

    is_std = False
    native = None  # the debugger's own type, for classes
    virtual = None  # its virtual base classes: see virtual_bases

    def find(self, *names):
        """(offset, T) of the first field with one of these names, looking inside nested structs too."""
        if names in self.found:
            return self.found[names]
        self.found[names] = None  # a type can't contain itself, but stay safe
        level = [(0, self)]
        for _ in range(8):
            below = []
            for base, t in level:
                for name, off, ft, _, _ in t.fields:
                    if name in names:
                        self.found[names] = (base + off, ft)
                        return self.found[names]
                    if ft.kind == 'class':
                        below.append((base + off, ft))
            level = below
        return None

    def first_pointer(self):
        for _, off, ft, _, _ in self.fields:
            if ft.kind == 'ptr':
                return off, ft
            if ft.kind == 'class':
                inner = ft.first_pointer()
                if inner:
                    return off + inner[0], inner[1]
        return None

    def is_part_of(self, other):
        """Is this the class another one is built on? Then the two are one object."""
        return any(base and off == 0 and (ft is self or self.is_part_of(ft)) for _, off, ft, base, _ in other.fields)

    def align(self):
        if self.kind == 'class':
            return max([ft.align() for _, _, ft, _, _ in self.fields] or [1])
        if self.kind == 'array':
            return self.target.align()
        return min(self.size, 16) or 1


def split_args(text):
    """'int, std::pair<a, b>' -> ['int', 'std::pair<a, b>']"""
    out, depth, start = [], 0, 0
    for i, c in enumerate(text):
        if c in '<([{':
            depth += 1
        elif c in '>)]}':
            depth -= 1
        elif c == ',' and depth == 0:
            out.append(text[start:i].strip())
            start = i + 1
    return out + [text[start:].strip()] if text.strip() else []


def outside(text, what):
    """Where the last `what` outside < > and ( ) is, or -1."""
    depth = 0
    for i in range(len(text) - 1, -1, -1):
        if text[i] in '>)' and text[i - 1:i + 1] != '->':
            depth += 1
        elif text[i] in '<(':
            depth -= 1
        elif depth == 0 and text.startswith(what, i):
            return i
    return -1


def clean_type(name):
    """'std::vector<int, std::allocator<int> >' -> 'vector<int>': the type the way a student writes it."""
    name = re.sub(r'\b(const|volatile|struct|class|enum|union)\s+|\s+const\b', '', name).strip()
    m = re.match(r'(.*?)\s*((?:\[\d*\]|[*&\s])*)$', name, re.S)
    name, tail = m.group(1), m.group(2).replace(' ', '')
    if re.search(r'\b_*lambda|\$_\d|^\{|^\(', name):
        return 'lambda' + tail
    std = name.startswith('std::')
    at = outside(name, '::')
    if at >= 0:
        name = name[at + 2:]
    if name.startswith('basic_string') and ('char' in name):
        return ('string_view' if 'view' in name else 'string') + tail
    if '<' in name and name.endswith('>'):
        head, args = name[:name.index('<')], split_args(name[name.index('<') + 1:-1])
        if head.startswith('basic_') and args and args[0] == 'char':
            return head[6:] + tail  # ifstream, stringstream, regex...
        if head == '__normal_iterator' or head.startswith('_Rb_tree_') or head.startswith('_List_') or head.startswith('__wrap_iter'):
            return 'iterator' + tail
        if not std:
            return head + tail  # the program's own templates: Stack<int> is the class Stack
        keep = [clean_type(a) for a in args if head in LIBRARY or not re.match(r'(const\s+)?std::(__\w+::)*(allocator|less|hash|equal_to|char_traits)\b', a)]
        return '%s<%s>%s' % (head, ', '.join(keep[:LIBRARY.get(head, 9)]), tail)
    return name + tail


# The standard containers, and how many of their template arguments a program normally writes.
LIBRARY = {'vector': 1, 'deque': 1, 'list': 1, 'forward_list': 1, 'set': 1, 'multiset': 1, 'unordered_set': 1, 'unordered_multiset': 1,
           'map': 2, 'multimap': 2, 'unordered_map': 2, 'unordered_multimap': 2, 'stack': 1, 'queue': 1, 'priority_queue': 1,
           'unique_ptr': 1, 'shared_ptr': 1, 'weak_ptr': 1, 'array': 2, 'pair': 2, 'optional': 1}


def function_name(full):
    """'Stack<int>::push(int) const' -> ('Stack', 'push')"""
    name = re.sub(r'\s*\[(?:with|abi:).*?\]', '', full)
    if re.search(r'lambda|\$_\d', name):
        return '', 'lambda'
    op = re.search(r'\boperator\s*(\(\)|\[\]|<=>|<<|>>|->\*?|[^\s\w(]+|\s\w[\w:<>*& ]*|(?:new|delete)(?:\[\])?)', name)
    if op:
        head, name = name[:op.start()], op.group(0)
        head = head[:-2] if head.endswith('::') else ''
    else:
        depth = 0
        for i in range(len(name) - 1, -1, -1):  # drop the parameters: the last top-level ( )
            if name[i] == ')':
                depth += 1
            elif name[i] == '(':
                depth -= 1
                if depth == 0:
                    name = name[:i]
                    break
        at = outside(name, '::')
        head, name = (name[:at], name[at + 2:]) if at >= 0 else ('', name)
        space = outside(name, ' ')  # a template's name can start with its return type
        name = re.sub(r'<.*', '', name[space + 1:])
    space = outside(head, ' ')
    head = head[space + 1:]
    if head.endswith(')'):  # a class inside a function
        head = ''
    if name == 'operator()' and not head:
        return '', 'lambda'
    return clean_type(head) if head else '', name


class Function:
    def __init__(self, full, low, high, file, lines, line):
        self.cls, self.name = function_name(full)
        self.low, self.high, self.file = low, high, file
        self.lines = lines  # [(address, line)], in address order
        self.first = min([l for a, l in lines if a == low] or [line])  # where it starts in the source
        self.last = max(l for _, l in lines)
        self.constructor = self.name == self.cls and self.cls != ''
        self.result = None  # T of what it returns
        self.indirect = False  # returned through memory

    def line_of(self, pc):
        i = bisect.bisect_right(self.lines, (pc, 1 << 30)) - 1
        return self.lines[i][1] if i >= 0 else None

    @property
    def label(self):
        return self.name


def find_jumps(code):
    """(return instructions, [(from, to)] of jumps back) in [(address, assembly)]."""
    returns, back = [], []
    for at, text in code:
        if re.match(r'(rep[a-z]* |bnd )?ret', text):
            returns.append(at)
        elif re.match(r'(j|b\b|b\.|cbn?z|tbn?z)', text):
            to = re.search(r'0x([0-9a-f]+)\s*(<|$)', text)
            if to and int(to.group(1), 16) < at:
                back.append((at, int(to.group(1), 16)))
    return returns, back


class Var:
    def __init__(self, name, type, offset, line, block, param=False, static=False, each_call=False):
        self.name, self.type, self.offset, self.line, self.block = name, type, offset, line, block
        self.param = param
        self.static = static  # offset is an address
        self.each_call = each_call  # an object passed in or returned can be in the caller's memory: ask each time


class Call:
    """One running call. The frame pointer (fp) tells calls of the same function apart."""

    def __init__(self, id, fn, fp):
        self.id, self.fn, self.fp = id, fn, fp
        self.line = 0
        self.before = 0  # the line it ran before this one
        self.pc = self.start = fn.low
        self.visited = set()  # addresses of the current line it has been at
        self.live = set()  # variables whose declaration has run
        self.addresses = {}
        self.resume = None  # (before, line, start, visited) of the line before this one
        self.closing = None  # the snapshot taken at its closing brace
        self.result_at = None  # where the caller wants a returned object (arm64)


# ------------------------------------------------------------------ the debuggers

@functools.lru_cache(None)
def same_path(path):
    """One spelling for each file: Windows mixes / and \\, and capital and small letters."""
    return os.path.normcase(os.path.realpath(path))


class Gdb:
    def __init__(self, job):
        import gdb
        self.gdb = gdb
        self.job = job
        self.types = {}
        self.symtabs_of = {}
        self.breakpoints = {}  # address -> breakpoint
        self.user_files = {same_path(p) for p in job['files']}
        for s in ('pagination off', 'confirm off', 'breakpoint always-inserted on', 'print thread-events off', 'auto-load safe-path /dev/null',
                  'debuginfod enabled off', 'startup-with-shell off', 'unwindonsignal on', 'step-mode off', 'print inferior-events off'):
            try:
                gdb.execute('set ' + s, to_string=True)
            except gdb.error:
                pass  # not in this version
        gdb.execute('file "%s"' % job['exe'].replace('\\', '/'), to_string=True)
        self.over = None
        gdb.events.exited.connect(self.on_exit)
        gdb.events.stop.connect(self.on_stop)
        self.reason = None
        gdb.execute('tbreak main', to_string=True)
        gdb.execute('run', to_string=True)
        if self.over is not None:
            return
        self.inferior = gdb.selected_inferior()
        self.pid = self.inferior.pid
        arch = gdb.newest_frame().architecture().name()
        self.arm = 'aarch64' in arch or 'arm64' in arch
        self.windows = os.name == 'nt' or 'cygwin' in sys.platform or 'msys' in sys.platform
        self.fp_name = 'x29' if self.arm else 'rbp'

    def on_exit(self, event):
        self.over = getattr(event, 'exit_code', None)
        self.over = -1 if self.over is None else self.over

    def on_stop(self, event):
        self.reason = getattr(event, 'stop_signal', None)

    def functions(self):
        gdb = self.gdb
        tables = {}
        for path in self.job['files']:
            for symtab in self.symtabs(path):
                for entry in symtab.linetable():
                    if entry.line:
                        tables.setdefault(entry.pc, (path, entry.line))
        out = {}
        for pc in sorted(tables):
            block, inner = None, gdb.block_for_pc(pc)
            while inner is not None:  # the outermost function: an inner one was inlined into it
                block = inner if inner.function is not None and inner.start <= pc < inner.end else block
                inner = inner.superblock
            if block is None:
                continue
            path, line = tables[pc]
            if block.start not in out:
                out[block.start] = (block, path, [])
            if out[block.start][1] == path:
                out[block.start][2].append((pc, line))
        found = []
        for low, (block, path, lines) in out.items():
            name = block.function.print_name
            if name.startswith('_GLOBAL_') or name.startswith('__static_init'):
                continue
            fn = Function(name, low, block.end, path, lines, block.function.line)
            fn.result = self.type(block.function.type.target())
            found.append(fn)
        return found

    def symtabs(self, path):
        """A source file's line tables: a header has one for each file that includes it."""
        if path not in self.symtabs_of:
            found = self.symtabs_of[path] = []
            for line in range(1, self.job['files'][path]['lines'] + 1):
                try:
                    sals = self.gdb.decode_line('"%s":%d' % (path.replace('\\', '/'), line))[1] or ()
                except self.gdb.error:
                    continue  # no code on this line
                found += [sal.symtab for sal in sals if sal.symtab is not None and sal.symtab not in found]
        return self.symtabs_of[path]

    def jumps(self, fn):
        """The addresses of a function's return instructions, and (from, to) of its jumps back, which make loops."""
        code = self.gdb.newest_frame().architecture().disassemble(fn.low, fn.high - 1)
        return find_jumps((i['addr'], i['asm']) for i in code)

    def variables(self, fn, pc, fp):
        """The variables in scope at an address, outer blocks first. The program is stopped there."""
        gdb = self.gdb
        frame = gdb.newest_frame()
        blocks = []
        block = gdb.block_for_pc(pc)
        while block is not None:
            if block.function is not None:
                blocks = blocks if block.start == fn.low else []  # not the variables of a function inlined here
            if block.start != fn.low or block.function is not None or block.end <= fn.high:
                blocks.append(block)
            if block.start == fn.low and block.function is not None:
                break
            block = block.superblock
        out = []
        for block in reversed(blocks):
            for sym in block:
                if not (sym.is_variable or sym.is_argument) or not re.match(r'(?!__)[A-Za-z_]\w*$', sym.name or ''):
                    continue
                try:
                    value = sym.value(frame) if sym.needs_frame else sym.value()
                    t = self.type(sym.type)
                    at = int(value.address.address if t.kind == 'ref' else value.address)
                except (gdb.error, TypeError, AttributeError):
                    continue  # no place in memory
                static = not sym.needs_frame
                out.append(Var(sym.name, t, at if static else at - fp, sym.line, block.start, sym.is_argument, static,
                               t.kind == 'class' and not static and (sym.is_argument or t is fn.result)))
        return out

    def globals(self):
        gdb = self.gdb
        out, seen = [], set()
        for path in self.job['files']:
            for symtab in self.symtabs(path):
                for block in (symtab.global_block(), symtab.static_block()):
                    for sym in block:
                        if not sym.is_variable or sym.name in seen or 'lens_' in sym.name or same_path(sym.symtab.fullname()) not in self.user_files:
                            continue
                        seen.add(sym.name)
                        try:
                            value = sym.value()
                            t = self.type(sym.type)
                            out.append((re.sub(r'\[abi:\w+\]', '', sym.name), t, int(value.address.address if t.kind == 'ref' else value.address)))
                        except (gdb.error, TypeError, AttributeError):
                            pass
        return out

    def type(self, t):
        gdb = self.gdb
        t = t.strip_typedefs().unqualified()
        code = t.code
        text = str(t)
        key = (text, t.sizeof if code not in (gdb.TYPE_CODE_FUNC, gdb.TYPE_CODE_VOID) else 0)
        if '{...}' in text:
            key += (len(self.types),)  # no name: another type can look the same
        if key in self.types:
            return self.types[key]
        name = clean_type(t.name or text)
        if code == gdb.TYPE_CODE_PTR:
            out = self.types[key] = T('ptr', name, PTR)
            out.target = self.type(t.target())
            out.name = out.target.name + '*'
            return out
        if code in (gdb.TYPE_CODE_REF, gdb.TYPE_CODE_RVALUE_REF):
            out = self.types[key] = T('ref', name, PTR)
            out.target = self.type(t.target())
            out.name = out.target.name + '&'
            return out
        if code == gdb.TYPE_CODE_ARRAY:
            low, high = t.range()
            target = self.type(t.target())
            out = T('array', target.name + '[]', t.sizeof, target, high - low + 1)
        elif code in (gdb.TYPE_CODE_STRUCT, gdb.TYPE_CODE_UNION):
            out = T('class', name, t.sizeof, load=lambda: self.layout(t))
            out.is_std = (t.name or '').startswith(('std::', '__gnu_cxx::'))
            out.native = t
            self.types[key] = out
            for i in range(4):
                try:
                    arg = t.template_argument(i)
                except (gdb.error, RuntimeError, IndexError):
                    break
                if isinstance(arg, gdb.Type):
                    out.targs.append(self.type(arg))
        elif code == gdb.TYPE_CODE_ENUM:
            out = T('enum', name, t.sizeof)
            out.values = {f.enumval: f.name.rpartition('::')[2] for f in t.fields()}
        elif code == gdb.TYPE_CODE_BOOL:
            out = T('bool', 'bool', t.sizeof)
        elif code == gdb.TYPE_CODE_FLT:
            out = T('float', name, t.sizeof)
        elif code in (gdb.TYPE_CODE_INT, gdb.TYPE_CODE_CHAR):
            is_char = code == gdb.TYPE_CODE_CHAR or re.search(r'\bchar\b', text)
            out = T('char' if is_char else 'int', name, t.sizeof, signed='unsigned' not in text and not text.startswith('char'))
            if is_char and 'unsigned' not in text:
                out.signed = True
        elif code == gdb.TYPE_CODE_VOID:
            out = T('void', 'void')
        elif code in (gdb.TYPE_CODE_FUNC, gdb.TYPE_CODE_METHOD):
            out = T('func', 'function')
        else:
            out = T('other', name, t.sizeof)
        self.types[key] = out
        return out

    def layout(self, t):
        out = []
        for f in t.fields():
            try:
                bits = f.bitpos
            except AttributeError:
                continue  # static: it isn't in the object
            if not isinstance(bits, int):
                continue
            ft = self.type(f.type)
            size = f.bitsize if f.bitsize and f.bitsize != ft.size * 8 else 0
            start = bits // 8 if not size else bits // 8 // ft.size * ft.size
            out.append((f.name or '', start, ft, f.is_base_class, (bits - start * 8, size) if size else None))
        return out

    def virtual_bases(self, t, address):
        """[(T, offset)]: the base classes an object of this class shares; where they are is only known for an object."""
        if t.virtual is None:
            t.virtual = [f for f in t.native.fields() if f.is_base_class and not isinstance(getattr(f, 'bitpos', None), int)]
        if not t.virtual:
            return []
        value = self.gdb.Value(address).cast(t.native.pointer()).dereference()
        return [(self.type(f.type), int(value[f].address) - address) for f in t.virtual]

    def sections(self):
        """[(name, start, end)] of the program's own file in memory."""
        text = self.gdb.execute('info files', to_string=True)
        return [(m.group(3), int(m.group(1), 16), int(m.group(2), 16)) for m in re.finditer(r'(0x[0-9a-f]+) - (0x[0-9a-f]+) is (\S+)[ \t]*$', text, re.M)]

    def type_named(self, name):
        try:
            return self.type(self.gdb.lookup_type(name))
        except self.gdb.error:
            return None

    def address_of(self, symbol):
        try:
            return int(self.gdb.parse_and_eval("(unsigned long long)&'%s'" % symbol))
        except self.gdb.error:
            return None

    def symbol_at(self, address):
        text = self.gdb.execute('info symbol %d' % address, to_string=True)
        m = re.match(r'(.*?)(?: \+ \d+)?(?: in section .*)?\s*$', text)
        return '' if text.startswith('No symbol') else m.group(1)

    def go(self):
        self.reason = None
        try:
            self.gdb.execute('continue', to_string=True)
        except self.gdb.error:
            if self.over is None:
                raise
        if self.over is not None:
            return 'exit'
        return self.reason or 'stop'

    def in_main_thread(self):
        return self.gdb.selected_thread().num == 1

    def register(self, name):
        return int(self.gdb.newest_frame().read_register(name)) & (1 << 64) - 1

    def pc(self):
        return self.gdb.newest_frame().pc()

    def vector(self, i):
        """The low 16 bytes of a floating-point register."""
        v = self.gdb.newest_frame().read_register(('v%d' if self.arm else 'xmm%d') % i)
        whole = v['q']['u'] if self.arm else v['uint128']
        return (int(whole) & (1 << 128) - 1).to_bytes(16, 'little')

    def read(self, address, size):
        try:
            return bytes(self.inferior.read_memory(address, size))
        except (self.gdb.error, OverflowError, ValueError):
            return None

    def call(self, expression):
        for b in self.breakpoints.values():
            b.enabled = False
        try:
            return int(self.gdb.parse_and_eval(expression))
        except self.gdb.error:
            return None
        finally:
            for b in self.breakpoints.values():
                b.enabled = True

    def set_breakpoints(self, addresses):
        for a in addresses:
            self.breakpoints[a] = self.gdb.Breakpoint('*%d' % a, internal=True)
            self.breakpoints[a].silent = True

    def remove_breakpoint(self, address):
        self.breakpoints.pop(address).delete()

    def clear(self):
        for a in list(self.breakpoints):
            self.remove_breakpoint(a)

    def leave(self):
        os._exit(0)


class Lldb:
    def __init__(self, job):
        import lldb
        self.lldb = lldb
        self.job = job
        self.types = {}
        self.breakpoints = {}  # address -> its number
        self.over = None
        self.windows = False
        self.debugger = lldb.debugger if getattr(lldb, 'debugger', None) else lldb.SBDebugger.Create()
        self.debugger.SetAsync(False)
        self.target = self.debugger.CreateTarget(job['exe'])
        self.arm = self.target.GetTriple().split('-')[0] in ('arm64', 'aarch64', 'arm64e')
        self.fp_name = 'x29' if self.arm else 'rbp'
        main = self.target.BreakpointCreateByName('main', self.target.GetExecutable().GetFilename())
        info = lldb.SBLaunchInfo([])
        info.SetWorkingDirectory(job['cwd'])
        info.SetEnvironmentEntries(['%s=%s' % kv for kv in os.environ.items()], True)
        error = lldb.SBError()
        self.process = self.target.Launch(info, error)
        if not error.Success():
            raise RuntimeError(str(error))
        self.target.BreakpointDelete(main.GetID())
        self.pid = self.process.GetProcessID()
        self.thread = self.process.GetSelectedThread()
        if self.process.GetState() == lldb.eStateExited:
            self.over = self.process.GetExitStatus()
        self.main_thread = self.thread.GetThreadID()

    def functions(self):
        module = self.target.GetModuleAtIndex(0)
        by_path = {same_path(p): p for p in self.job['files']}
        lines = {}
        for cu in module.compile_unit_iter():
            for entry in cu:
                spec = entry.GetFileSpec()
                path = by_path.get(same_path(os.path.join(spec.GetDirectory() or '', spec.GetFilename() or '')))
                address = entry.GetStartAddress()
                at = address.GetLoadAddress(self.target)
                # The last entry of a file only marks where its code ends, which can be where another file's starts.
                if path and entry.GetLine() and entry.GetEndAddress().GetLoadAddress(self.target) != at:
                    lines.setdefault(at, (path, entry.GetLine(), address))
        out = {}
        for pc in sorted(lines):
            path, line, address = lines[pc]
            f = address.GetFunction()
            if not f.IsValid():
                continue
            low = f.GetStartAddress().GetLoadAddress(self.target)
            if low not in out:
                out[low] = (f, path, [])
            if out[low][1] == path:
                out[low][2].append((pc, line))
        found = []
        for low, (f, path, table) in out.items():
            name = f.GetDisplayName() or f.GetName()
            if name.startswith('_GLOBAL_') or name.startswith('__cxx_global'):
                continue
            fn = Function(name, low, f.GetEndAddress().GetLoadAddress(self.target), path, table, f.GetStartAddress().GetLineEntry().GetLine())
            fn.result = self.type(f.GetType().GetFunctionReturnType())
            fn.sb = f
            found.append(fn)
        return found

    def jumps(self, fn):
        return find_jumps((i.GetAddress().GetLoadAddress(self.target), i.GetMnemonic(self.target) + ' ' + i.GetOperands(self.target)) for i in fn.sb.GetInstructions(self.target))

    def variables(self, fn, pc, fp):
        frame = self.frame()
        out = []
        blocks = []
        block = frame.GetBlock()
        while block.IsValid():
            blocks.append(block)
            if block.GetParent().IsValid() and not block.IsInlined():
                block = block.GetParent()
            else:
                break
        for block in reversed(blocks):
            begin = block.GetRangeStartAddress(0).GetLoadAddress(self.target) if block.GetNumRanges() else fn.low
            for v in block.GetVariables(frame, True, True, True, self.lldb.eNoDynamicValues):
                name = v.GetName() or ''
                static = v.GetValueType() == self.lldb.eValueTypeVariableStatic
                name = name.rpartition('::')[2] if static else name
                if not re.match(r'(?!__)[A-Za-z_]\w*$', name):
                    continue
                v.SetPreferSyntheticValue(False)
                t = self.type(v.GetType())
                at = v.GetLoadAddress()
                if at in (0, self.lldb.LLDB_INVALID_ADDRESS):
                    continue
                param = v.GetValueType() == self.lldb.eValueTypeVariableArgument
                out.append(Var(name, t, at if static else at - fp, v.GetDeclaration().GetLine(), begin, param, static, t.kind == 'class' and not static and (param or t is fn.result)))
        return out

    def globals(self):
        out = []
        files = {same_path(p) for p in self.job['files']}
        for v in self.target.FindGlobalVariables('.*', 5000, self.lldb.eMatchTypeRegex):
            spec = v.GetDeclaration().GetFileSpec()
            if same_path(os.path.join(spec.GetDirectory() or '', spec.GetFilename() or '')) not in files:
                continue
            if v.GetValueType() == self.lldb.eValueTypeVariableStatic and v.GetName() and '(' in v.GetName():
                continue  # inside a function: shown with its variables
            v.SetPreferSyntheticValue(False)
            at = v.GetLoadAddress()
            if at != self.lldb.LLDB_INVALID_ADDRESS:
                out.append((v.GetName(), self.type(v.GetType()), at))
        return out

    def type(self, t):
        lldb = self.lldb
        t = t.GetCanonicalType().GetUnqualifiedType()
        text = t.GetName() or ''
        key = (text, t.GetByteSize())
        if '(anonymous' in text or '(unnamed' in text or '(lambda' in text:
            key = (text, t.GetByteSize(), len(self.types))  # another type can have the same "name"
        if key in self.types:
            return self.types[key]
        kind = t.GetTypeClass()
        name = clean_type(text)
        size = t.GetByteSize()
        if kind == lldb.eTypeClassPointer or kind == lldb.eTypeClassReference:
            out = self.types[key] = T('ptr' if kind == lldb.eTypeClassPointer else 'ref', name, PTR)
            out.target = self.type(t.GetPointeeType() if kind == lldb.eTypeClassPointer else t.GetDereferencedType())
            out.name = out.target.name + ('*' if kind == lldb.eTypeClassPointer else '&')
            return out
        if kind == lldb.eTypeClassArray:
            target = self.type(t.GetArrayElementType())
            out = T('array', target.name + '[]', size, target, size // target.size if target.size else 0)
        elif kind in (lldb.eTypeClassStruct, lldb.eTypeClassClass, lldb.eTypeClassUnion):
            out = self.types[key] = T('class', name, size, load=lambda: self.layout(t))
            out.is_std = text.startswith(('std::', '__gnu_cxx::'))
            out.native = t
            for i in range(min(4, t.GetNumberOfTemplateArguments())):
                if t.GetTemplateArgumentKind(i) == lldb.eTemplateArgumentKindType:
                    out.targs.append(self.type(t.GetTemplateArgumentType(i)))
        elif kind == lldb.eTypeClassEnumeration:
            out = T('enum', name, size)
            out.values = {m.GetValueAsSigned(): m.GetName() for m in t.GetEnumMembers()}
        elif kind == lldb.eTypeClassBuiltin:
            basic = t.GetBasicType()
            if basic == lldb.eBasicTypeVoid:
                out = T('void', 'void')
            elif basic == lldb.eBasicTypeBool:
                out = T('bool', 'bool', size)
            elif basic in (lldb.eBasicTypeFloat, lldb.eBasicTypeDouble, lldb.eBasicTypeLongDouble):
                out = T('float', name, size)
            else:
                out = T('char' if re.search(r'\bchar\b', text) else 'int', name, size, signed='unsigned' not in text)
        elif kind == lldb.eTypeClassFunction:
            out = T('func', 'function')
        else:
            out = T('other', name, size)
        self.types[key] = out
        return out

    def layout(self, t):
        out = []
        shared = {t.GetVirtualBaseClassAtIndex(i).GetName() for i in range(t.GetNumberOfVirtualBaseClasses())}
        for i in range(t.GetNumberOfDirectBaseClasses()):
            m = t.GetDirectBaseClassAtIndex(i)
            if m.GetName() in shared:
                continue
            out.append((m.GetName() or '', m.GetOffsetInBytes(), self.type(m.GetType()), True, None))
        for i in range(t.GetNumberOfFields()):
            m = t.GetFieldAtIndex(i)
            ft = self.type(m.GetType())
            size = m.GetBitfieldSizeInBits() if m.IsBitfield() else 0
            bits = m.GetOffsetInBits()
            start = bits // 8 if not size else bits // 8 // ft.size * ft.size
            out.append((m.GetName() or '', start, ft, False, (bits - start * 8, size) if size else None))
        if t.IsPolymorphicClass() and not any(b[3] and self.has_table(b[2]) for b in out):
            out.insert(0, ('_vptr', 0, T('ptr', 'void*', PTR, T('void', 'void')), False, None))
        return out

    @staticmethod
    def has_table(t):
        return any(name.startswith('_vptr') or base and Lldb.has_table(ft) for name, _, ft, base, _ in t.fields)

    def virtual_bases(self, t, address):
        if t.virtual is None:
            t.virtual = [t.native.GetVirtualBaseClassAtIndex(i).GetName() for i in range(t.native.GetNumberOfVirtualBaseClasses())]
        out = []
        if t.virtual:
            value = self.target.CreateValueFromAddress('it', self.lldb.SBAddress(address, self.target), t.native)
            value.SetPreferSyntheticValue(False)
            for child in value:
                if child.GetType().GetName() in t.virtual and child.GetLoadAddress() != self.lldb.LLDB_INVALID_ADDRESS:
                    out.append((self.type(child.GetType()), child.GetLoadAddress() - address))
        return out

    def sections(self):
        out = []

        def walk(section):
            at = section.GetLoadAddress(self.target)
            if section.GetNumSubSections():
                for i in range(section.GetNumSubSections()):
                    walk(section.GetSubSectionAtIndex(i))
            elif at != self.lldb.LLDB_INVALID_ADDRESS:
                out.append((section.GetName(), at, at + section.GetByteSize()))
        module = self.target.GetModuleAtIndex(0)
        for i in range(module.GetNumSections()):
            walk(module.GetSectionAtIndex(i))
        return out

    def type_named(self, name):
        t = self.target.FindFirstType(name)
        return self.type(t) if t.IsValid() else None

    def address_of(self, symbol):
        for context in self.target.FindSymbols(symbol):
            at = context.GetSymbol().GetStartAddress().GetLoadAddress(self.target)
            if at != self.lldb.LLDB_INVALID_ADDRESS:
                return at
        return None

    def symbol_at(self, address):
        s = self.target.ResolveLoadAddress(address).GetSymbol()
        return s.GetDisplayName() or s.GetName() or '' if s.IsValid() else ''

    def set_breakpoints(self, addresses):
        for a in addresses:
            self.breakpoints[a] = self.target.BreakpointCreateByAddress(a).GetID()

    def remove_breakpoint(self, address):
        self.target.BreakpointDelete(self.breakpoints.pop(address))

    def clear(self):
        self.target.DeleteAllBreakpoints()

    def frame(self):
        return self.thread.GetFrameAtIndex(0)

    def go(self):
        lldb = self.lldb
        self.process.Continue()
        state = self.process.GetState()
        if state != lldb.eStateStopped:
            self.over = self.process.GetExitStatus()
            return 'exit'
        self.thread = self.process.GetSelectedThread()
        for t in self.process:  # whichever thread stopped at a breakpoint
            if t.GetStopReason() in (lldb.eStopReasonBreakpoint, lldb.eStopReasonSignal, lldb.eStopReasonException):
                self.thread = t
                break
        reason = self.thread.GetStopReason()
        if reason == lldb.eStopReasonSignal:
            return self.process.GetUnixSignals().GetSignalAsCString(self.thread.GetStopReasonDataAtIndex(0)) or 'SIGABRT'
        if reason == lldb.eStopReasonException:  # macOS: EXC_BAD_ACCESS and the like
            text = self.thread.GetStopDescription(200) or ''
            return 'SIGFPE' if 'ARITHMETIC' in text else 'SIGILL' if 'INSTRUCTION' in text or 'BREAKPOINT' in text else 'SIGSEGV'
        return 'stop'

    def in_main_thread(self):
        return self.thread.GetThreadID() == self.main_thread

    def register(self, name):
        return self.frame().FindRegister(name).GetValueAsUnsigned()

    def pc(self):
        return self.frame().GetPC()

    def vector(self, i):
        data = self.frame().FindRegister(('v%d' if self.arm else 'xmm%d') % i).GetData()
        return bytes(data.ReadRawData(self.lldb.SBError(), 0, 16))

    def read(self, address, size):
        error = self.lldb.SBError()
        data = self.process.ReadMemory(address, size, error) if address and size > 0 else None
        return data if data is not None and error.Success() and len(data) == size else None

    def call(self, expression):
        options = self.lldb.SBExpressionOptions()
        options.SetIgnoreBreakpoints(True)
        options.SetTimeoutInMicroSeconds(500_000)
        value = self.frame().EvaluateExpression(expression, options)
        return value.GetValueAsUnsigned() if value.GetError().Success() else None

    def leave(self):
        self.process.Kill()
        os._exit(0)


# ------------------------------------------------------------------ memory the program asked for

class Memory:
    """Every new and delete so far, from the log lens_runtime.cpp keeps inside the program."""

    def __init__(self, debugger):
        self.debugger = debugger
        self.count_at = debugger.address_of('lens_count')
        self.log_at = debugger.address_of('lens_log')
        self.read_so_far = 0
        self.serial = 0
        self.blocks = {}  # address -> (size, serial, made with new[])
        self.starts = []
        self.deleted = {}  # address -> size

    def update(self):
        raw = self.debugger.read(self.count_at, 8) if self.count_at else None
        count = struct.unpack('<Q', raw)[0] if raw else 0
        if count <= self.read_so_far:
            return
        data = self.debugger.read(self.log_at + self.read_so_far * 24, (count - self.read_so_far) * 24)
        self.read_so_far = count
        for op, at, size in struct.iter_unpack('<QQQ', data or b''):
            if op:
                self.serial += 1
                if at not in self.blocks:
                    bisect.insort(self.starts, at)
                self.blocks[at] = (size, self.serial, op == 2)
                self.deleted.pop(at, None)
            elif at in self.blocks:
                self.deleted[at] = self.blocks.pop(at)[0]
                del self.starts[bisect.bisect_left(self.starts, at)]

    def block(self, address):
        """The block an address is in: (its start, size, serial, new[]?), or None."""
        i = bisect.bisect_right(self.starts, address) - 1
        if i < 0:
            return None
        start = self.starts[i]
        size, serial, many = self.blocks[start]
        return (start, size, serial, many) if address < start + max(size, 1) else None

    def is_deleted(self, address):
        return any(start <= address < start + max(size, 1) for start, size in self.deleted.items())


# ------------------------------------------------------------------ the tracer

class Tracer:
    def __init__(self, job, debugger):
        self.job = job
        self.d = debugger
        self.memory = Memory(debugger)
        self.end = 'finished'
        self.steps = []
        self.calls = []
        self.next_call = 1
        self.recording = not job.get('test')
        self.out_file = open(job['output'], 'rb')
        self.out_bytes = 0
        self.out_units = 0
        self.ids = {}  # (which memory, address) -> [(T, the object's number)]
        self.last_id = 0
        self.shown = {}  # number -> (T, address, block serial): objects seen so far, to spot leaks
        self.tables = {}  # vtable address -> (the object's real T, offset)
        self.variables = {}  # address of a line -> its variables
        self.trivial = {}
        self.elsewhere = {}  # address -> how often another thread stopped there
        self.catches = {}  # (file, line of a catch) -> the last line of its block, or None if it isn't a catch
        self.rows = {}  # address -> (its bytes, T, the cells they were last described as)

        self.unwinding = False
        self.pending = None  # index of the step that showed an exception, until we see where it lands
        self.exception = None  # its text
        self.messages = {}  # address of a thrown object -> (its type, its message)
        self.prev_frames, self.prev_heap, self.prev_statics, self.prev_dbs = {}, {}, '', ''
        self.queue = []
        self.places = None
        self.leaked = set()  # serials of blocks that are lost for good
        self.scanning = 0  # seconds spent looking for pointers to blocks

        self.slots, self.databases = [], {}  # sqlite3** given to sqlite3_open; open sqlite3* -> (its last contents, their JSON, its name)

    # -------------------------------------------------------------- running

    def prepare(self):
        d = self.d
        self.at = {}  # address -> (function, line)
        self.ends = {}  # address of a return instruction -> function
        self.functions = [f for f in d.functions() if self.written(f)]
        self.special = {}
        self.first_at = {}  # (function, line) -> the first address with a stop for it
        own = {f.cls for f in self.functions if f.name.startswith('~')}
        self.with_destructor = {c for c in own if c}
        for fn in self.functions:
            fn.brace = fn.last if fn.last > fn.first and self.text(fn, fn.last).startswith('}') else None
            before = None
            returns, back = d.jumps(fn)
            loops = {}  # a loop all on one line -> where each round starts
            for start, to in back:
                line = fn.line_of(start)
                if to > fn.low and line == fn.line_of(to) and re.search(r'\b(for|while|do)\b.*[;}]\s*(//.*|/\*.*)?$', self.text(fn, line)):
                    loops.setdefault(line, []).append(to)
            rest = [l for a, l in fn.lines if a != fn.low]
            again = fn.constructor and rest[:1] == [fn.first] and next((i for i, l in enumerate(rest) if l != fn.first), None)
            again = again and fn.first in rest[again:]  # Clang: first "int size = 0;" above it, then the constructor's own line
            for pc, line in fn.lines:
                if pc == fn.low or again and before is None and line == fn.first:
                    continue  # setting up the call: its parameters aren't in place yet
                if line == fn.first and fn.last > fn.first and not fn.constructor and pc != fn.lines[-1][0]:
                    continue  # the rest of "int main() {"
                if line != fn.brace and END_OF_BLOCK.fullmatch(self.text(fn, line)):
                    continue  # stopping takes time, above all on a Mac, and there's nothing to show there
                if line == before and line != fn.brace:
                    continue  # another part of the same line: one stop is enough
                before = line
                self.at[pc] = (fn, line)
                self.first_at.setdefault((fn, line), pc)
            for line, starts in loops.items():
                self.at.update((pc, (fn, line)) for pc in starts)
            for pc in returns:
                self.ends[pc] = fn
        for name, handler in (('__cxa_throw', self.on_throw), ('__cxa_rethrow', self.on_rethrow), ('__cxa_begin_catch', self.on_catch),
                              ('lens_begin', self.on_begin), ('lens_end', self.on_end), ('sqlite3_open', self.on_open),
                              ('sqlite3_open_v2', self.on_open), ('sqlite3_close', self.on_close), ('sqlite3_close_v2', self.on_close)):
            address = d.address_of(name)
            if address:
                self.special[address] = handler
        d.set_breakpoints(sorted(set(self.at) | set(self.ends) | set(self.special)))
        self.globals = [(n, t, a) for n, t, a in d.globals() if t.kind != 'func' and 'lens_' not in n]
        log = self.memory.log_at or 0
        sections = d.sections()
        self.own_memory = [(a, b) for _, a, b in sections]
        # Where global and static variables are, without the log of every new and delete.
        self.data = [(x, y) for n, a, b in sections if re.match(r'(__DATA.*)?\.?_*(data|bss|common)$', n)
                     for x, y in ((a, min(b, log)), (max(a, log + LOG_SIZE), b)) if x < y] if log else []
        self.deadline = time.monotonic() + self.job['seconds']
        self.stack_top = self.stack_pointer() + (1 << 20)
        self.stack_start = max(self.stack_pointer(), d.register(d.fp_name)) + 256
        try:
            self.group = d.pid if os.getpgid(d.pid) == d.pid else None
        except (AttributeError, OSError):
            self.group = None

        def watchdog():  # for a line that never ends by itself, like sleep(100)
            time.sleep(self.job['seconds'] + 0.3)
            self.end = 'timeout'
            try:
                os.kill(d.pid, getattr(signal, 'SIGKILL', signal.SIGTERM))
            except OSError:
                pass
            time.sleep(2)
            self.finish()
        threading.Thread(target=watchdog, daemon=True).start()

    def run(self):
        d = self.d
        reason = 'stop'  # it is stopped at main's first line now
        while True:
            reason = reason or d.go()
            if reason == 'exit':
                return
            if time.monotonic() > self.deadline:
                self.end = 'timeout'
                return
            if len(self.steps) >= MAX_STEPS:
                self.end = 'step_limit'
                return
            stopped, reason = reason, None
            if stopped != 'stop':
                if self.on_signal(stopped):
                    return
                continue
            pc = d.pc()
            if not d.in_main_thread():
                self.elsewhere[pc] = self.elsewhere.get(pc, 0) + 1
                if self.elsewhere[pc] == 20 and pc not in self.special:
                    d.remove_breakpoint(pc)  # only the main thread is shown: let the others work at full speed
                continue
            if pc in self.special:
                self.special[pc]()
            elif not self.recording:
                continue
            elif pc in self.ends:
                if self.on_return(self.ends[pc]):
                    return
            elif pc in self.at:
                self.on_line(pc, *self.at[pc])
                if len(self.calls) > MAX_DEPTH:
                    self.end = 'too_deep'
                    return

    def stack_pointer(self):
        return self.d.register('sp' if self.d.arm else 'rsp')

    sources = {}

    def written(self, fn):
        """Is it in the source? The compiler adds constructors, destructors and operator= of its own."""
        if fn.name == 'lambda' and re.match(r'(TEST|SCENARIO)\w*\s*\(', self.text(fn, fn.first)):
            return False  # part of how lens_test.h runs a test
        if fn.name.lstrip('~') != fn.cls and fn.name != 'operator=':
            return True
        text = ' '.join(self.text(fn, l) for l in range(max(1, fn.first - 1), fn.first + 2))
        return re.search(re.escape(fn.name) + r'\s*(<[^;{}]*>)?\s*\((?![^;{}]*=\s*default)', text) is not None

    def text(self, fn, line):
        if fn.file not in self.sources:
            with open(fn.file, encoding='utf-8', errors='replace') as f:
                self.sources[fn.file] = f.read().split('\n')
        lines = self.sources[fn.file]
        return lines[line - 1].strip() if line <= len(lines) else ''

    def on_begin(self):
        self.recording = True

    def on_end(self):
        self.recording = not self.job.get('test')

    def call_for(self, fn, fp):
        """The running call this stop belongs to; a new one if the program just made it."""
        calls = self.calls
        while calls and calls[-1].fp < fp:
            calls.pop()  # it ended without its return being seen: an exception went through it
        if calls and calls[-1].fp == fp and calls[-1].fn is fn:
            return calls[-1]
        if calls and calls[-1].fp == fp:
            calls.pop()
        if not self.d.windows:  # what the caller's own frame pointer says is more certain
            raw = self.d.read(fp, 8)
            caller = struct.unpack('<Q', raw)[0] if raw else 0
            for i in range(len(calls) - 1, -1, -1):
                if calls[i].fp == caller:
                    del calls[i + 1:]
                    break
        if not calls and fn.name != 'main' and not self.job.get('test'):
            return None  # building a global variable, before main
        call = Call(self.next_call, fn, fp)
        self.next_call += 1
        if self.d.arm:
            call.result_at = self.d.register('x8')
        calls.append(call)
        return call

    def on_line(self, pc, fn, line):
        call = self.call_for(fn, self.d.register(self.d.fp_name))
        if call is None:
            return
        if line != call.line and pc != self.first_at[(fn, line)] and any(
                v.line == line and v.type.kind == 'array' and v.type.target.kind == 'class' for v in self.variables_at(call, pc)):
            return  # back at "string names[2];": the end of its block, where the strings are destroyed
        if call.closing:
            if line == fn.brace:
                return  # cleaning up after its closing brace
            call.closing = None  # only a temporary object was cleaned up there
            call.before, call.line, call.start, call.visited = call.resume
        self.update_variables(call, pc, line)
        if line == call.line and pc not in call.visited:
            call.visited.add(pc)  # further along the same line
            return
        if line == call.line and pc != call.start and not re.search(r'\b(for|while|do)\b', self.text(fn, line)):
            return  # going round inside one statement, like cleaning up the parts of a list
        if line != fn.brace and END_OF_BLOCK.fullmatch(self.text(fn, line)):
            return  # the end of a block, where its objects are destroyed, or of a call with a lambda in it
        call.resume = call.before, call.line, call.start, call.visited
        call.visited = {pc}
        call.before, call.line, call.start = call.line, line, pc
        self.update_variables(call, pc, line)
        if self.pending is not None:
            self.unwinding = True  # something will catch it, or this destructor wouldn't be running
        if line == fn.brace:
            if call.before and re.search(r'\breturn\b', self.text(fn, call.before)):
                call.line = call.before  # the line with the return, not the brace after it
            call.closing = self.look()  # shown when it returns, with what it returns
            return
        self.add_step('line', self.look())

    def variables_at(self, call, pc):
        if pc not in self.variables:
            self.variables[pc] = self.d.variables(call.fn, pc, call.fp)
        return self.variables[pc]

    def update_variables(self, call, pc, line):
        self.variables_at(call, pc)
        live = set()
        closing = line == call.fn.brace  # nothing new is declared there
        for v in self.variables[pc]:
            key = (v.block, v.name, v.line)
            if v.name == 'this' and call.fn.name == 'lambda' or not v.param and not self.in_catch(call.fn, v, line):
                continue
            if v.param or v.static or key in call.live or not closing and (line > v.line or call.line == v.line and line != v.line):
                live.add(key)
            if v.each_call and key not in call.addresses:
                for fresh in self.d.variables(call.fn, pc, call.fp):
                    if fresh.each_call:
                        call.addresses[(fresh.block, fresh.name, fresh.line)] = call.fp + fresh.offset
        call.live = live | call.live if closing else live
        call.pc = pc

    def in_catch(self, fn, v, line):
        """False for a variable of "catch (...)" outside the block it belongs to."""
        key = (fn.file, v.line)
        if key not in self.catches:
            end, depth = None, 0
            text = self.text(fn, v.line)
            if re.search(r'\bcatch\s*\(', text):
                text = text[text.index('catch'):]
                for end in range(v.line, fn.last + 1):
                    code = re.sub(r'"(\\.|[^"\\])*"|\'(\\.|[^\'\\])\'|//.*', '', text)
                    depth += code.count('{') - code.count('}')
                    if depth <= 0 and '}' in code:
                        break
                    text = self.text(fn, end + 1)
            self.catches[key] = end
        end = self.catches[key]
        return end is None or v.line <= line <= end

    def on_return(self, fn):
        calls = self.calls
        if not calls or calls[-1].fn is not fn:
            return False
        call = calls[-1]
        look = call.closing or self.look(ending=True)
        self.floor = self.stack_pointer()  # the call's own variables are gone now
        result = self.result(fn, call)
        if result is not None:
            look['frames'][-1] = (call.id, look['frames'][-1][1] + ',"ret":' + result)
            self.describe_queue(look['heap'])
        elif fn.result.kind == 'void' or fn.constructor or fn.name.startswith('~'):
            look['frames'][-1] = (call.id, look['frames'][-1][1] + ',"ret":null')
        self.add_step('return', look, line=call.line)
        calls.pop()
        return not calls and not self.job.get('test')

    # -------------------------------------------------------------- what a call returned

    def result(self, fn, call):
        t, d = fn.result, self.d
        if t.kind in ('void', 'func', 'other') or fn.constructor or fn.name.startswith('~'):
            return None
        whole = lambda name: d.register(name).to_bytes(8, 'little')
        first, second = ('x0', 'x1') if d.arm else ('rax', 'rdx')
        if t.kind == 'float':
            return self.value(t, d.vector(0), 0, 0) if t.size in (4, 8) else None
        off = 0
        if t.kind != 'class':
            return self.value(t, whole(first), 0, 0)
        limit = t.size in (1, 2, 4, 8) if d.windows else t.size <= 16
        parts = self.leaves(t)
        floats = {p[1].size for p in parts} if all(p[1].kind == 'float' for p in parts) else set()
        if self.is_trivial(t) and d.arm and len(floats) == 1 and len(parts) <= 4:
            size = floats.pop()
            data = b''.join(d.vector(i)[:size] for i in range(len(parts)))
        elif self.is_trivial(t) and limit:
            data, ints, vectors = b'', [whole(first), whole(second)], [] if d.arm else [d.vector(0)[:8], d.vector(1)[:8]]
            for part in range(0, t.size, 8):
                inside = [p for p in parts if part <= p[0] < part + 8]
                sse = not d.arm and not d.windows and inside and all(p[1].kind == 'float' for p in inside)
                data += (vectors if sse else ints).pop(0)
        else:
            address = call.result_at if d.arm else d.register(first)
            data = d.read(address, t.size)
            return self.value(t, data, 0, address) if data else None
        if t.std == 'optional':
            has, held = t.find('_M_engaged', '__engaged_'), t.find('_M_value', '__val_')
            if not has or not held:
                return None
            if not data[has[0]]:
                return plain('nullopt')
            off, t = held
            if t.kind != 'class':
                return self.value(t, data, off, 0)
        text = self.small(t, data, off) or self.describe(t, data, off, call.fp + off)
        if text.startswith('{"kind"'):  # it only exists in registers: give it a number of its own
            number = self.number(('result', call.id), 0, t)
            self.extra[number] = text
            return '{"k":"r","id":%d}' % number
        return plain(text)

    extra = {}

    def leaves(self, t, base=0):
        out = []
        for _, off, ft, _, _ in t.fields:
            if ft.kind == 'class':
                out += self.leaves(ft, base + off)
            elif ft.kind == 'array':
                for i in range(min(ft.count, 16)):
                    at = base + off + i * ft.target.size
                    out += self.leaves(ft.target, at) if ft.target.kind == 'class' else [(at, ft.target)]
            else:
                out.append((base + off, ft))
        return out

    def is_trivial(self, t):
        """Can it be copied byte by byte? (Otherwise it's returned through memory.)"""
        if t.name not in self.trivial:
            self.trivial[t.name] = not (t.std in LIBRARY and t.std not in ('array', 'pair', 'optional') or t.std in ('string', 'function', 'tuple')
                                        or t.name in self.with_destructor or not t.is_std and self.copies_itself(t) or any(
                name.startswith('_vptr') or ft.kind == 'class' and not self.is_trivial(ft) for name, _, ft, _, _ in t.fields))
        return self.trivial[t.name]

    def copies_itself(self, t):
        """Does it have a copy or move constructor of its own, like "Fraction(const Fraction &other)"?"""
        if self.source is None:
            parts = []
            for path in self.job['files']:
                with open(path, encoding='utf-8', errors='replace') as f:
                    parts.append(f.read())
            self.source = '\n'.join(parts)
        name = re.escape(re.sub(r'<.*', '', t.name).rpartition('::')[2])
        return re.search(r'\b%s\s*\(\s*(const\s+)?%s\s*(<[^()]*>\s*)?(const\s*)?&&?\s*\w*\s*\)(?!\s*(noexcept\s*)?=\s*(default|delete)\b)' % (name, name), self.source) is not None

    source = None

    # -------------------------------------------------------------- exceptions

    def on_throw(self):
        if not self.calls or not self.recording:
            return
        d = self.d
        args = ('x0', 'x1') if d.arm else ('rcx', 'rdx') if d.windows else ('rdi', 'rsi')
        thrown, info = d.register(args[0]), d.register(args[1])
        m = re.match(r'typeinfo for ([^@]*)', d.symbol_at(info))
        full = m.group(1) if m else self.thrown_type(info) or 'exception'
        t = d.type_named(full)
        name, text = clean_type(full), ''
        if t is None:
            t = d.type_named('std::string') if name == 'string' else None
            text = self.bare_string(thrown) if name == 'string' and t is None else ''
        data = d.read(thrown, t.size) if t and t.size else None
        if data and (t.kind != 'class' or t.std == 'string'):
            text = self.text_of(self.value(t, data, 0, thrown))
        elif t is not None or not text:
            text = self.what(t, full, thrown, data)
        self.messages[thrown] = (name, text)
        self.exception = name + (': ' + shorten(text, 500) if text else '')
        self.show_exception()

    def thrown_type(self, info):
        """A thrown object's class from its type_info, when the library has no symbols (macOS): St13runtime_error."""
        raw = self.d.read(info + PTR, PTR)
        name = self.c_string(struct.unpack('<Q', raw)[0] & (1 << 63) - 1) if raw else None
        m = re.match(r'(N?)(St)?((?:\d+\w+)*)', name or '')
        parts, rest = ['std'] if m and m.group(2) else [], m.group(3) if m else ''
        while rest and rest[0].isdigit():
            size = re.match(r'\d+', rest).group()
            parts.append(rest[len(size):len(size) + int(size)])
            rest = rest[len(size) + int(size):]
        return '::'.join(p for p in parts if p != '__1') if len(parts) > (parts[:1] == ['std']) else None

    def bare_string(self, address):
        """A std::string of libc++ (macOS) when the debugger doesn't know the type."""
        data = self.d.read(address, 24)
        if data is None:
            return ''
        if sys.platform == 'darwin' and self.d.arm:
            if not data[23] & 0x80:
                return data[:data[23]].decode('utf-8', 'replace')
            at, size = struct.unpack_from('<QQ', data)
        else:
            if not data[0] & 1:
                return data[1:1 + (data[0] >> 1)].decode('utf-8', 'replace')
            size, at = struct.unpack_from('<QQ', data, 8)
        return (self.d.read(at, min(size, 800)) or b'').decode('utf-8', 'replace')

    def on_rethrow(self):
        if self.calls and self.exception and self.recording and self.pending is None:
            self.show_exception()

    def show_exception(self):
        self.add_step('exception', self.look(), exception=self.exception)
        self.pending = len(self.steps) - 1

    def what(self, t, full, address, data):
        """The message of a thrown object: what() for everything built on std::exception."""
        name = clean_type(full)
        if t is not None and t.kind == 'class' and not t.is_std:
            base = self.error_base(t)
            if base is None:  # any other class: its first text, if it has one
                for _, off, ft, _ in self.own_fields(t) if data else ():
                    if ft.std == 'string' or ft.kind == 'ptr' and ft.target.kind == 'char':
                        return self.text_of(self.value(ft, data, off, address + off))
                return ''
            if not any(f.name == 'what' and f.cls == t.name for f in self.functions):
                name = base.name
        elif not ERRORS.search(full):
            return ''
        if name in WITH_TEXT:
            raw = self.d.read(address + PTR, PTR)  # both libraries keep a char* to the text right after the vtable
            return self.c_string(struct.unpack('<Q', raw)[0]) or '' if raw else ''
        table = struct.unpack('<Q', self.d.read(address, PTR))[0]
        slot = self.d.read(table + 2 * PTR, PTR)  # after the two destructors
        at = self.d.call('((unsigned long long (*)(unsigned long long))%dULL)(%dULL)' % (struct.unpack('<Q', slot)[0], address)) if slot else None
        return self.c_string(at) or '' if at else ''

    @staticmethod
    def error_base(t):
        """The std::exception class that a program's own exception class is built on."""
        while t is not None and not t.is_std:
            t = next((ft for _, off, ft, base, _ in t.fields if base and off == 0), None)
        return t if t is not None and ERRORS.search(t.name) else None

    @staticmethod
    def text_of(value):
        return str(json.loads(value).get('v', ''))

    def on_catch(self):
        """The program reached a catch block: the step that threw can now say which one."""
        if self.pending is None:
            return
        d = self.d
        back = d.register('x30') if d.arm else struct.unpack('<Q', d.read(d.register('rsp'), 8))[0]
        fn = next((f for f in self.functions if f.low <= back < f.high), None)
        fp = d.register(d.fp_name)
        call = next((c for c in reversed(self.calls) if c.fn is fn and (c.fp == fp or d.windows)), None)
        if call is None:
            return  # inside a library, or the program is about to be stopped for not catching it
        while self.calls[-1] is not call:
            self.calls.pop()
        line = [l for pc, l in fn.lines if pc <= back][-1]
        call.visited = set()
        call.closing = None
        self.landed(call, line)

    def landed(self, call, line):
        extra = ',"caught":true'
        if call is not None:
            extra += ',"catchLine":%d' % line + self.file_field(call.fn, 'catchFile') + ',"catchFrame":%d' % call.id
        self.steps[self.pending] += extra
        self.pending = None
        self.unwinding = False

    def on_signal(self, name):
        """True if the program can't go on."""
        if name not in SIGNALS and name not in ('SIGABRT', 'SIGKILL', 'SIGTERM'):
            return False  # one the program may handle itself
        if self.end == 'timeout' or not self.calls:
            return True
        if name == 'SIGABRT':
            if self.pending is not None:
                return True  # an exception nothing caught
            said = [l for l in self.output().split('\n') if l.strip()]
            said = said[-1].strip() if said else ''  # anything else is what the program itself printed last
            check = re.search(r"Assertion (?:[`'](.*?)' failed|failed: (?:\((.*)\), function|(.*), file))", said)
            known = re.search(r'(delete was used .*|free\(\): .*|double free.*|malloc.*: .*|corrupted .*|munmap_chunk.*|pure virtual .*|\*\*\* .* \*\*\*.*)', said, re.I)
            why = 'an assertion failed: ' + next(g for g in check.groups() if g is not None) if check else known.group(1) if known else ''
            self.exception = 'Aborted' + (': ' + shorten(why, 300) if why else '')
        else:
            self.exception = SIGNALS.get(name, name)
        self.show_exception()
        self.pending = None
        return True

    # -------------------------------------------------------------- snapshots

    floor = None  # stack memory below this belonged to calls that have ended

    def look(self, ending=False):
        """Everything the running calls can see now. `ending`: the newest one has already given its memory back."""
        self.floor = None
        if self.calls:  # a function that calls no others may keep its variables below the stack pointer
            last = self.calls[-1]
            self.floor = min([last.fp if ending else self.stack_pointer()] + [last.fp + v.offset for v in self.variables.get(last.pc, ()) if not v.static])
        self.memory.update()
        self.queue = []
        self.places = None
        self.extra = {}
        calls = self.calls
        hidden = max(0, len(calls) - MAX_FRAMES)
        shown = calls[:1] + calls[hidden + 1:] if hidden else calls
        frames = [(c.id, self.describe_call(c)) for c in shown]
        statics = self.describe_statics()
        heap = {}
        self.describe_queue(heap)
        self.find_leaks(heap)
        return {'frames': frames, 'statics': statics, 'heap': heap, 'hidden': hidden, 'dbs': self.look_at_databases()}

    def add_step(self, kind, look, line=None, exception=None):
        call = self.calls[-1]
        look['heap'].update(self.extra)
        step = ['{"kind":"%s","line":%d%s,"out":%d' % (kind, line or call.line, self.file_field(call.fn, 'file'), self.read_output())]
        if look['hidden']:
            step.append(',"hiddenFrames":%d' % look['hidden'])
        now, stack = {}, []
        for number, text in look['frames']:
            text += '}'
            now[number] = text
            stack.append('{"id":%d,"same":1}' % number if self.prev_frames.get(number) == text else text)
        self.prev_frames = now
        step += [',"stack":[', ','.join(stack), ']']
        if exception is not None:
            step += [',"exception":', quote(exception)]
        for name, text, before in (('statics', look['statics'], self.prev_statics), ('dbs', look['dbs'], self.prev_dbs)):
            if text:
                step.append(',"%sSame":1' % name if text == before else ',"%s":[%s]' % (name, text))
        self.prev_statics, self.prev_dbs = look['statics'], look['dbs']
        heap, before = look['heap'], self.prev_heap
        step += [',"heap":{', ','.join('"%d":%s' % (i, t) for i, t in heap.items() if before.get(i) != t), '}']
        gone = sorted(i for i in before if i not in heap)
        if gone:
            step.append(',"gone":[' + ','.join(map(str, gone)) + ']')
        self.prev_heap = heap
        self.steps.append(''.join(step))  # without its closing brace: see landed()

    def file_field(self, fn, name):
        rel = self.job['files'][fn.file]['rel']
        return '' if rel == self.job['main'] else ',"%s":%s' % (name, quote(rel))

    def visible(self, call):
        """(variable, its address) for each variable the call has reached, innermost of each name."""
        out = {}
        for v in self.variables.get(call.pc, ()):
            if (v.block, v.name, v.line) in call.live:
                out.pop(v.name, None)
                out[v.name] = (v, v.offset if v.static else call.addresses.get((v.block, v.name, v.line), call.fp + v.offset) if v.each_call else call.fp + v.offset)
        return out.values()

    def describe_call(self, call):
        items = []
        for v, at in self.visible(call):
            if call.fn.name == 'main' and v.param:
                continue  # argc and argv
            data = self.d.read(at, v.type.size) if v.type.size else b'?'
            if data:
                it = self.pointer(v.type.target, struct.unpack('<Q', data)[0], True) if v.name == 'this' else self.value(v.type, data, 0, at)
                items.append('{"name":%s,"type":%s,"v":%s}' % (quote(v.name), quote(v.type.name), it))
        label = call.fn.label
        if self.job.get('test') and re.match(r'TestBody$|lens_', label):
            label = 'test ' + self.job['test']
        return '{"id":%d,"method":%s,"cls":%s,"line":%d%s,"locals":[%s]' % (
            call.id, quote(label), quote(call.fn.cls), call.line, self.file_field(call.fn, 'file'), ','.join(items))

    def describe_statics(self):
        groups = {}
        for name, t, at in self.globals:
            cls, _, short = name.rpartition('::')
            data = self.d.read(at, t.size) if t.size else None
            if data:
                cls = clean_type(cls) if cls and any(f.cls == clean_type(cls) for f in self.functions) else ''
                groups.setdefault(cls or 'global variables', []).append(
                    '{"name":%s,"type":%s,"v":%s}' % (quote(short), quote(t.name), self.value(t, data, 0, at)))
        return ','.join('{"cls":%s,"fields":[%s]}' % (quote(c), ','.join(items)) for c, items in groups.items())

    # -------------------------------------------------------------- values

    def number(self, where, address, t):
        same = self.ids.setdefault((where, address), [])
        for other, number in same:
            if other is t or other.name == t.name or t.is_part_of(other) or other.is_part_of(t):
                return number
        self.last_id += 1
        same.append((t, self.last_id))
        return self.last_id

    def on_stack(self, address):
        """The call whose memory this is, or None. A call's variables are below its frame pointer."""
        low = self.calls[-1].fp - (1 << 23) if self.calls else 0
        if not self.calls or not low <= address < self.stack_top:
            return None
        return next((c for c in reversed(self.calls) if address <= c.fp), self.calls[0])

    def is_over(self, address):
        """Is this stack memory of a call that has ended?"""
        return self.floor is not None and self.floor - (1 << 20 if self.d.windows else 1 << 23) < address < self.floor

    def refer(self, t, address):
        """A value that points at an object, which the heap section then describes."""
        block = self.memory.block(address)
        if block:
            where = block[2]
        else:
            call = self.on_stack(address)
            where = ('call', call.id) if call else 'static'
        number = self.number(where, address, t)
        self.queue.append((number, t, address))
        if block and address == block[0]:
            self.shown[number] = (t, address, block[2])
        return '{"k":"r","id":%d}' % number

    def value(self, t, data, off, address, inside=False):
        try:
            return self.read_value(t, data, off, address, inside)
        except BROKEN:
            return plain('not ready yet')

    def read_value(self, t, data, off, address, inside):
        """A value as JSON. `data` holds its bytes at `off`; `address` is where it is in the program."""
        kind = t.kind
        if not t.size:
            return plain(t.name)  # the compiler left out what's inside, like a file stream's parts
        if kind == 'int':
            return plain(str(int.from_bytes(data[off:off + t.size], 'little', signed=t.signed)))
        if kind == 'char':
            n = int.from_bytes(data[off:off + t.size], 'little', signed=False)
            return plain("'%s'" % (ESCAPES.get(n) or (chr(n) if 32 <= n < 127 else '\\x%02x' % n)))
        if kind == 'bool':
            return plain('true' if data[off] else 'false')
        if kind == 'float':
            return plain(self.decimal(t, data, off))
        if kind == 'enum':
            n = int.from_bytes(data[off:off + t.size], 'little', signed=True)
            return plain(t.values.get(n) or t.values.get(n & (1 << 8 * t.size) - 1) or str(n))
        if kind == 'ptr':
            return self.pointer(t.target, struct.unpack_from('<Q', data, off)[0])
        if kind == 'ref':
            at = struct.unpack_from('<Q', data, off)[0]
            if at in self.messages and t.target.kind == 'class':
                return self.refer(t.target, at)
            if not t.target.size:
                return plain(t.target.name)  # a stream: nothing to see inside
            if self.is_over(at):
                return plain('dangling (its call has ended)')
            if self.memory.is_deleted(at) and not self.memory.block(at):
                return plain('dangling (deleted)')
            inner = self.d.read(at, t.target.size)
            return self.value(t.target, inner, 0, at) if inner else plain('invalid reference')
        if kind == 'array':
            if t.target.kind == 'char':
                return '{"k":"s","v":%s}' % quote(shorten(data[off:off + t.size].split(b'\0')[0].decode('utf-8', 'replace')))
            return self.refer(t, address)
        if kind != 'class':
            return plain(t.name)
        std = t.std
        if std == 'string':
            text = self.std_string(t, data, off, address)
            return plain('not ready yet') if text is None else '{"k":"s","v":%s}' % quote(shorten(text))
        if std == 'string_view':
            at, size = t.find('_M_str', '__data_', '__data'), t.find('_M_len', '__size_', '__size')
            if at and size:
                n = struct.unpack_from('<Q', data, off + size[0])[0]
                raw = self.d.read(struct.unpack_from('<Q', data, off + at[0])[0], min(n, 200)) if n else b''
                return '{"k":"s","v":%s}' % quote((raw or b'').decode('utf-8', 'replace'))
        if std in ('unique_ptr', 'shared_ptr', 'weak_ptr'):
            found = t.find('_M_ptr', '__ptr_') if std != 'unique_ptr' else t.first_pointer()
            if found and found[1].kind != 'ptr':
                inner = found[1].first_pointer()
                found = (found[0] + inner[0], inner[1]) if inner else None
            if found and std == 'weak_ptr' and self.expired(t, data, off):
                return plain('expired')
            if found:
                return self.pointer(found[1].target, struct.unpack_from('<Q', data, off + found[0])[0])
        if std.endswith('iterator'):
            node = self.node_iterator(t, data, off)
            if node:
                return node
            found = t.first_pointer()
            if found and found[1].target.kind != 'class' or found and not found[1].target.is_std:
                return self.pointer(found[1].target, struct.unpack_from('<Q', data, off + found[0])[0])
            return plain('iterator')
        if std == 'optional':
            has, held = t.find('_M_engaged', '__engaged_'), t.find('_M_value', '__val_')
            if has and held:
                return self.value(held[1], data, off + held[0], address + held[0], inside) if data[off + has[0]] else plain('nullopt')
        if std == 'atomic':
            found = t.find('_M_i', '_M_base', '__a_value', '__a_')
            if found and found[1].kind != 'class':
                return self.value(found[1], data, off + found[0], address + found[0])
        if t.name == 'lambda' or std == 'function':
            return plain('lambda' if t.name == 'lambda' else 'function')
        if std and std not in LIBRARY and std not in ('tuple', 'initializer_list', 'span', 'bitset'):
            return plain(std)  # a stream, a random generator...: nothing to see inside
        if inside:
            text = self.small(t, data, off)
            if text:
                return plain(text)
        return self.refer(t, address)

    def expired(self, t, data, off):
        """Has a weak_ptr's object been deleted? Its memory may still be there."""
        owners = t.find('_M_pi', '__cntrl_')
        at = struct.unpack_from('<Q', data, off + owners[0])[0] if owners else 0
        raw = self.d.read(at + PTR, PTR) if at else None  # libstdc++ counts the owners in an int, libc++ the ones after the first in a long
        return raw is not None and (struct.unpack_from('<i', raw)[0] <= 0 if t.find('_M_pi') else struct.unpack('<q', raw)[0] < 0)

    def node_iterator(self, t, data, off):
        """What an iterator of a list, map or set is at (libstdc++)."""
        node = t.find('_M_node', '_M_cur')
        if not node or not t.targs or node[1].kind != 'ptr' or not node[1].target.is_std:
            return None
        kind, item = node[1].target.name, t.targs[0]
        size = next((n for word, n in (('Rb_tree', 4), ('List_node', 2), ('Hash_node', 1), ('Fwd_list', 1)) if word in kind), None)
        if size is None:
            return None
        at = struct.unpack_from('<Q', data, off + node[0])[0]
        if at and not self.memory.block(at) and self.memory.is_deleted(at):
            return plain('dangling (deleted)')
        if not self.memory.block(at):
            return plain('the end')
        at += -(-size * PTR // item.align()) * item.align()
        raw = self.d.read(at, item.size)
        value = json.loads(self.value(item, raw, 0, at, True)) if raw else None
        if value is None or value['k'] == 'r':
            return json.dumps(value) if value else None
        return plain('at ' + (json.dumps(value['v'], ensure_ascii=False) if value['k'] == 's' else value['v']))

    def small(self, t, data, off):
        """A pair or tuple of simple values, in one piece: (2, 5)."""
        if t.std not in ('pair', 'tuple'):
            return None
        parts = []
        for _, at, ft in self.members(t):
            if ft.kind not in ('int', 'char', 'bool', 'float', 'enum') and ft.std != 'string':
                return None
            v = json.loads(self.value(ft, data, off + at, 0))
            parts.append('"%s"' % v['v'] if v['k'] == 's' else v['v'])
        text = '(' + ', '.join(parts) + ')'
        return text if len(text) <= 40 else None

    def members(self, t):
        if t.std == 'pair':
            return [(n, off, ft) for n, off, ft, _, _ in t.fields if n in ('first', 'second')]
        out = []

        def walk(x, base):  # tuple: each level holds one value
            for name, off, ft, _, _ in x.fields:
                if name in ('_M_head_impl', '__value_'):
                    out.append((base + off, ft))
                elif ft.kind == 'class':
                    walk(ft, base + off)
        walk(t, 0)
        out.sort(key=lambda m: m[0], reverse=any(n == '_M_head_impl' for n in ('_M_head_impl',)) and t.find('_M_head_impl') is not None)
        return [(str(i), off, ft) for i, (off, ft) in enumerate(out)]

    @staticmethod
    def decimal(t, data, off):
        if t.size == 8:
            v = struct.unpack_from('<d', data, off)[0]
            text = repr(v)
        elif t.size == 4:
            v = struct.unpack_from('<f', data, off)[0]
            text = next((s for s in ('%.*g' % (p, v) for p in range(6, 10)) if v != v or abs(v) == float('inf') or struct.pack('<f', float(s)) == data[off:off + 4]), repr(v))
            if re.match(r'-?\d+$', text):
                text += '.0'
        else:  # x86's 80-bit long double
            mantissa, top = struct.unpack_from('<QH', data, off)
            power = (top & 0x7fff) - 16383 - 63
            text = repr((-1 if top & 0x8000 else 1) * float(mantissa) * 2.0 ** power) if -1070 < power < 960 else '0.0' if not mantissa else 'inf'
        return text

    def c_string(self, address, limit=200):
        out = b''
        while len(out) < limit:
            size = 32 - address % 32  # never across into memory that may not be there
            part = self.d.read(address, size)
            if part is None:
                return None if not out else out.decode('utf-8', 'replace')
            if b'\0' in part:
                return (out + part.split(b'\0')[0]).decode('utf-8', 'replace')
            out += part
            address += size
        return out.decode('utf-8', 'replace') + '…'

    def pointer(self, target, address, one=False):
        """`one`: it's known to point at one object (this), not at the first of several."""
        if not address:
            return plain('nullptr')
        if target.kind == 'func':
            return plain('function ' + function_name(self.d.symbol_at(address))[1])
        if target.name == 'sqlite3':
            return plain('database')
        block = self.memory.block(address)
        if not block and self.memory.is_deleted(address):
            return plain('dangling (deleted)')
        if not block and self.is_over(address):
            return plain('dangling (its call has ended)')
        if target.kind == 'char' and not block or target.kind == 'char' and block[3]:
            text = self.c_string(address)
            return plain('invalid pointer') if text is None else '{"k":"s","v":%s}' % quote(text)
        if target.kind == 'void' or not target.size:
            return plain('0x%x' % address)
        name = None if one else self.name_at(address, target)
        if name is not None:
            return name
        if self.d.read(address, target.size) is None:
            return plain('invalid pointer')
        real = self.table_type(target, address)
        if block and block[3] and not one and (not real or real[0].name == target.name):  # made with new[]
            start = block[0] + self.count_before(block, target)
            many = T('array', target.name + '[]', block[1] - (start - block[0]), target, (block[1] - (start - block[0])) // target.size)
            if address == start:
                return self.refer(many, start)
            if target.kind != 'class':
                return plain('to [%d]' % ((address - start) // target.size))
        if real:
            return self.refer(real[0], address + real[1])
        return self.refer(target, address)

    def count_before(self, block, t):
        """new[] of objects with a destructor keeps how many there are in front of them: the bytes that takes."""
        if t.kind == 'class':
            for size in (PTR, 2 * PTR):
                raw = self.d.read(block[0] + size - PTR, PTR)
                if raw and struct.unpack('<Q', raw)[0] * t.size + size == block[1]:
                    return size
        return 0

    def table_type(self, t, address):
        """For a class with virtual functions, the object's real class: a Shape* can point at a Circle."""
        if t.kind != 'class' or t.is_std:
            return None
        table = t
        while table is not None and not any(n.startswith('_vptr') for n, *_ in table.fields):
            table = next((ft for _, off, ft, base, _ in table.fields if base and off == 0), None)
        raw = self.d.read(address, PTR) if table else None
        if not raw:
            return None
        at = struct.unpack('<Q', raw)[0]
        if at not in self.tables:
            m = re.match(r'vtable for ([^@]*)', self.d.symbol_at(at))
            real = self.d.type_named(m.group(1)) if m else None
            top = self.d.read(at - 2 * PTR, PTR) if real else None
            self.tables[at] = (real, struct.unpack('<q', top)[0]) if top else None
        return self.tables[at]

    def name_at(self, address, target):
        """'&x' for a pointer at a variable, '&a[2]' at an array's cell; None for anything else."""
        if self.places is None:
            self.places = []
            groups = [self.visible(c) for c in reversed(self.calls)]
            named = [(v.name, v.type, at) for g in groups for v, at in g] + [(n.rpartition('::')[2], t, a) for n, t, a in self.globals]
            for name, t, at in named:
                if t.kind not in ('ref', 'class', 'array'):
                    self.places.append((at, at + t.size, None, name, None))
                dot = '.'
                if t.kind == 'ref' or t.kind == 'ptr' and t.target.kind == 'class':
                    raw, dot = self.d.read(at, PTR), '.' if t.kind == 'ref' else '->'
                    t, at = t.target, struct.unpack('<Q', raw)[0] if raw else 0
                    if t.kind not in ('class', 'array') or t.std and dot == '->' or not at or self.is_over(at):
                        continue
                self.add_row(name, t, at)
                if t.kind == 'class' and not t.is_std:  # the arrays and vectors in an object
                    for field, off, ft, _ in self.own_fields(t):
                        self.add_row(field if name == 'this' else name + dot + field, ft, at + off)
        for begin, end, item, name, whole in self.places:
            if begin <= address < end:
                if item is None:
                    return plain('&' + name)
                if whole is not None and address == begin and item.name == target.name:
                    return self.refer(whole, begin)  # an array handed to a function
                if item.kind == 'class' or item.size == 0:
                    return None  # an arrow to the object itself says more
                name += '[%d]' % ((address - begin) // item.size)
                while item.kind == 'array' and item.name != target.name and item.target.size:  # a cell of int m[2][3]
                    begin += (address - begin) // item.size * item.size
                    item = item.target
                    name += '[%d]' % ((address - begin) // item.size)
                return plain('&' + name)
            if address == end and item is not None and (item.kind != 'class' or whole is None):
                return plain('the end of ' + name)
        return None

    def add_row(self, name, t, at):
        """Remembers where the cells of an array or vector are, for name_at."""
        if t.kind == 'array':
            self.places.append((at, at + t.size, t.target, name, t))
        elif t.std in ('vector', 'array') and t.targs and t.targs[0].size:
            data = self.d.read(at, t.size)
            try:
                begin, count = self.sequence(t, data, 0, at)
            except BROKEN:
                return
            if begin and not (t.std == 'vector' and t.targs[0].kind == 'bool'):
                self.places.append((begin, begin + count * t.targs[0].size, t.targs[0], name, None))

    # -------------------------------------------------------------- objects

    def describe_queue(self, out):
        queue = self.queue
        i = 0
        while i < len(queue) and len(out) < MAX_OBJECTS:
            number, t, address = queue[i]
            i += 1
            if number in out:
                continue
            if address in self.messages and t.kind == 'class' and (t.is_std or self.error_base(t)):
                name, text = self.messages[address]
                own = json.loads(self.describe(t, self.d.read(address, t.size), 0, address)).get('fields', []) if not t.is_std else []
                out[number] = json.dumps({'kind': 'object', 'type': name, 'fields': own + [{'name': 'what()', 'type': 'string', 'v': {'k': 's', 'v': shorten(text)}}]})
                continue
            data = self.d.read(address, t.size) if t.size <= 1 << 16 else self.d.read(address, MAX_ITEMS * (t.target.size if t.target else 1))
            out[number] = self.describe(t, data, 0, address) if data else '{"kind":"opaque","type":%s}' % quote(t.name)
        self.queue = []

    def find_leaks(self, heap):
        """Objects made with new that nothing points at any more, and that nothing can delete."""
        lost = {}
        for number, (t, address, serial) in list(self.shown.items()):
            block = self.memory.blocks.get(address)
            if not block or block[1] != serial:
                del self.shown[number]
            elif number not in heap and t.std == '':
                lost[number] = (t, address, serial)
        # Not in the picture doesn't mean lost: a lambda, a long list or a half-finished statement can still have it.
        unsure = {address for _, address, serial in lost.values() if serial not in self.leaked}
        found = self.pointed_at(unsure) if unsure else ()
        self.leaked.update(serial for _, address, serial in lost.values() if address not in found)
        for number, (t, address, serial) in lost.items():
            if serial in self.leaked and number not in heap and len(heap) < MAX_OBJECTS:
                data = self.d.read(address, min(t.size, 1 << 16))
                self.queue = []
                if data:
                    heap[number] = self.describe(t, data, 0, address)[:-1] + ',"place":"leaked"}'
                    self.describe_queue(heap)

    def pointed_at(self, wanted):
        """Which of these blocks something in memory points into: the stack, global variables, or a block that is itself in use."""
        if self.scanning > 0.5 or not self.data:
            return wanted  # it would take too long: better not to say "leaked" than to say it wrongly
        began = time.monotonic()
        d, memory = self.d, self.memory
        raw = [self.live_stack()] + [d.read(a, b - a) for a, b in self.data if b - a < 1 << 22]
        if len(self.calls) > 1:  # in the middle of a statement of the calls below, with values in registers
            names = ['x%d' % i for i in range(19, 29)] if d.arm else ['rbx', 'r12', 'r13', 'r14', 'r15'] + (['rsi', 'rdi'] if d.windows else [])
            raw.append(b''.join(d.register(n).to_bytes(8, 'little') for n in names))
        left, seen = set(wanted), set()
        low, high = memory.starts[0], memory.starts[-1] + memory.blocks[memory.starts[-1]][0] + 1
        while raw and left and time.monotonic() - began < 0.1:
            data = raw.pop()
            if not data:
                continue
            for word in {w for w in memoryview(data[:len(data) // 8 * 8]).cast('Q') if low <= w < high}:
                block = memory.block(word)
                if block and block[0] not in seen:
                    seen.add(block[0])
                    left.discard(block[0])
                    raw.append(d.read(block[0], min(block[1], 1 << 22)))
        self.scanning += time.monotonic() - began
        return wanted - left if not raw or not left else wanted

    def live_stack(self):
        """The stack's bytes, without what's left of variables whose block has ended."""
        start = min(self.stack_pointer(), self.floor or self.stack_pointer()) & ~7  # pointers are at multiples of 8
        data = self.d.read(start, min(max(self.stack_start - start, 0), 1 << 22))
        if data is None:
            return b''
        data, call = bytearray(data), self.calls[-1]
        known = {(v.block, v.name, v.line): v for pc, _ in call.fn.lines for v in self.variables.get(pc, ()) if not v.static and not v.each_call}
        kept = [(call.fp + v.offset, v.type.size) for key, v in known.items() if key in call.live]
        for key, v in known.items():
            at, size = call.fp + v.offset, v.type.size
            if key not in call.live and not any(at < a + n and a < at + size for a, n in kept) and 0 <= at - start and at - start + size <= len(data):
                data[at - start:at - start + size] = bytes(size)
        return data

    def described(self, kind, name, size, values, role=None, place=''):
        return '{"kind":"%s",%s"type":%s,"len":%d,"items":[%s]%s}' % (kind, '"role":"%s",' % role if role else '', quote(name), size, ','.join(values), place)

    def place(self, address):
        if self.memory.block(address):
            return ''
        if self.on_stack(address):
            return ',"place":"stack"'
        return ',"place":"static"' if any(a <= address < b for a, b in self.own_memory) else ''  # from malloc

    def describe(self, t, data, off, address):
        place = self.place(address)
        try:
            if t.kind == 'array':
                return self.described('array', t.name, t.count, self.items(t.target, address, t.count, data), place=place)
            if t.kind != 'class':
                return '{"kind":"object","type":%s,"fields":[{"name":"value","type":%s,"v":%s}]%s}' % (
                    quote(t.name), quote(t.name), self.value(t, data, off, address), place)
            std = t.std
            if std in ('vector', 'array', 'span', 'initializer_list'):
                if t.targs[0].kind == 'bool' and std == 'vector':
                    return self.described('list', t.name, *self.bits(t, data, off), role='list', place=place)
                begin, count = self.sequence(t, data, off, address)
                return self.described('list', t.name, count, self.items(t.targs[0], begin, count), 'list', place)
            if std == 'deque':
                return self.described('list', t.name, *self.deque(t, data, off), role='queue', place=place)
            if std in ('list', 'forward_list'):
                return self.described('list', t.name, *self.linked(t, data, off, address), role='list', place=place)
            if std in ('stack', 'queue', 'priority_queue'):
                inner = next(ft for n, _, ft, _, _ in t.fields if n == 'c')
                at = next(o for n, o, _, _, _ in t.fields if n == 'c')
                got = json.loads(self.describe(inner, data, off + at, address + at))
                return self.described('list', t.name, got['len'], [json.dumps(x) for x in got['items']], {'stack': 'stack', 'queue': 'queue'}.get(std, 'list'), place)
            if std in ('map', 'multimap', 'unordered_map', 'unordered_multimap', 'set', 'multiset', 'unordered_set', 'unordered_multiset'):
                size, nodes = self.hash_nodes(t, data, off) if std.startswith('unordered') else self.tree_nodes(t, data, off, address)
                if 'set' in std:
                    values = [self.value(t.targs[0], self.d.read(n, t.targs[0].size), 0, n, True) for n in nodes]
                    return self.described('list', t.name, size, values, 'set', place)
                key, val = t.targs[:2]
                gap = -(-key.size // val.align()) * val.align()
                entries = []
                for n in nodes:
                    raw = self.d.read(n, gap + val.size)
                    entries.append('{"k":%s,"v":%s}' % (self.value(key, raw, 0, n, True), self.value(val, raw, gap, n + gap, True)))
                return '{"kind":"map","type":%s,"len":%d,"entries":[%s]%s}' % (quote(t.name), size, ','.join(entries), place)
            members = [(n, o, ft, None) for n, o, ft in self.members(t)] if std in ('pair', 'tuple') else self.own_fields(t, 0, address)
            items = ['{"name":%s,"type":%s,"v":%s}' % (quote(n), quote(self.link_type(ft)), self.field(ft, data, off + o, address + o, bits))
                     for n, o, ft, bits in members[:MAX_ITEMS]]
            return '{"kind":"object","type":%s,"fields":[%s]%s}' % (quote(t.name), ','.join(items), place)
        except BROKEN:
            return '{"kind":"opaque","type":%s}' % quote(t.name)  # not filled in yet, or a layout this doesn't know

    @staticmethod
    def link_type(t):
        return t.name

    def field(self, t, data, off, address, bits):
        if bits:
            whole = int.from_bytes(data[off:off + t.size], 'little') >> bits[0] & (1 << bits[1]) - 1
            if t.kind == 'bool':
                return plain('true' if whole else 'false')
            if t.signed and whole >> bits[1] - 1:
                whole -= 1 << bits[1]
            return plain(str(whole))
        return self.value(t, data, off, address, True)

    def own_fields(self, t, base=0, address=None, seen=None):
        """The fields of an object, those of its parent classes first. `address` finds the parents it shares (virtual)."""
        out, seen = [], set() if seen is None else seen
        if address is not None and t.native is not None and any(n.startswith('_vptr') or b for n, _, _, b, _ in t.fields):
            for ft, off in self.d.virtual_bases(t, address):
                if ft.name not in seen and not ft.is_std:
                    seen.add(ft.name)
                    out += self.own_fields(ft, base + off, address + off, seen)
        for name, off, ft, is_base, bits in t.fields:
            if is_base:
                out += self.own_fields(ft, base + off, address + off if address else None, seen) if not ft.is_std else []
            elif not name.startswith('_vptr') and name:
                out.append((name, base + off, ft, bits))
            elif not name and ft.kind == 'class':
                out += self.own_fields(ft, base + off)  # an unnamed union
        return out

    def items(self, t, begin, count, data=None):
        """The first cells of `count` values in a row."""
        n = min(count, MAX_ITEMS)
        if not n:
            return []
        if data is None or len(data) < n * t.size:
            data = self.d.read(begin, n * t.size)
        if data is None:
            raise TypeError('unreadable')
        if t.kind not in ('int', 'char', 'bool', 'float', 'enum'):
            return [self.value(t, data, i * t.size, begin + i * t.size, True) for i in range(n)]
        data = data[:n * t.size]
        before = self.rows.get(begin)
        if before and before[0] == data and before[1] is t:
            return before[2]  # most steps leave most arrays alone
        if t.kind == 'int':
            code = {1: 'b', 2: 'h', 4: 'i', 8: 'q'}[t.size]
            out = ['{"k":"p","v":"%d"}' % x for x in struct.unpack('<%d%s' % (n, code if t.signed else code.upper()), data)]
        else:
            out = [self.value(t, data, i * t.size, 0) for i in range(n)]
        self.rows[begin] = (data, t, out)
        return out

    def sequence(self, t, data, off, address):
        """(address of the first element, how many) of a vector, array, span or initializer_list."""
        word = lambda field: struct.unpack_from('<Q', data, off + field[0])[0]
        item = t.targs[0]
        if t.std == 'array':
            return address, t.size // item.size
        if t.std in ('span', 'initializer_list'):
            size = t.find('_M_extent_value', '_M_len', '__size_')
            return word(t.find('_M_ptr', '_M_array', '__data_', '__begin_')), word(size) if size else 0
        begin, end = word(t.find('_M_start', '__begin_')), word(t.find('_M_finish', '__end_'))
        count = (end - begin) // item.size
        if not 0 <= count < 1 << 40 or begin and not self.memory.block(begin):
            raise TypeError('not built yet')
        return begin, count

    def bits(self, t, data, off):
        start, finish = t.find('_M_start'), t.find('_M_finish')
        if start:  # libstdc++: a pointer to a word and an offset in it
            p, o = struct.unpack_from('<QI', data, off + start[0])
            q, r = struct.unpack_from('<QI', data, off + finish[0])
            size = (q - p) * 8 + r - o
        else:
            p, o = struct.unpack_from('<Q', data, off + t.find('__begin_')[0])[0], 0
            size = struct.unpack_from('<Q', data, off + t.find('__size_')[0])[0]
        n = min(size, MAX_ITEMS)
        raw = self.d.read(p, n // 8 + 1) if n > 0 else b''
        return size, [plain('true' if raw[i // 8] >> i % 8 & 1 else 'false') for i in range(n)]

    def deque(self, t, data, off):
        item = t.targs[0]
        word = lambda at: struct.unpack_from('<Q', data, off + at)[0]
        start = t.find('_M_start')
        out = []
        if start:
            finish = t.find('_M_finish')[0]
            cur, _, last, node = struct.unpack_from('<QQQQ', data, off + start[0])
            end, first, _, end_node = struct.unpack_from('<QQQQ', data, off + finish)
            per = max(1, 512 // item.size) if item.size < 512 else 1
            size = (end_node - node) // PTR * per + (end - first) // item.size - (cur - (last - per * item.size)) // item.size
            if not 0 <= size < 1 << 40:
                raise TypeError('not built yet')
            while len(out) < min(size, MAX_ITEMS):
                n = min((last - cur) // item.size, min(size, MAX_ITEMS) - len(out))
                out += self.items(item, cur, n)
                node += PTR
                cur = struct.unpack('<Q', self.d.read(node, PTR))[0]
                last = cur + per * item.size
            return size, out
        size, first = word(t.find('__size_')[0]), word(t.find('__start_')[0])
        table = word(t.find('__map_')[0] + t.find('__map_')[1].find('__begin_')[0])
        per = 4096 // item.size if item.size < 256 else 16
        for i in range(first, first + min(size, MAX_ITEMS)):
            block = struct.unpack('<Q', self.d.read(table + i // per * PTR, PTR))[0]
            out += self.items(item, block + i % per * item.size, 1)
        return size, out

    def linked(self, t, data, off, address):
        item = t.targs[0]
        single = t.std == 'forward_list'
        head = t.find('_M_head', '__before_begin_') if single else t.find('_M_node', '__end_')
        start = address + head[0]
        gap = -(-(PTR if single else 2 * PTR) // item.align()) * item.align()
        links = struct.unpack_from('<QQ' if not single else '<Q', data, off + head[0])
        # libstdc++ nodes are {next, prev}, libc++'s are {prev, next}
        next_at = 0 if single or t.find('_M_node') else PTR
        node = links[next_at // PTR]
        nodes = []
        while node and node != start and len(nodes) < 5000:
            nodes.append(node)
            raw = self.d.read(node + next_at, PTR)
            if raw is None:
                raise TypeError('not built yet')
            node = struct.unpack('<Q', raw)[0]
        return len(nodes), [v for n in nodes[:MAX_ITEMS] for v in self.items(item, n + gap, 1)]

    def hash_nodes(self, t, data, off):
        size = t.find('_M_element_count', '__size_', '__p2_')
        size = struct.unpack_from('<Q', data, off + size[0])[0]
        first = t.find('_M_before_begin', '__first_node_', '__p1_')
        node = struct.unpack_from('<Q', data, off + first[0])[0]
        libstd = t.find('_M_before_begin') is not None
        align = max(x.align() for x in t.targs[:1 if 'set' in t.std else 2])
        gap = -(-(PTR if libstd else 2 * PTR) // align) * align
        out = []
        while node and len(out) < min(size, MAX_ITEMS):
            out.append(node + gap)
            node = struct.unpack('<Q', self.d.read(node, PTR))[0]
        return size, out

    def tree_nodes(self, t, data, off, address):
        align = max(x.align() for x in t.targs[:1 if 'set' in t.std else 2])
        header = t.find('_M_header')
        if header:  # libstdc++: color, parent, left, right, value
            left, right, parent = 2 * PTR, 3 * PTR, PTR
            size = struct.unpack_from('<Q', data, off + t.find('_M_node_count')[0])[0]
            node = struct.unpack_from('<Q', data, off + header[0] + left)[0]
            gap = -(-4 * PTR // align) * align
        else:  # libc++: left, right, parent, is it black?, value
            left, right, parent = 0, PTR, 2 * PTR
            size = struct.unpack_from('<Q', data, off + t.find('__size_', '__pair3_')[0])[0]
            node = struct.unpack_from('<Q', data, off + t.find('__begin_node_')[0])[0]
            gap = -(-(3 * PTR + 1) // align) * align
        word = lambda at: struct.unpack('<Q', self.d.read(at, PTR))[0]
        out = []
        if size > 1 << 40:
            raise TypeError('not built yet')
        for _ in range(min(size, MAX_ITEMS)):
            out.append(node + gap)
            if word(node + right):  # the next one in order
                node = word(node + right)
                while word(node + left):
                    node = word(node + left)
            else:
                up = word(node + parent)
                while len(out) < size and word(up + right) == node:
                    node, up = up, word(up + parent)
                node = up
        return size, out

    def std_string(self, t, data, off, address):
        start = t.find('_M_p')
        if start:
            at = struct.unpack_from('<Q', data, off + start[0])[0]
            size = struct.unpack_from('<Q', data, off + t.find('_M_string_length')[0])[0]
        else:
            long = t.find('__l') or t.find('__long')
            text = long[1].find('__data_')
            alternate = text[0] == 0  # Apple's arrangement
            short = data[off + 23] if alternate else data[off]
            if short & 0x80 if alternate else short & 1:
                at = struct.unpack_from('<Q', data, off + long[0] + text[0])[0]
                size = struct.unpack_from('<Q', data, off + long[0] + long[1].find('__size_')[0])[0]
            else:
                size = short if alternate else short >> 1
                begin = off if alternate else off + 1
                return data[begin:begin + size].decode('utf-8', 'replace') if size <= 22 else None
        if size > 1 << 40:
            return None
        if not size:
            return ''
        raw = self.d.read(at, min(size, 4 * 200 + 4))
        return None if raw is None else raw.decode('utf-8', 'replace')

    # -------------------------------------------------------------- SQLite databases

    def on_open(self):
        d = self.d
        self.slots.append((d.register('x1' if d.arm else 'rdx' if d.windows else 'rsi'), self.c_string(d.register('x0' if d.arm else 'rcx' if d.windows else 'rdi'))))

    def on_close(self):
        d = self.d
        self.look_for_databases()
        self.databases.pop(d.register('x0' if d.arm else 'rcx' if d.windows else 'rdi'), None)

    def look_for_databases(self):
        for slot, path in self.slots:
            raw = self.d.read(slot, PTR)
            if raw and any(raw):
                name = 'in memory' if path in (None, '', ':memory:') else re.split(r'[/\\]', path)[-1]
                self.databases[struct.unpack('<Q', raw)[0]] = (None, '', name)
        self.slots = []

    def look_at_databases(self):
        """The tables of every database the program has open, copied out of it only when something changed."""
        if not self.slots and not self.databases:
            return ''
        self.look_for_databases()
        out = []
        size_at, main_at = self.d.address_of('lens_number'), self.d.address_of('lens_main')
        for db, (key, text, name) in list(self.databases.items()):
            data_at = self.d.call('((unsigned long long (*)(unsigned long long, unsigned long long, unsigned long long, unsigned))sqlite3_serialize)'
                                  '(%dULL, %dULL, %dULL, 0)' % (db, main_at, size_at)) if size_at and main_at else None
            size = struct.unpack('<q', self.d.read(size_at, 8))[0] if data_at else 0
            data = self.d.read(data_at, size) if 0 < size < 1 << 24 else None
            if data_at:
                self.d.call('((unsigned long long (*)(unsigned long long))sqlite3_free)(%dULL)' % data_at)
            if data and data != key:
                path = self.job['output'] + '.db'
                with open(path, 'wb') as f:
                    f.write(data[:18] + b'\1\1' + data[20:])  # never look for a separate log file
                conn = sqlite3.connect(path)
                try:
                    cell = lambda v: '{"k":"null"}' if v is None else '{"k":"s","v":%s}' % quote(shorten(v)) if isinstance(v, str) else plain(shorten(repr(v), 80))
                    text = describe_database(lambda sql: conn.execute(sql).fetchall(), cell, name)
                except sqlite3.Error:
                    pass
                finally:
                    conn.close()
                self.databases[db] = (data, text, name)
            if text or data is None:
                out.append(text or '{"name":%s,"tables":[]}' % quote(name))
        return ','.join(out)

    # -------------------------------------------------------------- the end

    def output(self):
        with open(self.job['output'], 'rb') as f:
            return f.read(4 * MAX_OUTPUT).decode('utf-8', 'replace')[:MAX_OUTPUT]

    def read_output(self):
        """How much has been printed so far, counted like the web page counts it (UTF-16 units)."""
        if os.fstat(self.out_file.fileno()).st_size > self.out_bytes and self.out_units < MAX_OUTPUT:
            data = self.out_file.read(4 * MAX_OUTPUT)
            self.out_bytes += len(data)
            self.out_units += len(data) if data.isascii() else len(data.decode('utf-8', 'replace').encode('utf-16-le')) // 2
        return min(self.out_units, MAX_OUTPUT)

    lock = threading.Lock()
    group = None  # its process group, if it has one of its own

    def finish(self):
        if not self.lock.acquire(blocking=False):
            time.sleep(60)  # the other thread is already writing the result
        if self.unwinding and self.pending is not None:
            self.landed(None, None)
        result = self.job['result']
        with open(result + '.part', 'w', encoding='utf-8') as f:
            f.write('{"ok":true,"delta":true,"end":%s,"maxSteps":%d,"stdout":%s,"code":[],"steps":[%s]}' % (
                quote(self.end), MAX_STEPS, quote(self.output()), ','.join(s + '}' for s in self.steps)))
        os.replace(result + '.part', result)
        try:
            os.kill(self.d.pid, getattr(signal, 'SIGKILL', signal.SIGTERM))
        except (OSError, AttributeError):
            pass
        try:
            if self.group:
                os.killpg(self.group, signal.SIGKILL)  # and what the program started itself
        except OSError:
            pass
        os._exit(0)


def main():
    with open(os.environ['JAVALENS_JOB'], encoding='utf-8') as f:
        job = json.load(f)
    debugger = Lldb(job) if 'lldb' in sys.modules else Gdb(job)
    tracer = Tracer(job, debugger)
    if debugger.over is None:
        tracer.prepare()
        tracer.run()
        if tracer.end == 'finished' and debugger.over is None:  # what happens after main: destructors of global variables
            debugger.clear()
            while debugger.go() not in ('exit', 'SIGABRT', 'SIGSEGV', 'SIGKILL'):
                pass
    tracer.finish()


try:
    main()
except BaseException:
    import traceback
    traceback.print_exc()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(1)
