package javalens;

import com.sun.source.tree.*;
import com.sun.source.util.*;

import javax.lang.model.element.Modifier;
import javax.tools.*;
import java.io.IOException;
import java.net.URLClassLoader;
import java.nio.file.*;
import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/** Compiles student code to a temp directory using the JDK's built-in compiler (no external javac process). */
public final class Compiler {
    /** A compile message. file: the source's path for errors in another file of the project, null for the main file. */
    public record Diag(long line, long col, long endCol, String message, String severity, String file) {
        public Diag(long line, long col, long endCol, String message, String severity) {
            this(line, col, endCol, message, severity, null);
        }
    }

    /** Another source file of the program, e.g. "edu/unl/raikes/memory/models/Year.java". */
    public record Source(String path, String code) {}

    /**
     * finalLocals: "SimpleClass.method.var" for every local/parameter declared final (javac drops
     * that from the class file, so we read it from the source). stringLiterals: every "..." literal.
     * mainSource: the main file's path relative to the source root (what JDI reports as its source path).
     * jars: library jars of the project (VS Code), on the classpath when compiling and running.
     * workDir: the folder the program runs in, so it finds its data files (null: wherever the server runs).
     * startClass / startMethod: where recording starts (everything before runs at full speed, unrecorded);
     * null: at main. For a test, mainClass is a generated runner and these name the test method.
     */
    public record Result(boolean ok, Path dir, String mainClass, Set<String> userClasses, List<Diag> diags,
                         Set<String> finalLocals, Set<String> stringLiterals, String mainSource,
                         List<Path> jars, Path workDir, String startClass, String startMethod) {
        public Result(boolean ok, Path dir, String mainClass, Set<String> userClasses, List<Diag> diags,
                      Set<String> finalLocals, Set<String> stringLiterals, String mainSource) {
            this(ok, dir, mainClass, userClasses, diags, finalLocals, stringLiterals, mainSource, List.of(), null, null, null);
        }

        /** The class whose method recording starts in. */
        public String startClassOrMain() { return startClass != null ? startClass : mainClass; }
        public String startMethodOrMain() { return startMethod != null ? startMethod : "main"; }

        /** A test is running: the generated runner catches what the test throws. */
        public boolean isTestRun() { return mainClass != null && mainClass.endsWith("." + TEST_RUNNER) || TEST_RUNNER.equals(mainClass); }

        /** The program's classpath: its compiled classes, then the project's jars. */
        public String classpath() {
            StringBuilder cp = new StringBuilder(dir.toString());
            for (Path jar : jars) cp.append(java.io.File.pathSeparator).append(jar);
            return cp.toString();
        }
    }

    private static final Pattern PUBLIC_CLASS =
            Pattern.compile("public\\s+(?:(?:final|abstract)\\s+)*(?:class|interface|enum|record)\\s+(\\w+)");
    private static final Pattern PACKAGE = Pattern.compile("^\\s*package\\s+([\\w.]+)\\s*;", Pattern.MULTILINE);
    private static final int MAX_SOURCES = 300;

    /** The file name must match the public class name (or anything, for a class with no "public"). */
    public static String fileNameFor(String code) {
        Matcher m = PUBLIC_CLASS.matcher(code);
        return (m.find() ? m.group(1) : "Main") + ".java";
    }

    /** One file on its own (the web page). */
    public static Result compile(String code) throws IOException {
        return compile(code, null, List.of());
    }

    /**
     * The main file plus the rest of its project (the VS Code extension sends every .java file under
     * the source root, so imports between files and packages work). Paths are relative to that root.
     */
    public static Result compile(String code, String mainPath, List<Source> others) throws IOException {
        return compile(code, mainPath, others, List.of(), null, null);
    }

    /** One test method to run instead of main: "edu.unl.raikes.SongTest" and "testEquals". */
    public record TestTarget(String className, String method) {
        private static final Pattern NAME = Pattern.compile("[A-Za-z_$][\\w$]*(\\.[A-Za-z_$][\\w$]*)*");
        private static final Pattern METHOD = Pattern.compile("[A-Za-z_$][\\w$]*");

        /** Null unless both are plain Java names (they go into generated source). */
        public static TestTarget of(String className, String method) {
            if (className == null || method == null || !NAME.matcher(className).matches() || !METHOD.matcher(method).matches()) return null;
            return new TestTarget(className, method);
        }

        String pkg() { return className.contains(".") ? className.substring(0, className.lastIndexOf('.')) : ""; }
        String simpleName() { return className.substring(className.lastIndexOf('.') + 1); }
    }

    static final String TEST_RUNNER = "JavaLensTestRun";

    /**
     * A project with library jars and a folder to run in (VS Code, never class mode), and optionally
     * a test method to run instead of main.
     */
    public static Result compile(String code, String mainPath, List<Source> others, List<Path> jars, Path workDir,
                                 TestTarget test) throws IOException {
        jars = List.copyOf(jars);
        String mainRel = mainPath != null && !mainPath.isBlank() ? mainPath : fileNameFor(code);
        Path dir = Files.createTempDirectory("javalens");
        Path srcRoot = dir.resolve("src");
        Path mainSrc = place(srcRoot, mainRel);
        Files.writeString(mainSrc, code);
        List<Path> sources = new ArrayList<>(List.of(mainSrc));
        for (Source s : others) {
            if (sources.size() >= MAX_SOURCES) break;
            Path p = place(srcRoot, s.path());
            if (p.equals(mainSrc) || !p.toString().endsWith(".java")) continue;
            Files.writeString(p, s.code());
            sources.add(p);
        }
        // Tests: the JUnit stand-in (unless the project brings JUnit itself), and a runner whose
        // main calls the test. javac compiles only the stand-in classes the code actually uses.
        boolean usesJUnit = code.contains("org.junit") || others.stream().anyMatch(o -> o.code().contains("org.junit"));
        if (usesJUnit && !jarsHave(jars, "org/junit/")) {
            for (var e : JUnitShim.sources().entrySet()) {
                Path p = place(srcRoot, e.getKey());
                if (!Files.exists(p)) Files.writeString(p, e.getValue());
            }
        }
        Path runnerSrc = null;
        if (test != null) {
            runnerSrc = place(srcRoot, (test.pkg().isEmpty() ? "" : test.pkg().replace('.', '/') + "/") + TEST_RUNNER + ".java");
            Files.writeString(runnerSrc, testRunner(test));
        }

        JavaCompiler javac = ToolProvider.getSystemJavaCompiler();
        DiagnosticCollector<JavaFileObject> collector = new DiagnosticCollector<>();
        boolean ok;
        Set<String> finalLocals = new HashSet<>();
        Set<String> literals = new LinkedHashSet<>();
        try (StandardJavaFileManager fm = javac.getStandardFileManager(collector, null, null)) {
            // Compile only the main file; javac pulls in the other files it actually uses from the
            // source path. Unrelated files sitting in the same folder (even broken ones) never matter.
            List<String> options = new ArrayList<>(List.of("-g", "-d", dir.toString(), "-sourcepath", srcRoot.toString(),
                    "-implicit:class", "-Xlint:none", "-proc:none"));
            if (!jars.isEmpty()) {
                StringBuilder cp = new StringBuilder();
                for (Path jar : jars) cp.append(cp.isEmpty() ? "" : java.io.File.pathSeparator).append(jar);
                options.addAll(List.of("-classpath", cp.toString()));
            }
            List<Path> roots = runnerSrc == null ? List.of(mainSrc) : List.of(mainSrc, runnerSrc);
            JavacTask task = (JavacTask) javac.getTask(null, fm, collector, options, null, fm.getJavaFileObjectsFromPaths(roots));
            task.addTaskListener(new TaskListener() {
                @Override public void finished(TaskEvent e) {
                    if (e.getKind() == TaskEvent.Kind.PARSE) scanSource(e.getCompilationUnit(), finalLocals, literals);
                }
            });
            ok = task.call();
        }

        List<Diag> diags = new ArrayList<>();
        boolean runnerFailed = false;
        for (Diagnostic<? extends JavaFileObject> d : collector.getDiagnostics()) {
            if (d.getKind() == Diagnostic.Kind.NOTE) continue;
            if (runnerSrc != null && d.getSource() != null && Path.of(d.getSource().toUri()).equals(runnerSrc)) {
                // The runner only fails to compile when the test isn't there (renamed, or no longer a test).
                if (d.getKind() == Diagnostic.Kind.ERROR && !runnerFailed) {
                    runnerFailed = true;
                    diags.add(new Diag(1, 1, 2, "Can't find the test " + test.simpleName() + "." + test.method()
                            + "(). Pick another one next to Run.", "error"));
                }
                continue;
            }
            long len = Math.max(1, d.getEndPosition() - d.getStartPosition());
            long col = Math.max(1, d.getColumnNumber());
            String sev = d.getKind() == Diagnostic.Kind.ERROR ? "error" : "warning";
            String file = null;
            if (d.getSource() != null) {
                Path p = Path.of(d.getSource().toUri());
                if (!p.equals(mainSrc) && p.startsWith(srcRoot)) file = srcRoot.relativize(p).toString().replace('\\', '/');
            }
            diags.add(new Diag(d.getLineNumber(), col, col + len, d.getMessage(Locale.ENGLISH), sev, file));
        }
        String mainSource = mainRel.replace('\\', '/');
        if (!ok) return new Result(false, dir, null, Set.of(), diags, finalLocals, literals, mainSource, jars, workDir, null, null);

        // Every compiled class by its full name (edu.unl.raikes.memory.Application), packages included.
        Set<String> classes = new LinkedHashSet<>();
        try (Stream<Path> files = Files.walk(dir)) {
            files.filter(p -> p.toString().endsWith(".class"))
                 .map(p -> dir.relativize(p).toString().replace('\\', '/'))
                 .sorted()
                 .map(n -> n.substring(0, n.length() - ".class".length()).replace('/', '.'))
                 // the stand-in and the runner aren't the student's code: never shown
                 .filter(n -> !n.startsWith("org.junit.") && !n.equals(TEST_RUNNER) && !n.endsWith("." + TEST_RUNNER))
                 .forEach(classes::add);
        }
        if (test != null) {
            String runner = test.pkg().isEmpty() ? TEST_RUNNER : test.pkg() + "." + TEST_RUNNER;
            return new Result(true, dir, runner, classes, diags, finalLocals, literals, mainSource, jars, workDir,
                    test.className(), test.method());
        }

        Matcher pkg = PACKAGE.matcher(code);
        String simple = Path.of(mainRel).getFileName().toString().replace(".java", "");
        String preferred = (pkg.find() ? pkg.group(1) + "." : "") + simple;
        String mainClass = findMainClass(dir, jars, classes, preferred);
        if (mainClass == null) {
            diags.add(new Diag(1, 1, 2, "No main method found. Add: public static void main(String[] args)", "error"));
            return new Result(false, dir, null, classes, diags, finalLocals, literals, mainSource, jars, workDir, null, null);
        }
        return new Result(true, dir, mainClass, classes, diags, finalLocals, literals, mainSource, jars, workDir, null, null);
    }

    private static boolean jarsHave(List<Path> jars, String prefix) {
        for (Path jar : jars) {
            try (java.util.jar.JarFile jf = new java.util.jar.JarFile(jar.toFile())) {
                if (jf.stream().anyMatch(e -> e.getName().startsWith(prefix))) return true;
            } catch (IOException ignored) { }
        }
        return false;
    }

    /**
     * The runner's source: set up like JUnit does (@BeforeAll/@BeforeClass, a new instance,
     * @BeforeEach/@Before), call the test directly so the stack shows only the student's code, then
     * @AfterEach/@After, and print whether it passed. In the test's package, so a package-private test
     * class works. Tracing starts at the test method, so the setup runs at full speed.
     */
    private static String testRunner(TestTarget t) {
        String pkg = t.pkg().isEmpty() ? "" : "package " + t.pkg() + ";\n";
        return pkg + """
                final class %1$s {
                    public static void main(String[] args) throws Throwable {
                        Class<?> c = %2$s.class;
                        String name = "%3$s";
                        call(c, null, true, "BeforeClass", "BeforeAll");
                        java.lang.reflect.Constructor<?> k = c.getDeclaredConstructor();
                        k.setAccessible(true);
                        %2$s test = (%2$s) k.newInstance();
                        try {
                            call(c, test, false, "Before", "BeforeEach");
                        } catch (java.lang.reflect.InvocationTargetException e) {
                            System.out.println("Setup failed before " + name + ": " + e.getCause());
                            return;
                        }
                        Class<? extends Throwable> expected = expected(c, name);
                        Throwable failure = null;
                        try {
                            test.%3$s();
                        } catch (Throwable e) {
                            failure = e;
                        }
                        try {
                            call(c, test, false, "After", "AfterEach");
                            call(c, null, true, "AfterClass", "AfterAll");
                        } catch (java.lang.reflect.InvocationTargetException e) {
                            if (failure == null) failure = e.getCause();
                        }
                        if (expected != null) {
                            if (failure == null) failure = new AssertionError("Expected exception: " + expected.getName());
                            else if (expected.isInstance(failure)) failure = null;
                        }
                        if (failure == null) System.out.println("Test passed: " + name);
                        else System.out.println("Test failed: " + name + "\\n  " + failure);
                    }

                    /** Runs the methods with one of these annotations (by simple name), superclasses' first. */
                    private static void call(Class<?> c, Object on, boolean statics, String... annotations) throws Throwable {
                        if (c == null || c == Object.class) return;
                        call(c.getSuperclass(), on, statics, annotations);
                        for (java.lang.reflect.Method m : c.getDeclaredMethods()) {
                            if (java.lang.reflect.Modifier.isStatic(m.getModifiers()) != statics || m.getParameterCount() != 0) continue;
                            for (java.lang.annotation.Annotation a : m.getAnnotations()) {
                                String n = a.annotationType().getName();
                                if (!n.startsWith("org.junit.")) continue;
                                for (String want : annotations) {
                                    if (a.annotationType().getSimpleName().equals(want)) {
                                        m.setAccessible(true);
                                        m.invoke(on);
                                    }
                                }
                            }
                        }
                    }

                    /** JUnit 4's @Test(expected = X.class). */
                    @SuppressWarnings("unchecked")
                    private static Class<? extends Throwable> expected(Class<?> c, String name) {
                        for (Class<?> k = c; k != null; k = k.getSuperclass()) {
                            try {
                                for (java.lang.annotation.Annotation a : k.getDeclaredMethod(name).getAnnotations()) {
                                    if (!a.annotationType().getName().equals("org.junit.Test")) continue;
                                    Object x = a.annotationType().getMethod("expected").invoke(a);
                                    if (x instanceof Class<?> e && Throwable.class.isAssignableFrom(e) && !e.getSimpleName().equals("None")) {
                                        return (Class<? extends Throwable>) e;
                                    }
                                }
                                return null;
                            } catch (ReflectiveOperationException e) {
                                // not declared here: look in the superclass
                            }
                        }
                        return null;
                    }
                }
                """.formatted(TEST_RUNNER, t.simpleName(), t.method());
    }

    /** Where a source file goes under the temp source root; refuses paths that would escape it. */
    private static Path place(Path srcRoot, String rel) throws IOException {
        Path p = srcRoot.resolve(rel.replace('\\', '/')).normalize();
        if (!p.startsWith(srcRoot) || rel.startsWith("/")) throw new IOException("Bad source path: " + rel);
        Files.createDirectories(p.getParent());
        return p;
    }

    /** Collects final locals/parameters (keyed by enclosing class + method) and string literals. */
    private static void scanSource(CompilationUnitTree unit, Set<String> finalLocals, Set<String> literals) {
        if (unit == null) return;
        new TreeScanner<Void, Void>() {
            private final Deque<String> classes = new ArrayDeque<>();
            private String method = null;

            @Override public Void visitClass(ClassTree t, Void v) {
                String savedMethod = method;
                classes.push(t.getSimpleName().toString());
                method = null;
                try { return super.visitClass(t, v); } finally { classes.pop(); method = savedMethod; }
            }

            @Override public Void visitMethod(MethodTree t, Void v) {
                String saved = method;
                method = t.getName().contentEquals("<init>") ? "<init>" : t.getName().toString();
                try { return super.visitMethod(t, v); } finally { method = saved; }
            }

            @Override public Void visitVariable(VariableTree t, Void v) {
                if (method != null && !classes.isEmpty() && t.getModifiers().getFlags().contains(Modifier.FINAL)) {
                    finalLocals.add(classes.peek() + "." + method + "." + t.getName());
                }
                return super.visitVariable(t, v);
            }

            @Override public Void visitLiteral(LiteralTree t, Void v) {
                if (t.getKind() == Tree.Kind.STRING_LITERAL && t.getValue() instanceof String s && literals.size() < 500) literals.add(s);
                return super.visitLiteral(t, v);
            }
        }.scan(unit, null);
    }

    /** Load classes WITHOUT initializing them (so no student code runs here) and look for a main method. */
    private static String findMainClass(Path dir, List<Path> jars, Set<String> classes, String preferred) {
        List<java.net.URL> urls = new ArrayList<>();
        try {
            urls.add(dir.toUri().toURL());
            for (Path jar : jars) urls.add(jar.toUri().toURL());
        } catch (java.net.MalformedURLException e) { return null; }
        try (URLClassLoader loader = new URLClassLoader(urls.toArray(new java.net.URL[0]), null)) {
            List<String> order = new ArrayList<>();
            order.add(preferred);
            order.addAll(classes);
            for (String name : order) {
                if (!classes.contains(name)) continue;
                try {
                    Class<?> c = Class.forName(name, false, loader);
                    for (var method : c.getDeclaredMethods()) {
                        if (method.getName().equals("main")) return name;
                    }
                } catch (Throwable ignored) { }
            }
        } catch (IOException ignored) { }
        return null;
    }

    public static void deleteQuietly(Path dir) {
        if (dir == null) return;
        try (Stream<Path> walk = Files.walk(dir)) {
            walk.sorted(Comparator.reverseOrder()).forEach(p -> p.toFile().delete());
        } catch (IOException ignored) { }
    }
}
