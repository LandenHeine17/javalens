package javalens;

import com.sun.source.tree.*;
import com.sun.source.util.JavacTask;
import com.sun.source.util.SourcePositions;
import com.sun.source.util.TreeScanner;
import com.sun.source.util.Trees;

import javax.lang.model.element.Modifier;
import javax.tools.JavaFileObject;
import javax.tools.SimpleJavaFileObject;
import javax.tools.ToolProvider;
import java.net.URI;
import java.util.*;

/**
 * The program's classes as written in the source: parents, fields and methods (the Classes tab).
 * Only parses, never runs anything. pytrace.py makes the same JSON for Python (its outline function).
 */
final class ClassOutline {
    private ClassOutline() {}

    /** The classes that were compiled into this program, in source order, as a JSON array. */
    static String json(Compiler.Result compiled, String code, List<Compiler.Source> others) {
        Set<String> used = new HashSet<>();
        for (String c : compiled.userClasses()) used.add(c.contains("$") ? c.substring(0, c.indexOf('$')) : c);
        List<String> out = new ArrayList<>();
        try {
            outline(code, null, used, out);
            for (Compiler.Source s : others) {
                String path = s.path().replace('\\', '/');
                if (!path.endsWith(".java") || path.equals(compiled.mainSource())) continue;
                if (used.contains(path.substring(0, path.length() - 5).replace('/', '.'))) outline(s.code(), path, used, out);
            }
        } catch (Exception e) {
            e.printStackTrace(); // the trace is still good without it
        }
        return "[" + String.join(",", out) + "]";
    }

    private static void outline(String code, String file, Set<String> used, List<String> out) throws Exception {
        JavaFileObject source = new SimpleJavaFileObject(URI.create("string:///Source.java"), JavaFileObject.Kind.SOURCE) {
            @Override public CharSequence getCharContent(boolean ignore) { return code; }
        };
        JavacTask task = (JavacTask) ToolProvider.getSystemJavaCompiler()
                .getTask(null, null, d -> { }, List.of("-proc:none"), null, List.of(source));
        SourcePositions positions = Trees.instance(task).getSourcePositions();
        for (CompilationUnitTree unit : task.parse()) {
            String pkg = unit.getPackageName() == null ? "" : unit.getPackageName() + ".";
            new TreeScanner<Void, String>() {
                @Override public Void visitClass(ClassTree t, String owner) {
                    String name = t.getSimpleName().toString();
                    if (!name.isEmpty() && (owner != null || used.contains(pkg + name))) out.add(describe(t, unit, positions, file, owner));
                    return super.visitClass(t, name.isEmpty() ? owner : name);
                }
            }.scan(unit, null);
        }
    }

    private static String describe(ClassTree t, CompilationUnitTree unit, SourcePositions positions, String file, String owner) {
        String kind = switch (t.getKind()) {
            case INTERFACE -> "interface";
            case ENUM -> "enum";
            case RECORD -> "record";
            default -> t.getModifiers().getFlags().contains(Modifier.ABSTRACT) ? "abstract" : "class";
        };
        List<String> bases = new ArrayList<>();
        if (t.getExtendsClause() != null) bases.add(simple(t.getExtendsClause()));
        for (Tree i : t.getImplementsClause()) bases.add(simple(i));

        List<String> fields = new ArrayList<>(), methods = new ArrayList<>();
        for (Tree m : t.getMembers()) {
            if (m instanceof VariableTree v) {
                boolean constant = kind.equals("enum") && v.getType() instanceof IdentifierTree id && id.getName().contentEquals(t.getSimpleName());
                boolean shared = constant || kind.equals("interface") || v.getModifiers().getFlags().contains(Modifier.STATIC);
                fields.add("{\"name\":" + Json.str(v.getName().toString()) + ",\"type\":" + Json.str(String.valueOf(v.getType()))
                        + (shared ? ",\"static\":true" : "") + "}");
            } else if (m instanceof MethodTree f) {
                long line = line(f, unit, positions);
                if (line < 0) continue; // written by the compiler
                List<String> params = new ArrayList<>();
                for (VariableTree p : f.getParameters()) params.add(Json.str(p.getType() + " " + p.getName()));
                Set<Modifier> flags = f.getModifiers().getFlags();
                boolean isAbstract = flags.contains(Modifier.ABSTRACT) || (kind.equals("interface") && f.getBody() == null);
                String name = f.getName().contentEquals("<init>") ? t.getSimpleName().toString() : f.getName().toString();
                methods.add("{\"name\":" + Json.str(name) + ",\"params\":[" + String.join(",", params) + "],\"line\":" + line
                        + (flags.contains(Modifier.STATIC) ? ",\"static\":true" : "") + (isAbstract ? ",\"abstract\":true" : "") + "}");
            }
        }
        return "{\"cls\":" + Json.str(t.getSimpleName().toString()) + ",\"kind\":" + Json.str(kind)
                + ",\"bases\":[" + String.join(",", bases.stream().map(Json::str).toList()) + "],\"line\":" + line(t, unit, positions)
                + ",\"fields\":[" + String.join(",", fields) + "],\"methods\":[" + String.join(",", methods) + "]"
                + (owner != null ? ",\"owner\":" + Json.str(owner) : "")
                + (file != null ? ",\"file\":" + Json.str(file) : "") + "}";
    }

    private static long line(Tree t, CompilationUnitTree unit, SourcePositions positions) {
        long pos = positions.getStartPosition(unit, t);
        return pos < 0 ? -1 : unit.getLineMap().getLineNumber(pos);
    }

    /** "java.util.List<Song>" -> "List". */
    private static String simple(Tree type) {
        String s = type.toString().replaceAll("<.*", "");
        return s.substring(s.lastIndexOf('.') + 1);
    }
}
