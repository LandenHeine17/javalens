package javalens;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Compiles a C++ program with the compiler installed on this computer (g++ or clang++) and runs it under the
 * debugger that comes with it (gdb or lldb). The tracing itself is done inside the debugger, by the script
 * cpptrace.py (in the server's resources), which writes the same trace format as {@link Tracer}'s.
 */
public final class CppRunner {
    private CppRunner() {}

    private static final String OS = System.getProperty("os.name").toLowerCase(Locale.ROOT);
    private static final boolean WINDOWS = OS.contains("win"), MAC = OS.contains("mac");
    private static final int TRACE_SECONDS = MAC ? 6 : 3, COUNT_SECONDS = 4; // each stop in a Mac's debugger takes much longer
    /** The script stops itself; this is for a debugger that hangs. */
    private static final long KILL_AFTER_MS = MAC ? 16_000 : 12_000;
    private static final long COMPILE_LIMIT_MS = 60_000;

    static final String HOW_TO_INSTALL = MAC ? "Run this in Terminal: xcode-select --install"
            : WINDOWS ? "Install MSYS2 (msys2.org), then run this in its UCRT64 window: "
                    + "pacman -S mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-gdb"
            : "On Ubuntu or Debian: sudo apt install g++ gdb. On Fedora: sudo dnf install gcc-c++ gdb";
    static final String NO_COMPILER = "A C++ compiler wasn't found on this computer. " + HOW_TO_INSTALL
            + ". If you have one somewhere else, set JAVALENS_CXX to it.";
    static final String NO_DEBUGGER = "JavaLens shows C++ programs with a debugger (gdb or lldb, with Python support), and none was found. "
            + HOW_TO_INSTALL + ". If you have one somewhere else, set JAVALENS_DEBUGGER to it.";

    // ------------------------------------------------------------------ the compiler and the debugger

    record Tool(String path, boolean llvm) {} // llvm: clang++ or lldb, rather than g++ or gdb

    private static final Map<String, Tool> FOUND = new HashMap<>(); // the ones that worked; a missing one may be installed meanwhile

    /** The compiler to use: the one asked for if it works, else the first one found. */
    static synchronized Tool compiler(String wanted) {
        return find("compiler", wanted, System.getenv("JAVALENS_CXX"), List.of("g++", "clang++", "c++"), CppRunner::asCompiler);
    }

    static synchronized Tool debugger(Tool compiler) {
        List<String> names = new ArrayList<>(MAC ? List.of("lldb", "gdb") : List.of("gdb", "lldb"));
        String nextTo = compiler == null ? null : new File(compiler.path).getParent(); // null: it's on the PATH, and so is its debugger
        if (nextTo != null) for (String n : List.copyOf(names).reversed()) names.addFirst(nextTo + File.separator + n + (WINDOWS ? ".exe" : ""));
        return find("debugger", null, System.getenv("JAVALENS_DEBUGGER"), names, CppRunner::asDebugger);
    }

    private interface Check { Tool apply(String path); }

    private static Tool find(String what, String wanted, String set, List<String> names, Check check) {
        List<String> candidates = new ArrayList<>();
        if (wanted != null && !wanted.isBlank() && Path.of(wanted).isAbsolute()) candidates.add(wanted);
        if (set != null && !set.isBlank()) candidates.add(set);
        String key = what + candidates + names;
        if (FOUND.containsKey(key)) return FOUND.get(key);
        // Apple's stand-ins for these programs open an "install the developer tools" window when they aren't there.
        if (!MAC || said(List.of("xcode-select", "-p")) != null) candidates.addAll(names);
        if (WINDOWS) {
            for (String dir : List.of("C:\\msys64\\ucrt64\\bin", "C:\\msys64\\mingw64\\bin", "C:\\msys64\\clang64\\bin", "C:\\mingw64\\bin", "C:\\MinGW\\bin")) {
                for (String name : names) candidates.add(dir + "\\" + name + ".exe");
            }
        }
        for (String c : candidates) {
            if (new File(c).isAbsolute() && !new File(c).isFile()) continue;
            Tool t = check.apply(c);
            if (t != null) {
                FOUND.put(key, t);
                return t;
            }
        }
        return null;
    }

    private static Tool asCompiler(String path) {
        String said = said(List.of(path, "--version"));
        return said == null ? null : new Tool(path, said.contains("clang"));
    }

    private static Tool asDebugger(String path) {
        String python = "import sys; print('python', 6 * 7, sys.version_info >= (3, 8))";
        String said = said(List.of(path, "-nx", "-batch", "-ex", "python " + python));
        if (said != null && said.contains("python 42 True")) return new Tool(path, false);
        said = said(List.of(path, "--no-lldbinit", "--batch", "-o", "script " + python));
        return said != null && said.contains("python 42 True") ? new Tool(path, true) : null;
    }

    /** What a command prints, or null if it isn't there or fails. */
    private static String said(List<String> cmd) {
        Path log = null;
        try {
            log = Files.createTempFile("javalens", ".txt");
            try (Child p = new Child(tool(cmd, null, log))) {
                return p.waitFor(15_000, null) && p.exitValue() == 0 ? Files.readString(log, StandardCharsets.ISO_8859_1) : null;
            }
        } catch (IOException e) {
            return null;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return null;
        } finally {
            if (log != null) log.toFile().delete();
        }
    }

    private static ProcessBuilder tool(List<String> cmd, Path dir, Path log) {
        ProcessBuilder pb = new ProcessBuilder(cmd).redirectErrorStream(true).redirectOutput(log.toFile());
        if (dir != null) pb.directory(dir.toFile());
        pb.environment().put("LC_ALL", "C"); // messages in English, which is what's looked for in them
        File program = new File(cmd.get(0));
        if (WINDOWS && program.isAbsolute()) { // its libraries are next to it
            for (String name : List.copyOf(pb.environment().keySet())) {
                if (name.equalsIgnoreCase("PATH")) pb.environment().merge(name, "", (old, x) -> program.getParent() + File.pathSeparator + old);
            }
        }
        return pb;
    }

    // ------------------------------------------------------------------ running

    /** Traces (or, for the Growth tab, counts) the program in the request, and returns the result JSON. */
    static String run(Map<String, String> req, List<Compiler.Source> others, Path workDir, boolean count) throws IOException, InterruptedException {
        Tool compiler = compiler(req.get("cxx"));
        if (compiler == null) return Api.serverMessage(NO_COMPILER);
        Tool debugger = count ? null : debugger(compiler);
        if (!count && debugger == null) return Api.serverMessage(NO_DEBUGGER);

        Program program = Program.of(req, others);
        if (!isSource(program.units.get(0))) {
            return compileReply("[" + diagnostic(1, 1, 2, "This is a header. Run the .cpp file that has main() in it: JavaLens finds the headers itself.", "error", null) + "]");
        }
        Build build;
        String client = req.get("client");
        long number = client == null ? 0 : Long.parseLong(req.getOrDefault("runNumber", "0"));
        if (client != null) LATEST.merge(client, number, Math::max);
        try {
            build = build(program, compiler, count, () -> client != null && LATEST.getOrDefault(client, number) > number);
        } catch (Refused e) {
            return e.getMessage();
        }
        Path dir = Files.createTempDirectory("javalens");
        try {
            Path runDir = workDir != null ? workDir : Files.createDirectory(dir.resolve("run")); // a lone program runs in an empty folder
            Path in = dir.resolve("in.txt"), out = Files.createFile(dir.resolve("out.txt"));
            Files.writeString(in, req.getOrDefault("stdin", ""));
            Map<String, String> env = new HashMap<>(Map.of("LENS_IN", in.toString(), "LENS_OUT", out.toString()));
            if (program.test != null) env.put("LENS_TEST", program.test);
            String result = count ? count(build, runDir, dir, env, compiler) : trace(build, program, runDir, dir, env, debugger);
            if (!result.startsWith("{\"ok\":true") || count) return result;
            return result.substring(0, result.length() - 1) + ",\"classes\":" + CppOutline.json(build.sources, program.main)
                    + ",\"diagnostics\":" + build.warnings + "}";
        } finally {
            Compiler.deleteQuietly(dir);
            build.release();
        }
    }

    private static String trace(Build build, Program program, Path runDir, Path dir, Map<String, String> env, Tool debugger)
            throws IOException, InterruptedException {
        Path result = dir.resolve("result.json"), log = dir.resolve("log.txt"), job = dir.resolve("job.json");
        Path script = copy("cpptrace.py", dir.resolve("cpptrace.py"));
        copy("pytrace.py", dir.resolve("pytrace.py")); // the script uses a few of its parts
        StringBuilder files = new StringBuilder();
        for (var e : build.sources.entrySet()) {
            files.append(files.isEmpty() ? "" : ",").append(Json.str(build.src.resolve(e.getKey()).toString())).append(":{\"rel\":").append(Json.str(e.getKey()))
                    .append(",\"lines\":").append(e.getValue().split("\n", -1).length).append('}');
        }
        Files.writeString(job, "{\"exe\":" + Json.str(build.exe.toString()) + ",\"cwd\":" + Json.str(runDir.toString())
                + ",\"files\":{" + files + "},\"main\":" + Json.str(program.main) + ",\"test\":" + Json.str(program.test)
                + ",\"output\":" + Json.str(env.get("LENS_OUT")) + ",\"result\":" + Json.str(result.toString())
                + ",\"seconds\":" + TRACE_SECONDS + "}");
        env.put("JAVALENS_JOB", job.toString());
        env.put("PYTHONDONTWRITEBYTECODE", "1");
        ProcessBuilder pb = tool(debugger.llvm
                ? List.of(debugger.path, "--no-lldbinit", "--batch", "-o", "command script import \"" + script + "\"")
                : List.of(debugger.path, "-nx", "-batch", "-iex", "set auto-load no", "-x", script.toString()), runDir, log);
        pb.environment().putAll(env);
        pb.environment().remove("LC_ALL"); // the student's program runs with the computer's own settings
        try (Child process = new Child(pb)) {
            boolean ended = process.waitFor(KILL_AFTER_MS, () -> Files.exists(result));
            if (Files.exists(result)) return Files.readString(result);
            String said = new String(Files.readAllBytes(log), StandardCharsets.UTF_8).strip();
            if (MAC && (!ended || said.contains("developer mode") || said.contains("not allowed to attach"))) {
                return Api.serverMessage("macOS didn't let the debugger start the program. Run this once in Terminal, then try again: sudo DevToolsSecurity -enable");
            }
            return Api.serverMessage((ended ? "The debugger stopped unexpectedly. " : "The debugger didn't answer in time. ")
                    + said.substring(Math.max(0, said.length() - 600)));
        }
    }

    /** Counts the lines run, with the compiler's own coverage counters: full speed, so large inputs are fine. */
    private static String count(Build build, Path runDir, Path dir, Map<String, String> env, Tool compiler) throws IOException, InterruptedException {
        Path late = dir.resolve("timeout");
        for (Path p : build.list(".gcda")) Files.delete(p); // from the last run of the same program
        env.put("LENS_TIMEOUT_FILE", late.toString());
        env.put("LENS_LIMIT_MS", String.valueOf(COUNT_SECONDS * 1000));
        ProcessBuilder pb = tool(List.of(build.exe.toString()), runDir, dir.resolve("log.txt"));
        pb.environment().putAll(env);
        pb.environment().remove("LC_ALL");
        try (Child process = new Child(pb)) {
            try {
                if (!process.waitFor(COUNT_SECONDS * 1000 + 3000, null)) return "{\"ok\":true,\"end\":\"timeout\",\"count\":0}";
            } finally {
                process.killGroup();
            }
        }
        List<String> cmd = gcov(compiler);
        if (cmd == null) return Api.serverMessage(compiler.llvm ? "Counting lines needs llvm-cov, from the package that is usually called llvm." : "Counting lines needs gcov, which normally comes with the compiler. " + HOW_TO_INSTALL);
        for (Path p : build.list(".gcov")) Files.delete(p);
        cmd = new ArrayList<>(cmd);
        cmd.addAll(List.of("-p", "-o", build.dir.toString())); // -p: files of the same name in two folders get a report each
        for (Path p : build.list(".gcda")) cmd.add(p.toString());
        try (Child process = new Child(tool(cmd, build.dir, dir.resolve("gcov.txt")))) {
            process.waitFor(20_000, null);
        }
        long total = 0;
        for (Path report : build.list(".gcov")) total += linesRun(Files.readString(report, StandardCharsets.ISO_8859_1), build);
        return "{\"ok\":true,\"end\":\"" + (Files.exists(late) ? "timeout" : "finished") + "\",\"count\":" + total + "}";
    }

    private static final Pattern GCOV_LINE = Pattern.compile("\\s*(\\d+)\\*?:\\s*(\\d+):.*");

    /** Adds up one gcov report ("   12:    5:  code"), if it's about one of the program's own files. */
    static long linesRun(String report, Build build) {
        Matcher source = Pattern.compile("(?m)^\\s*-:\\s*0:Source:(.*)$").matcher(report);
        // Clang names files from the folder it ran in, which is the build's.
        if (!source.find() || build != null && build.relative(build.dir.resolve(source.group(1).strip()).toString()) == null) return 0;
        long total = 0;
        Set<String> seen = new LinkedHashSet<>();
        for (String line : report.split("\n")) { // a template is listed again for each type it's used with: count the total only
            Matcher m = GCOV_LINE.matcher(line.stripTrailing());
            if (m.matches() && seen.add(m.group(2))) total += Long.parseLong(m.group(1));
        }
        return total;
    }

    private static List<String> gcov(Tool compiler) {
        String path = compiler.path;
        List<List<String>> candidates = new ArrayList<>();
        if (compiler.llvm) {
            String own = path.replaceFirst("clang\\+\\+([^/\\\\]*)$", "llvm-cov$1");
            if (!own.equals(path)) candidates.add(List.of(own, "gcov")); // a Mac's g++ is Clang under another name
            if (MAC) candidates.add(List.of("xcrun", "llvm-cov", "gcov"));
            candidates.add(List.of("llvm-cov", "gcov"));
        } else {
            candidates.add(List.of(path.replaceFirst("[gc]\\+\\+([^/\\\\]*)$", "gcov$1")));
            candidates.add(List.of("gcov"));
        }
        for (List<String> c : candidates) {
            List<String> check = new ArrayList<>(c);
            check.add("--version");
            if (said(check) != null) return c;
        }
        return null;
    }

    // ------------------------------------------------------------------ the program's files

    private static final Pattern INCLUDE = Pattern.compile("(?m)^[ \\t]*#[ \\t]*include[ \\t]*([<\"])([^>\"\\n]+)[>\"]");
    private static final Pattern MAIN = Pattern.compile("(?m)^(?!\\s*#).*\\bmain\\s*\\([^;{]*\\)\\s*(?:\\{|->|try\\b)|^\\s*int\\s+main\\s*\\([^;{]*\\)\\s*$");
    private static final Pattern TESTS = Pattern.compile("(?m)^\\s*(?:TEST|TEST_F|TEST_CASE|TEST_CASE_METHOD|TEST_CASE_FIXTURE|SCENARIO)\\s*\\(");
    /** The test libraries' own files, when a project has a copy: the small stand-in is used instead. */
    private static final Pattern TEST_LIBRARY = Pattern.compile("(?:.*/)?(?:catch|catch_amalgamated|doctest|gtest|gmock)\\.(?:hpp|h|cpp)|(?:.*/)?(?:gtest|gmock|catch2|doctest|googletest)/.*");
    private static final List<String> TEST_HEADERS = List.of("gtest/gtest.h", "gmock/gmock.h", "catch.hpp", "catch2/catch.hpp", "catch2/catch_all.hpp",
            "catch2/catch_test_macros.hpp", "catch2/catch_approx.hpp", "catch2/catch_amalgamated.hpp", "catch_amalgamated.hpp", "doctest.h", "doctest/doctest.h");

    private static boolean hasMain(String code) {
        return MAIN.matcher(CppOutline.blank(code)).find();
    }

    static boolean isSource(String path) {
        return path.matches("(?i).*\\.(cpp|cc|cxx|c\\+\\+)");
    }

    /** What to compile. Paths are relative to the project's folder, with forward slashes. */
    record Program(String main, Map<String, String> files, List<String> units, List<String> spare, String test, boolean tests, String root) {

        static Program of(Map<String, String> req, List<Compiler.Source> others) {
            String main = req.get("mainPath") == null ? "main.cpp" : clean(req.get("mainPath"));
            Map<String, String> files = new LinkedHashMap<>();
            files.put(main, req.getOrDefault("code", ""));
            for (Compiler.Source s : others) {
                String path = clean(s.path());
                if (!TEST_LIBRARY.matcher(path).matches()) files.putIfAbsent(path, s.code());
            }
            String method = req.get("runMethod"), start = main;
            String test = method == null || method.isBlank() ? null : (req.get("runClass") == null ? "" : req.get("runClass") + ".") + method;
            if (test != null && req.get("runFile") != null && files.containsKey(clean(req.get("runFile")))) start = clean(req.get("runFile"));

            // The start file, and for every header reached from it, the source file that goes with it.
            Set<String> units = new LinkedHashSet<>(), seen = new LinkedHashSet<>();
            List<String> queue = new ArrayList<>(List.of(start));
            units.add(start);
            while (!queue.isEmpty()) {
                String file = queue.remove(0);
                if (!seen.add(file)) continue;
                Matcher m = INCLUDE.matcher(files.get(file));
                while (m.find()) {
                    String header = resolve(m.group(2), file, files.keySet());
                    if (header == null) continue;
                    queue.add(header);
                    if (isSource(header)) { // #include "list.cpp": already part of this file
                        units.remove(header);
                        seen.add(header);
                        continue;
                    }
                    String name = header.replaceFirst("\\.[^./]*$", "");
                    for (String f : files.keySet()) {
                        if (isSource(f) && !seen.contains(f) && !hasMain(files.get(f))
                                && (f.replaceFirst("\\.[^./]*$", "").equals(name) || sameName(f, header) && folder(f).equals("src"))) {
                            units.add(f);
                            queue.add(f);
                        }
                    }
                }
            }
            List<String> spare = new ArrayList<>(); // only if something turns out to be missing
            for (String f : files.keySet()) {
                if (!isSource(f) || units.contains(f) || seen.contains(f) || TESTS.matcher(files.get(f)).find()) continue;
                // A main() of its own, like a small test in "#ifdef TEST": still the code for a header that's used.
                if (!hasMain(files.get(f)) || seen.stream().anyMatch(h -> !isSource(h) && sameName(f, h))) spare.add(f);
            }
            boolean tests = units.stream().anyMatch(f -> TESTS.matcher(files.get(f)).find());
            return new Program(main, files, new ArrayList<>(units), spare, test, tests, req.get("root"));
        }

        /** Never outside the folder they're written to. */
        static String clean(String path) {
            List<String> parts = new ArrayList<>();
            for (String p : path.replace('\\', '/').split("/")) {
                if (p.equals("..")) {
                    if (!parts.isEmpty()) parts.remove(parts.size() - 1);
                } else if (!p.isEmpty() && !p.equals(".")) {
                    parts.add(p.replaceAll("[:*?\"<>|\\x00-\\x1f]", "_"));
                }
            }
            return parts.isEmpty() ? "main.cpp" : String.join("/", parts);
        }

        private static String folder(String path) {
            int slash = path.lastIndexOf('/');
            return slash < 0 ? "" : path.substring(path.lastIndexOf('/', slash - 1) + 1, slash);
        }

        private static boolean sameName(String a, String b) {
            return a.replaceFirst(".*/", "").replaceFirst("\\.[^.]*$", "").equals(b.replaceFirst(".*/", "").replaceFirst("\\.[^.]*$", ""));
        }

        /** The project's file an #include means: next to the one including it, from the top, or anywhere by its end. */
        static String resolve(String include, String from, Set<String> files) {
            int slash = from.lastIndexOf('/');
            String near = clean((slash < 0 ? "" : from.substring(0, slash + 1)) + include), top = clean(include);
            if (files.contains(near)) return near;
            if (files.contains(top)) return top;
            return files.stream().filter(f -> f.endsWith("/" + top)).findFirst().orElse(null);
        }
    }

    // ------------------------------------------------------------------ compiling

    /** The compiler found mistakes: the message is the whole reply. */
    private static final class Refused extends Exception {
        Refused(String reply) { super(reply); }
    }

    /** A compiled program. Kept for a while: running the same source again, with other input, needs no compiling. */
    private static final class Build {
        Path dir, src, exe;
        Map<String, String> sources; // the project's files, as compiled
        String warnings = "[]";
        int users = 1;
        boolean dropped;

        /** The project's name for a file the compiler or gcov mentions, or null if it isn't the project's. */
        String relative(String path) {
            try {
                Path p = src.resolve(path).normalize();
                String rel = p.startsWith(src) ? src.relativize(p).toString().replace('\\', '/') : null;
                return rel != null && sources.containsKey(rel) ? rel : null;
            } catch (java.nio.file.InvalidPathException e) {
                return null;
            }
        }

        List<Path> list(String ending) throws IOException {
            try (var all = Files.list(dir)) {
                return all.filter(p -> p.toString().endsWith(ending)).sorted().toList();
            }
        }

        void release() {
            synchronized (BUILDS) {
                if (--users == 0 && dropped) Compiler.deleteQuietly(dir);
            }
        }
    }

    private static final int KEEP = 6;
    private static final Map<String, Build> BUILDS = new LinkedHashMap<>(16, 0.75f, true);
    private static final Object COMPILING = new Object(); // one program at a time: each may use several processes
    /** Each open page's newest run. While someone types, older ones that are still waiting aren't worth compiling. */
    private static final Map<String, Long> LATEST = Collections.synchronizedMap(new LinkedHashMap<>(16, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, Long> oldest) { return size() > 200; }
    });
    private static Path home; // compiled programs and JavaLens's own parts, until the server stops

    private static Build build(Program program, Tool compiler, boolean count, BooleanSupplier outdated) throws IOException, InterruptedException, Refused {
        StringBuilder all = new StringBuilder(compiler.path + '\0' + count + '\0' + program.units + '\0' + (program.test != null) + '\0' + program.root);
        program.files.forEach((path, code) -> all.append('\0').append(path).append('\0').append(code));
        String key = hash(all.toString());
        synchronized (COMPILING) {
            if (outdated.getAsBoolean()) throw new Refused(Api.serverMessage("A newer version of this program is being run."));
            synchronized (BUILDS) {
                Build kept = BUILDS.get(key);
                if (kept != null && Files.exists(kept.exe) && (!count || kept.users == 0)) {
                    kept.users++;
                    return kept;
                }
            }
            Build build = new Build();
            build.dir = Files.createTempDirectory(home(), "build");
            boolean good = false;
            try {
                compile(build, program, compiler, count);
                good = true;
            } finally {
                if (!good) Compiler.deleteQuietly(build.dir);
            }
            synchronized (BUILDS) {
                drop(BUILDS.put(key, build));
                while (BUILDS.size() > KEEP) drop(BUILDS.remove(BUILDS.keySet().iterator().next()));
            }
            return build;
        }
    }

    private static void drop(Build old) {
        if (old == null) return;
        old.dropped = true;
        if (old.users == 0) Compiler.deleteQuietly(old.dir);
    }

    private static Path home() throws IOException {
        if (home == null || !Files.isDirectory(home)) { // some systems clean up their temporary files now and then
            home = Files.createTempDirectory("javalens").toRealPath();
            Path mine = home;
            Runtime.getRuntime().addShutdownHook(new Thread(() -> Compiler.deleteQuietly(mine)));
            Path parts = Files.createDirectory(home.resolve("parts"));
            for (String name : List.of("lens_runtime.cpp", "lens_test.h", "lens_test.cpp")) copy("cpp/" + name, parts.resolve(name));
            for (String header : TEST_HEADERS) {
                Path file = parts.resolve("tests").resolve(header);
                Files.createDirectories(file.getParent());
                String more = header.endsWith("catch.hpp") ? "using Catch::Approx;\n" : ""; // Catch2's older versions
                Files.writeString(file, "#include \"" + parts.resolve("lens_test.h").toString().replace('\\', '/') + "\"\n" + more);
            }
        }
        return home;
    }

    private static Path copy(String resource, Path to) throws IOException {
        try (InputStream in = CppRunner.class.getResourceAsStream(resource)) {
            if (in == null) throw new IOException(resource + " is missing from the server");
            Files.copy(in, to, StandardCopyOption.REPLACE_EXISTING);
        }
        return to;
    }

    private static void compile(Build build, Program program, Tool compiler, boolean count) throws IOException, InterruptedException, Refused {
        build.src = Files.createDirectory(build.dir.resolve("src")).toRealPath();
        build.exe = build.dir.resolve(WINDOWS ? "program.exe" : "program");
        build.sources = program.files;
        for (var e : program.files.entrySet()) {
            Path file = build.src.resolve(e.getKey());
            Files.createDirectories(file.getParent());
            Files.writeString(file, e.getValue());
        }
        Path parts = home().resolve("parts");
        List<String> flags = new ArrayList<>(List.of("-g", "-O0", "-std=" + standard(program), "-fno-omit-frame-pointer", "-mno-omit-leaf-frame-pointer", "-fmax-errors=30"));
        // Clang: describe the library's types in full. GCC: count a tab as one column, like the editor.
        flags.add(compiler.llvm ? "-fstandalone-debug" : "-ftabstop=1");
        if (count) flags.addAll(List.of("--coverage", "-DLENS_COUNT"));

        List<String> own = new ArrayList<>(flags);
        own.addAll(List.of("-Wall", "-Wno-unused", "-Wno-sign-compare", "-Wno-unknown-pragmas"));
        if (!WINDOWS) own.add("-fmacro-prefix-map=" + build.src + "/="); // assert() names the file, not where it was copied to
        own.add("-I" + parts.resolve("tests"));
        for (String f : includeFolders(program.files)) own.addAll(List.of("-iquote", build.src.resolve(f).toString(), "-idirafter", build.src.resolve(f).toString()));
        if (program.root != null && new File(program.root).isDirectory()) own.addAll(List.of("-iquote", program.root)); // files that aren't C++ source

        List<Path> helpers = new ArrayList<>(List.of(helper("lens_runtime", flags, compiler)));
        boolean ownMain = program.test == null && program.units.stream().anyMatch(u -> hasMain(program.files.get(u)));
        if (program.test != null) own.addAll(List.of("-Dmain=lens_main_not_used", "-Wno-return-type")); // the test is run, not main
        if (program.tests) own.add("-Wno-parentheses"); // from CHECK(a == b)
        if (program.tests) {
            List<String> testFlags = new ArrayList<>(flags);
            if (!ownMain) testFlags.add("-DLENS_TEST_MAIN");
            helpers.add(helper("lens_test", testFlags, compiler));
        }

        Messages messages = new Messages(build, compiler.llvm);
        List<Path> objects = compileAll(program.units, 0, own, build, compiler, messages);
        String missing = link(objects, helpers, program, build, compiler, count);
        List<String> spare = new ArrayList<>(program.spare);
        while (missing != null) { // the project's other files that mention what's missing
            List<Pattern> names = missingNames(missing).stream().map(CppRunner::mention).toList();
            List<String> useful = spare.stream().filter(f -> names.stream().anyMatch(n -> n.matcher(program.files.get(f)).find())).toList();
            if (useful.isEmpty()) break;
            spare.removeAll(useful);
            for (String f : useful) {
                List<String> how = new ArrayList<>(own);
                if (hasMain(program.files.get(f))) how.add("-Dmain=lens_other_main");
                objects.addAll(compileAll(List.of(f), objects.size(), how, build, compiler, messages));
            }
            missing = link(objects, helpers, program, build, compiler, count);
        }
        if (missing != null) throw new Refused(compileReply(linkProblem(missing, program, ownMain)));
        build.warnings = messages.json();
    }

    /**
     * The folders the program's #includes start from: the project's own, and include/ when a file asks for
     * "demo/stack.h" and the project has include/demo/stack.h (a build file would say so).
     */
    static Set<String> includeFolders(Map<String, String> files) {
        Set<String> folders = new LinkedHashSet<>(List.of(""));
        files.forEach((path, code) -> {
            Matcher m = INCLUDE.matcher(code);
            while (m.find()) {
                String header = Program.resolve(m.group(2), path, files.keySet());
                if (header != null && header.endsWith("/" + m.group(2))) folders.add(header.substring(0, header.length() - m.group(2).length() - 1));
            }
        });
        return folders;
    }

    /** C++20, or C++23 for a program that uses one of its headers. */
    private static String standard(Program program) {
        Pattern newer = Pattern.compile("(?m)^\\s*#\\s*include\\s*<(print|expected|generator|flat_map|flat_set|mdspan|stacktrace|spanstream)>");
        return program.files.values().stream().anyMatch(code -> newer.matcher(code).find()) ? "c++23" : "c++20";
    }

    private static List<Path> compileAll(List<String> units, int from, List<String> flags, Build build, Tool compiler, Messages messages)
            throws IOException, InterruptedException, Refused {
        ExecutorService pool = Executors.newFixedThreadPool(Math.min(4, Math.max(1, Runtime.getRuntime().availableProcessors() / 2)));
        try {
            List<Callable<String>> work = new ArrayList<>();
            List<Path> objects = new ArrayList<>();
            for (String unit : units) {
                int n = from + objects.size();
                Path object = build.dir.resolve("unit" + n + ".o"), log = build.dir.resolve("unit" + n + ".txt");
                objects.add(object);
                List<String> cmd = new ArrayList<>(List.of(compiler.path));
                cmd.addAll(flags);
                cmd.addAll(List.of("-c", build.src.resolve(unit).toString(), "-o", object.toString()));
                work.add(() -> {
                    try (Child p = new Child(tool(cmd, build.dir, log))) {
                        if (!p.waitFor(COMPILE_LIMIT_MS, null)) return "0 error: compiling took too long";
                        return p.exitValue() + " " + Files.readString(log, StandardCharsets.UTF_8);
                    }
                });
            }
            boolean good = true;
            var results = pool.invokeAll(work);
            for (int i = 0; i < results.size(); i++) {
                String said = results.get(i).get();
                messages.read(said.substring(said.indexOf(' ') + 1), units.get(i));
                if (!said.startsWith("0 ")) {
                    good = false;
                    if (!messages.hasErrors()) { // not a mistake in the program: the compiler itself has a problem
                        String text = said.substring(said.indexOf(' ') + 1).strip();
                        throw new Refused(Api.serverMessage("The C++ compiler failed. " + text.substring(0, Math.min(600, text.length()))));
                    }
                }
            }
            if (!good) throw new Refused(compileReply(messages.json()));
            return objects;
        } catch (java.util.concurrent.ExecutionException e) {
            throw new IOException(e.getCause());
        } finally {
            pool.shutdownNow();
        }
    }

    /** One of JavaLens's own parts, compiled once for each set of flags. */
    private static Path helper(String name, List<String> flags, Tool compiler) throws IOException, InterruptedException, Refused {
        Path object = home().resolve(name + "-" + hash(compiler.path + flags) + ".o");
        if (Files.exists(object)) return object;
        Path part = home().resolve("part.o"), log = home().resolve("part.txt");
        List<String> cmd = new ArrayList<>(List.of(compiler.path));
        for (String f : flags) if (!f.equals("--coverage") && !f.equals("-g")) cmd.add(f); // not part of the student's program
        cmd.addAll(List.of("-c", home().resolve("parts").resolve(name + ".cpp").toString(), "-o", part.toString()));
        try (Child p = new Child(tool(cmd, home(), log))) {
            if (!p.waitFor(COMPILE_LIMIT_MS, null) || p.exitValue() != 0) {
                String said = Files.readString(log, StandardCharsets.UTF_8).strip();
                throw new Refused(Api.serverMessage("JavaLens needs a 64-bit C++ compiler that knows C++20 (GCC 10, Clang 13 or newer). "
                        + said.substring(0, Math.min(600, said.length()))));
            }
        }
        return Files.move(part, object);
    }

    /** Links the program. Null if that worked, else what the linker said. */
    private static String link(List<Path> objects, List<Path> helpers, Program program, Build build, Tool compiler, boolean count)
            throws IOException, InterruptedException {
        List<String> cmd = new ArrayList<>(List.of(compiler.path, "-g", "-o", build.exe.toString()));
        if (count) cmd.add("--coverage");
        for (Path p : helpers) cmd.add(p.toString()); // first: macOS starts things up in this order
        for (Path p : objects) cmd.add(p.toString());
        if (WINDOWS && !compiler.llvm) cmd.add("-static"); // no libraries to find when it runs
        Set<String> libraries = new LinkedHashSet<>();
        for (String code : program.files.values()) {
            Matcher m = INCLUDE.matcher(code);
            while (m.find()) {
                if (m.group(2).equals("sqlite3.h") && !program.files.containsKey("sqlite3.c")) libraries.add("-lsqlite3");
                if (m.group(2).matches("thread|future|pthread\\.h") && !MAC) libraries.add("-pthread");
            }
        }
        cmd.addAll(libraries);
        Path log = build.dir.resolve("link.txt");
        try (Child p = new Child(tool(cmd, build.dir, log))) {
            if (p.waitFor(COMPILE_LIMIT_MS, null) && p.exitValue() == 0) return null;
        }
        String said = Files.readString(log, StandardCharsets.UTF_8);
        return said.isBlank() ? "the linker failed" : said;
    }

    private static final Pattern UNDEFINED = Pattern.compile("undefined reference to [`'](.*?)'(?:\\s|$)|^\\s*\"(.*)\", referenced from|undefined symbol: (.*)", Pattern.MULTILINE);

    /** What the linker didn't find: "Stack::push(int)", "vtable for Shape"... */
    private static Set<String> missingNames(String said) {
        Set<String> names = new LinkedHashSet<>();
        Matcher m = UNDEFINED.matcher(said);
        while (m.find()) names.add(m.group(1) != null ? m.group(1) : m.group(2) != null ? m.group(2) : m.group(3));
        return names;
    }

    private static String simpleName(String name) {
        return name.replaceFirst("[(\\[].*", "").replaceFirst("<.*", "").replaceFirst(".*[: ~]", "");
    }

    /** Finds the name of something missing in a file: push for "Stack::push(int)", operator<< for "operator<<(std::ostream&, Vec const&)". */
    static Pattern mention(String name) {
        Matcher operator = Pattern.compile("\\boperator\\s*(\\(\\)|\\[]|[^\\w\\s(]+)").matcher(name);
        if (operator.find()) return Pattern.compile("\\boperator\\s*" + Pattern.quote(operator.group(1).replaceFirst("(?<=[^<])<$|(?<=<<)<$", "")));
        return Pattern.compile("\\b" + Pattern.quote(simpleName(name)) + "\\b");
    }

    private static String linkProblem(String said, Program program, boolean ownMain) {
        Set<String> names = missingNames(said);
        String text;
        if (!ownMain && !program.tests || names.contains("main") || names.contains("_main") || names.contains("WinMain")) {
            text = "This program has no main() function to start from.";
        } else if (!names.isEmpty()) {
            text = "Declared, but its code wasn't found: " + String.join(", ", names.stream().limit(5).toList())
                    + (names.stream().anyMatch(n -> n.contains("<") && !n.contains("operator<") && program.files.values().stream().anyMatch(c -> mention(n).matcher(c).find()))
                    ? ". The code of a template has to be in the header (.h) itself, where every file that uses it can see it."
                    : ". Is its body missing, or in a file that isn't part of this project?");
        } else {
            Matcher twice = Pattern.compile("multiple definition of [`'](.*?)'|duplicate symbol '(.*?)'").matcher(said);
            text = twice.find() ? "Defined more than once: " + (twice.group(1) != null ? twice.group(1) : twice.group(2))
                    : "The program couldn't be put together: " + said.strip().substring(0, Math.min(500, said.strip().length()));
        }
        int line = 1; // where the first missing name is used, or main's file if that isn't clear
        Pattern name = names.isEmpty() ? null : mention(names.iterator().next());
        String[] lines = program.files.get(program.main).split("\n", -1);
        for (int i = 0; i < lines.length && name != null; i++) {
            if (name.matcher(lines[i]).find()) {
                line = i + 1;
                break;
            }
        }
        return "[" + diagnostic(line, 1, Math.max(2, lines[line - 1].length() + 1), text, "error", null) + "]";
    }

    private static String compileReply(String diagnostics) {
        return "{\"ok\":false,\"error\":\"compile\",\"diagnostics\":" + diagnostics + "}";
    }

    private static String diagnostic(int line, int col, int endCol, String message, String severity, String file) {
        return "{\"line\":" + line + ",\"col\":" + col + ",\"endCol\":" + endCol + ",\"message\":" + Json.str(message)
                + ",\"severity\":\"" + severity + "\"" + (file == null ? "" : ",\"file\":" + Json.str(file)) + "}";
    }

    /** Reads the compiler's messages: "main.cpp:3:5: error: ...". */
    private static final class Messages {
        private static final Pattern MESSAGE = Pattern.compile("^(.+?):(\\d+):(\\d+): (fatal error|error|warning): (.*)$");
        // Where a mistake inside the library comes from: the program's line is in one of these, before or after it.
        private static final Pattern FROM = Pattern.compile("^(\\S.*?):(\\d+)(?::(\\d+))?:\\s*(?:required from|note: (?:in instantiation|required)|recursively required).*$");
        private final Build build;
        private final Set<String> out = new LinkedHashSet<>();
        private final boolean bytes; // Clang counts columns in bytes; GCC and the editor in characters
        private boolean errors;

        Messages(Build build, boolean bytes) {
            this.build = build;
            this.bytes = bytes;
        }

        boolean hasErrors() { return errors; }
        String json() { return "[" + String.join(",", out) + "]"; }

        void read(String said, String unit) {
            String[] from = null; // the program's line last mentioned on the way into the library
            String lost = null; // a mistake whose line in the program isn't known: only worth showing if it's the only one
            String[] waiting = null; // a mistake inside the library, until the program's line behind it turns up
            for (String line : said.split("\r?\n")) {
                Matcher m = MESSAGE.matcher(line);
                if (m.matches()) {
                    if (waiting != null) lost = waiting[1];
                    waiting = null;
                    String rel = build.relative(m.group(1)), severity = m.group(4).equals("warning") ? "warning" : "error";
                    if (rel != null) add(rel, m.group(2), m.group(3), m.group(5), severity);
                    else if (from != null) add(from[0], from[1], from[2], m.group(5), severity);
                    else if (severity.equals("error")) waiting = new String[] {severity, m.group(5)};
                    from = null;
                    continue;
                }
                Matcher f = FROM.matcher(line);
                String rel = f.matches() ? build.relative(f.group(1)) : null;
                if (rel == null) continue;
                from = new String[] {rel, f.group(2), f.group(3) == null ? "1" : f.group(3)};
                if (waiting != null) {
                    add(from[0], from[1], from[2], waiting[1], waiting[0]);
                    waiting = null;
                    from = null;
                }
            }
            if (waiting != null) lost = waiting[1];
            if (lost != null && !errors) add(unit, "1", "1", lost, "error");
        }

        private void add(String file, String line, String col, String message, String severity) {
            errors |= severity.equals("error");
            int l = Integer.parseInt(line), c = Integer.parseInt(col);
            String[] lines = build.sources.get(file).split("\n", -1);
            String text = l >= 1 && l <= lines.length ? lines[l - 1] : "";
            if (bytes) c = columnOf(text, c);
            int end = c;
            while (end <= text.length() && (Character.isLetterOrDigit(text.charAt(end - 1)) || text.charAt(end - 1) == '_')) end++;
            if (message.startsWith("sqlite3.h: No such file") || message.startsWith("'sqlite3.h' file not found")) {
                message += ". The SQLite library isn't installed: " + (WINDOWS ? "pacman -S mingw-w64-ucrt-x86_64-sqlite3"
                        : MAC ? "xcode-select --install" : "sudo apt install libsqlite3-dev, or sudo dnf install sqlite-devel");
            }
            out.add(diagnostic(l, c, Math.max(end, c + 1), message.replaceAll(" \\[-[^]]*]$", ""), severity, file.equals(mainOf()) ? null : file));
        }

        private String mainOf() { return build.sources.keySet().iterator().next(); } // the first file is always the main one

        private static int columnOf(String text, int bytes) {
            int at = 0, seen = 1;
            while (at < text.length() && seen < bytes) {
                int cp = text.codePointAt(at);
                seen += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
                at += Character.charCount(cp);
            }
            return at + 1;
        }
    }

    private static String hash(String text) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8)), 0, 12);
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
