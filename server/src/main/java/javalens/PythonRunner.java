package javalens;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;

/**
 * Runs a Python program with the Python installed on this computer. The tracing itself is done in
 * Python, by the script pytrace.py (in the server's resources): this starts it, waits, and passes on
 * the trace JSON it writes, which has the same format as {@link Tracer}'s.
 */
public final class PythonRunner {
    private PythonRunner() {}

    static final String NOT_FOUND = "Python 3.8 or newer wasn't found on this computer. Install it from python.org, "
            + "or set JAVALENS_PYTHON to the python program to use.";
    /** The script stops itself after 3 to 4 seconds; only one endless library call can keep it from doing so. */
    private static final long KILL_AFTER_MS = 8000;

    private static volatile List<String> found; // the command that worked last time

    /** Traces (or, for the Growth tab, counts) the program in the request, and returns the result JSON. */
    static String run(Map<String, String> req, Path workDir, boolean count) throws IOException, InterruptedException {
        List<String> python = find(req.get("python"));
        if (python == null) return Api.serverMessage(NOT_FOUND);
        Path dir = Files.createTempDirectory("javalens");
        Process proc = null;
        Set<ProcessHandle> started = new HashSet<>();
        try {
            Path script = dir.resolve("pytrace.py"), request = dir.resolve("request.json");
            Path result = dir.resolve("result.json"), log = dir.resolve("log.txt");
            try (InputStream in = PythonRunner.class.getResourceAsStream("pytrace.py")) {
                if (in == null) throw new IOException("pytrace.py is missing from the server");
                Files.copy(in, script);
            }
            Files.writeString(request, requestJson(req, count));
            List<String> cmd = new ArrayList<>(python);
            cmd.addAll(List.of("-X", "utf8", script.toString(), request.toString(), result.toString()));
            // A lone program (the web page) runs in an empty folder of its own.
            ProcessBuilder pb = new ProcessBuilder(cmd).directory((workDir != null ? workDir : Files.createDirectory(dir.resolve("run"))).toFile())
                    .redirectErrorStream(true).redirectOutput(log.toFile());
            pb.environment().put("PYTHONDONTWRITEBYTECODE", "1"); // no __pycache__ in the student's folder
            pb.environment().put("PYTHONHASHSEED", "0"); // sets keep the same order every run
            proc = pb.start();
            Tracer.track(proc);
            proc.getOutputStream().close();
            // The script ends the processes the program started, except on Windows. They have to be found
            // while the program still runs: afterwards they no longer count as its descendants.
            long end = System.nanoTime() + KILL_AFTER_MS * 1_000_000;
            while (!proc.waitFor(200, TimeUnit.MILLISECONDS) && System.nanoTime() < end) proc.descendants().forEach(started::add);
            if (proc.isAlive() && !Files.exists(result)) {
                return Api.serverMessage("Stopped: one line ran for longer than " + KILL_AFTER_MS / 1000
                        + " seconds without finishing. Look for a very large range or calculation.");
            }
            if (Files.exists(result)) return Files.readString(result);
            String said = new String(Files.readAllBytes(log), StandardCharsets.UTF_8).strip();
            return Api.serverMessage("Python stopped unexpectedly (exit code " + proc.exitValue() + "). "
                    + said.substring(Math.max(0, said.length() - 600)));
        } finally {
            if (proc != null) {
                proc.descendants().forEach(started::add);
                started.forEach(ProcessHandle::destroyForcibly);
                proc.destroyForcibly().waitFor(2, TimeUnit.SECONDS); // Windows can't delete files still in use
                Tracer.untrack(proc);
            }
            Compiler.deleteQuietly(dir);
        }
    }

    private static String requestJson(Map<String, String> req, boolean count) {
        StringBuilder sb = new StringBuilder("{\"count\":\"").append(count).append('"');
        for (var e : req.entrySet()) {
            if (!e.getKey().equals("count")) sb.append(',').append(Json.str(e.getKey())).append(':').append(Json.str(e.getValue()));
        }
        return sb.append('}').toString();
    }

    /** The command that starts Python: the one asked for if it works, else the first one found that does. */
    static List<String> find(String wanted) {
        if (wanted != null && !wanted.isBlank() && Path.of(wanted).isAbsolute() && works(List.of(wanted))) return List.of(wanted);
        List<String> known = found;
        if (known != null) return known;
        List<List<String>> candidates = new ArrayList<>();
        String set = System.getenv("JAVALENS_PYTHON");
        if (set != null && !set.isBlank()) candidates.add(List.of(set));
        candidates.add(List.of("python3"));
        candidates.add(List.of("python"));
        if (System.getProperty("os.name").toLowerCase(Locale.ROOT).contains("win")) candidates.add(List.of("py", "-3"));
        for (List<String> c : candidates) if (works(c)) return found = c;
        return null;
    }

    private static final Map<List<String>, Boolean> CHECKED = new java.util.concurrent.ConcurrentHashMap<>();

    /** Is this Python 3.8 or newer? (On Windows, "python3" can be a stub that only opens the Store.) */
    private static boolean works(List<String> cmd) {
        if (CHECKED.containsKey(cmd)) return true;
        List<String> check = new ArrayList<>(cmd);
        check.addAll(List.of("-c", "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)"));
        try {
            Process p = new ProcessBuilder(check).redirectErrorStream(true).redirectOutput(ProcessBuilder.Redirect.DISCARD).start();
            p.getOutputStream().close();
            boolean ok = p.waitFor(10, TimeUnit.SECONDS) && p.exitValue() == 0;
            p.destroyForcibly();
            if (ok) CHECKED.put(cmd, true); // failures aren't remembered: Python may be installed meanwhile
            return ok;
        } catch (IOException e) {
            return false;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }
}
