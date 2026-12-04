package javalens;

import com.sun.jdi.*;
import com.sun.jdi.event.*;
import com.sun.jdi.request.*;

import java.io.IOException;
import java.io.InputStream;
import java.util.*;

/**
 * The Compare tab's run: every call to the student's compare(a, b) / compareTo(o), with the two
 * objects and the result, over the whole program. No line stepping (only a breakpoint on those
 * methods), so a sort of a few thousand objects fits; a step-by-step trace would stop long before.
 */
final class Comparisons {
    static final int MAX_CALLS = 20_000;
    static final long TIMEOUT_MS = 8000;
    private static final int MAX_FIELDS = 8;

    private final Compiler.Result compiled;
    private final String stdin;
    private final List<String> calls = new ArrayList<>();
    private final Map<Long, String> objects = new LinkedHashMap<>(); // id -> {"type","fields"}
    private final Set<Method> compareMethods = new HashSet<>();
    private String endReason = "finished";
    private int hits = 0;

    /** A call that hasn't returned yet; finished when its method exits at the same stack depth. */
    private record Pending(Method method, int depth, String json) {}
    private final Map<ThreadReference, Deque<Pending>> pending = new HashMap<>();
    // Method-exit events (for the result) make the JVM run everything slowly while they're on, so
    // each comparator class's request is only on during one of its calls.
    private final Map<ReferenceType, MethodExitRequest> exits = new HashMap<>();
    private final Map<Long, String> refTexts = new HashMap<>(); // a linked object's short text, by id

    private Comparisons(Compiler.Result compiled, String stdin) {
        this.compiled = compiled;
        this.stdin = stdin == null ? "" : stdin;
    }

    /** {"ok":true,"end":...,"calls":[{"n","cls","a","b","r","caller","line","file","via"}...],"objects":{id:{...}}} */
    static String run(Compiler.Result compiled, String stdin) throws Exception {
        return new Comparisons(compiled, stdin).trace();
    }

    /**
     * compare(a, b) of a Comparator class or compareTo(o) of a Comparable one, declared by the
     * student (not the bridge methods javac adds for generics).
     */
    static List<Method> compareMethodsOf(ReferenceType rt) {
        List<Method> out = new ArrayList<>();
        if (!(rt instanceof ClassType ct) || rt.name().contains("$$") || rt.name().contains("/")) return out; // lambdas' generated classes
        boolean comparator = false, comparable = false;
        for (InterfaceType i : ct.allInterfaces()) {
            comparator |= i.name().equals("java.util.Comparator");
            comparable |= i.name().equals("java.lang.Comparable");
        }
        for (Method m : ct.methods()) {
            if (m.isAbstract() || m.isBridge() || m.isSynthetic() || m.isStatic() || m.location() == null) continue;
            int args = m.argumentTypeNames().size();
            if ((comparator && m.name().equals("compare") && args == 2) || (comparable && m.name().equals("compareTo") && args == 1)) {
                out.add(m);
            }
        }
        return out;
    }

    private String trace() throws Exception {
        Process[] started = new Process[1];
        VirtualMachine vm = Tracer.start(compiled, started);
        Process proc = vm.process() != null ? vm.process() : started[0];
        Tracer.track(proc);
        try (var in = proc.getOutputStream()) {
            in.write(stdin.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        } catch (IOException ignored) { }
        InputStream out = proc.getInputStream(), err = proc.getErrorStream();
        EventRequestManager erm = vm.eventRequestManager();

        // Each student class as it loads: a breakpoint on its compare methods.
        for (String name : compiled.userClasses()) {
            for (String pattern : new String[]{name, name + "$*"}) {
                ClassPrepareRequest r = erm.createClassPrepareRequest();
                r.addClassFilter(pattern);
                r.enable();
            }
        }

        long deadline = System.currentTimeMillis() + TIMEOUT_MS;
        try {
            loop:
            while (true) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) { endReason = "timeout"; break; }
                EventSet set = vm.eventQueue().remove(Math.min(remaining, 50));
                discard(out); discard(err); // a program that prints a lot mustn't block on a full pipe
                if (set == null) continue;
                for (Event e : set) {
                    if (e instanceof VMDeathEvent || e instanceof VMDisconnectEvent) break loop;
                    if (e instanceof ClassPrepareEvent cpe) {
                        List<Method> ms = compareMethodsOf(cpe.referenceType());
                        if (ms.isEmpty() || !compareMethods.addAll(ms)) continue;
                        // Stop only the calling thread, not the whole program: much cheaper per call.
                        for (Method m : ms) {
                            BreakpointRequest bp = erm.createBreakpointRequest(m.location());
                            bp.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
                            bp.enable();
                        }
                        MethodExitRequest exit = erm.createMethodExitRequest();
                        exit.addClassFilter(cpe.referenceType());
                        exit.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
                        exits.put(cpe.referenceType(), exit); // enabled during a call
                    } else if (e instanceof BreakpointEvent be) {
                        called(be.thread(), be.location().method());
                    } else if (e instanceof MethodExitEvent me) {
                        returned(me);
                    }
                }
                if (calls.size() >= MAX_CALLS) { endReason = "limit"; break; }
                set.resume();
            }
        } catch (VMDisconnectedException ignored) {
            // the program ended
        } finally {
            try { vm.exit(1); } catch (Exception ignored) { }
            proc.destroyForcibly();
            Tracer.untrack(proc);
        }
        StringBuilder sb = new StringBuilder("{\"ok\":true,\"end\":").append(Json.str(endReason))
                .append(",\"started\":").append(hits).append(",\"calls\":[");
        sb.append(String.join(",", calls)).append("],\"objects\":{");
        boolean first = true;
        for (var o : objects.entrySet()) {
            if (!first) sb.append(',');
            first = false;
            sb.append('"').append(o.getKey()).append("\":").append(o.getValue());
        }
        return sb.append("}}").toString();
    }

    private void called(ThreadReference t, Method m) {
        try {
            List<StackFrame> frames = t.frames(); // one round trip for the whole stack
            Deque<Pending> open = pending.get(t);
            if (open != null && !open.isEmpty() && open.peek().method().equals(m) && open.peek().depth() == frames.size()) {
                return; // the same call again: its first line is a loop's condition
            }
            StackFrame f = frames.get(0);
            List<Value> args = f.getArgumentValues();
            Value a, b;
            if (m.name().equals("compareTo")) {
                a = f.thisObject();
                b = args.get(0);
            } else {
                a = args.get(0);
                b = args.get(1);
            }
            // numbered in the order they're called, like Tracer's "start at call n" counts them
            StringBuilder sb = new StringBuilder("{\"n\":").append(++hits)
                    .append(",\"cls\":").append(Json.str(simpleName(m.declaringType().name())))
                    .append(",\"a\":").append(ref(a)).append(",\"b\":").append(ref(b));
            caller(frames, sb);
            pending.computeIfAbsent(t, k -> new ArrayDeque<>()).push(new Pending(m, frames.size(), sb.toString()));
            MethodExitRequest exit = exits.get(m.declaringType());
            if (exit != null && !exit.isEnabled()) exit.enable();
        } catch (IncompatibleThreadStateException | IndexOutOfBoundsException ignored) { }
    }

    private void returned(MethodExitEvent me) {
        Deque<Pending> stack = pending.get(me.thread());
        if (stack == null || stack.isEmpty() || !stack.peek().method().equals(me.method())) return;
        boolean recursive = stack.stream().filter(q -> q.method().equals(me.method())).count() > 1;
        try {
            if (recursive && me.thread().frameCount() != stack.peek().depth()) return; // an inner call's exit
        } catch (IncompatibleThreadStateException e) {
            return;
        }
        Pending p = stack.pop();
        String r = me.returnValue() instanceof PrimitiveValue pv ? String.valueOf(pv.intValue()) : "null";
        calls.add(p.json() + ",\"r\":" + r + "}");
        boolean stillIn = false; // another call of this class still running (a compare that compares)
        for (Deque<Pending> d : pending.values()) for (Pending q : d) stillIn |= q.method().declaringType().equals(p.method().declaringType());
        MethodExitRequest exit = exits.get(p.method().declaringType());
        if (!stillIn && exit != null) exit.disable();
    }

    /**
     * Who asked for the comparison: the nearest student method below (the test, or the student's own
     * sort), its line, and the library sort in between, if any ("ArrayList.sort").
     */
    private void caller(List<StackFrame> frames, StringBuilder sb) {
        for (int i = 1; i < frames.size(); i++) {
            Location loc = frames.get(i).location();
            Method m = loc.method();
            if (!isUser(loc.declaringType().name()) || m.isBridge() || m.isSynthetic() && !m.name().startsWith("lambda$")) continue;
            sb.append(",\"caller\":").append(Json.str(m.name().equals("<init>") ? "new " + simpleName(loc.declaringType().name()) : m.name()))
              .append(",\"line\":").append(loc.lineNumber());
            try {
                String path = loc.sourcePath().replace('\\', '/');
                if (!path.equals(compiled.mainSource())) sb.append(",\"file\":").append(Json.str(path));
            } catch (AbsentInformationException ignored) { }
            Location via = frames.get(i - 1).location();
            if (!isUser(via.declaringType().name())) {
                sb.append(",\"via\":").append(Json.str(simpleName(via.declaringType().name()) + "." + via.method().name()));
            }
            return;
        }
    }

    private boolean isUser(String typeName) {
        if (typeName.contains("$$") || typeName.contains("/")) return false;
        String outer = typeName.contains("$") ? typeName.substring(0, typeName.indexOf('$')) : typeName;
        return compiled.userClasses().contains(outer) || compiled.userClasses().contains(typeName);
    }

    /** An object's id, described once (comparisons don't change the objects they look at). */
    private String ref(Value v) {
        if (!(v instanceof ObjectReference o)) return "null";
        long id = o.uniqueID();
        if (!objects.containsKey(id)) objects.put(id, describe(o));
        return String.valueOf(id);
    }

    private String describe(ObjectReference o) {
        ReferenceType rt = o.referenceType();
        StringBuilder sb = new StringBuilder("{\"type\":").append(Json.str(simpleName(rt.name()))).append(",\"fields\":[");
        if (o instanceof StringReference s) {
            sb.append("[\"value\",").append(Json.str(quote(s.value()))).append(']');
            return sb.append("]}").toString();
        }
        List<Field> all = new ArrayList<>();
        for (Field f : rt.allFields()) if (!f.isStatic() && !f.isSynthetic()) all.add(f);
        // Plain values (numbers, text) first: those are what comparators usually look at.
        List<Field> fields = new ArrayList<>();
        for (Field f : all) if (fields.size() < MAX_FIELDS && plain(f)) fields.add(f);
        for (Field f : all) if (fields.size() < MAX_FIELDS && !plain(f)) fields.add(f);
        Map<Field, Value> values = fields.isEmpty() ? Map.of() : o.getValues(fields);
        for (int i = 0; i < fields.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append('[').append(Json.str(fields.get(i).name())).append(',').append(Json.str(text(values.get(fields.get(i)), true))).append(']');
        }
        return sb.append("]}").toString();
    }

    private static boolean plain(Field f) {
        String t = f.typeName();
        return !t.contains(".") && !t.endsWith("]") || t.equals("java.lang.String") || t.startsWith("java.lang.")
                && List.of("Integer", "Long", "Double", "Float", "Short", "Byte", "Character", "Boolean").contains(t.substring(10));
    }

    /**
     * A field's value in a few characters: numbers, text, boxed numbers, enum constants, dates; a
     * student object by its first text field ("Nebraska" for a Team); else the type.
     */
    private String text(Value v, boolean followLinks) {
        if (v == null) return "null";
        if (v instanceof PrimitiveValue) return v.toString();
        if (v instanceof StringReference s) return quote(s.value());
        if (v instanceof ObjectReference o) {
            ReferenceType rt = o.referenceType();
            if (rt instanceof ClassType ct && ct.isEnum()) {
                Field name = rt.fieldByName("name");
                if (name != null && o.getValue(name) instanceof StringReference s) return s.value();
            }
            if (rt.name().equals("java.util.Date") || rt.name().equals("java.sql.Date")) {
                Field time = rt.fieldByName("fastTime");
                if (time != null && o.getValue(time) instanceof LongValue ms) {
                    return java.time.Instant.ofEpochMilli(ms.value()).atZone(java.time.ZoneId.systemDefault()).toLocalDate().toString();
                }
            }
            if (rt.name().startsWith("java.lang.")) {
                Field value = rt.fieldByName("value");
                if (value != null && o.getValue(value) instanceof PrimitiveValue p) return p.toString();
            }
            if (followLinks && isUser(rt.name())) {
                String cached = refTexts.get(o.uniqueID());
                if (cached != null) return cached;
                String label = simpleName(rt.name());
                for (Field f : rt.allFields()) {
                    if (!f.isStatic() && f.typeName().equals("java.lang.String") && o.getValue(f) instanceof StringReference s) {
                        label = label + " " + quote(s.value());
                        break;
                    }
                }
                refTexts.put(o.uniqueID(), label);
                return label;
            }
            return simpleName(rt.name());
        }
        return v.toString();
    }

    private static String quote(String s) {
        return "\"" + (s.length() > 30 ? s.substring(0, 29) + "…" : s) + "\"";
    }

    private static String simpleName(String name) {
        return name.substring(name.lastIndexOf('.') + 1).replace('$', '.');
    }

    private static void discard(InputStream in) {
        try {
            int n;
            while ((n = in.available()) > 0) in.skipNBytes(Math.min(n, 65536));
        } catch (IOException ignored) { }
    }
}
