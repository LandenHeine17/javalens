package javalens;

import java.io.IOException;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

/** A program started to run a student's code, together with every process it starts in turn: none may be left behind. */
final class Child implements AutoCloseable {
    private final Process proc;
    private final Set<ProcessHandle> started = new HashSet<>();

    Child(ProcessBuilder pb) throws IOException {
        proc = pb.start();
        Tracer.track(proc);
        proc.getOutputStream().close();
    }

    /** Waits until it ends, or `done` says there's nothing left to wait for. False when the time ran out first. */
    boolean waitFor(long limitMs, BooleanSupplier done) throws InterruptedException {
        long end = System.nanoTime() + limitMs * 1_000_000;
        // Its processes have to be found while it still runs: afterwards they no longer count as its descendants.
        while (!proc.waitFor(done == null ? 50 : 100, TimeUnit.MILLISECONDS)) {
            if (System.nanoTime() >= end) return done != null && done.getAsBoolean();
            proc.descendants().forEach(started::add);
        }
        return true;
    }

    /** For a program that made itself the leader of a process group: stops everything in it. */
    void killGroup() throws InterruptedException {
        try {
            new ProcessBuilder("kill", "-9", "--", "-" + proc.pid()).redirectErrorStream(true).redirectOutput(ProcessBuilder.Redirect.DISCARD).start().waitFor(2, TimeUnit.SECONDS);
        } catch (IOException e) {
            // Windows has no process groups
        }
    }

    int exitValue() {
        return proc.exitValue();
    }

    @Override public void close() throws InterruptedException {
        proc.descendants().forEach(started::add);
        started.forEach(ProcessHandle::destroyForcibly);
        proc.destroyForcibly().waitFor(2, TimeUnit.SECONDS); // Windows can't delete files still in use
        Tracer.untrack(proc);
    }
}
