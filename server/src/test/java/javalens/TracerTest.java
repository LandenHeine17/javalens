package javalens;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.*;

/** Runs real programs through the compiler + tracer, exactly like the /run endpoint does. */
class TracerTest {

    /** Compiles and traces; returns the trace JSON (or the diagnostics if it didn't compile). */
    static String trace(String code, String stdin) throws Exception {
        Compiler.Result compiled = Compiler.compile(code);
        try {
            if (!compiled.ok()) return "COMPILE_ERROR " + compiled.diags();
            return Tracer.run(compiled, stdin);
        } finally {
            Compiler.deleteQuietly(compiled.dir());
        }
    }

    static String sample(String name) throws Exception {
        return Files.readString(Path.of("samples", name + ".java"));
    }

    static String stdoutOf(String json) {
        Matcher m = Pattern.compile("\"stdout\":(\"(?:[^\"\\\\]|\\\\.)*\")").matcher(json);
        assertTrue(m.find(), "no stdout in trace");
        return m.group(1);
    }

    @ParameterizedTest(name = "{0}")
    @CsvSource(delimiter = '|', textBlock = """
            Factorial       | 4! = 24\\n
            Fibonacci       | fib(4) = 3\\n
            BubbleSort      | 1 2 5 6 9 \\n
            SelectionSort   | [10, 13, 14, 29, 37]\\n
            LinkedList      | 1\\n2\\n3\\n
            BinarySearch    | [found at 5]\\n
            InsertionSort   | [3, 9, 10, 19, 27, 38, 43, 82]\\n
            MergeSort       | [3, 9, 10, 19, 27, 38, 43, 82]\\n
            QuickSort       | [3, 9, 10, 19, 27, 38, 43, 82]\\n
            LinearSearch    | 82 found at index 5\\n
            BinaryTree      | root is 50\\n
            CollectionsDemo | 3 Ana {not=1, be=2, or=1, to=2}\\n
            BigO            | 8 -> 64\\n
            MemoryModel     | false true true\\n52\\n
            GridPaths       | 10 paths\\n
            Exceptions      | checked 42\\nage 42\\nchecked abc\\nnot a number: abc\\nchecked -5\\nage can't be negative: -5\\n
            """)
    void everySampleRunsToTheEnd(String name, String expectedStdout) throws Exception {
        String json = trace(sample(name), "");
        assertTrue(json.contains("\"end\":\"finished\""), name + " did not finish: " + json.substring(0, Math.min(300, json.length())));
        String out = stdoutOf(json);
        // A program that ends with an uncaught exception (Exceptions) also prints Java's
        // "Exception in thread ..." stack trace; whether it arrives before the program is gone
        // depends on timing (it does on Windows), so it may or may not follow the expected output.
        String expected = "\"" + expectedStdout + "\"";
        if (!out.equals(expected)) {
            String head = expected.substring(0, expected.length() - 1);
            assertTrue(out.startsWith(head + "Exception in thread "), name + ": expected " + expected + " but was " + out);
        }
    }

    @Test
    void recursionShowsEveryCallAndItsReturnValue() throws Exception {
        String json = trace(sample("Factorial"), "");
        // factorial(4) -> 3 -> 2 -> 1, each returning to its caller: 1, 2, 6, 24
        for (String v : new String[]{"1", "2", "6", "24"}) {
            assertTrue(json.contains("\"ret\":{\"k\":\"p\",\"v\":\"" + v + "\"}"), "missing return value " + v);
        }
        // the deepest step has main + 4 factorial frames
        assertTrue(json.contains("\"method\":\"factorial\",\"cls\":\"Factorial\",\"line\":4"));
    }

    @Test
    void staticFieldsAppearWithTheirValues() throws Exception {
        String json = trace(sample("MemoryModel"), "");
        assertTrue(json.contains("\"statics\":[{\"cls\":\"MemoryModel\",\"fields\":["), json.substring(0, 600));
        assertTrue(json.contains("{\"name\":\"count\",\"type\":\"int\",\"v\":{\"k\":\"p\",\"v\":\"2\"}}"));
        assertTrue(json.contains("{\"name\":\"RATE\",\"type\":\"double\",\"final\":true,\"v\":{\"k\":\"p\",\"v\":\"1.5\"}}"));
    }

    @Test
    void finalIsReportedForFieldsAndLocals() throws Exception {
        String json = trace(sample("MemoryModel"), "");
        assertTrue(json.contains("{\"name\":\"x\",\"type\":\"int\",\"final\":true,"), "final field");
        assertTrue(json.contains("{\"name\":\"y\",\"type\":\"int\",\"v\""), "non-final field");
        assertTrue(json.contains("{\"name\":\"size\",\"type\":\"int\",\"final\":true,"), "final local");
        assertTrue(json.contains("{\"name\":\"w\",\"type\":\"int\",\"final\":true,"), "final parameter");
        assertTrue(json.contains("{\"name\":\"h\",\"type\":\"int\",\"v\""), "non-final parameter");
    }

    @Test
    void stringLiteralsAreMarkedAsPooled() throws Exception {
        String json = trace(sample("MemoryModel"), "");
        Matcher a = Pattern.compile("\"name\":\"a\",\"type\":\"String\",\"v\":\\{\"k\":\"s\",\"v\":\"hi\",\"id\":(\\d+),\"pool\":true}").matcher(json);
        Matcher b = Pattern.compile("\"name\":\"b\",\"type\":\"String\",\"v\":\\{\"k\":\"s\",\"v\":\"hi\",\"id\":(\\d+)}").matcher(json);
        Matcher c = Pattern.compile("\"name\":\"c\",\"type\":\"String\",\"v\":\\{\"k\":\"s\",\"v\":\"hi\",\"id\":(\\d+),\"pool\":true}").matcher(json);
        assertTrue(a.find(), "a is pooled");
        assertTrue(b.find(), "b is a separate, unpooled object");
        assertTrue(c.find(), "c is pooled");
        assertEquals(a.group(1), c.group(1));
        assertNotEquals(a.group(1), b.group(1));
    }

    @Test
    void codeSegmentListsMethodsWithBytecodeSizes() throws Exception {
        String json = trace(sample("MemoryModel"), "");
        assertTrue(json.contains("\"code\":[{\"cls\":\"MemoryModel\",\"methods\":["), json.substring(0, 300));
        Matcher m = Pattern.compile("\\{\"name\":\"area\",\"sig\":\"int area\\(int, int\\)\",\"bytes\":(\\d+)}").matcher(json);
        assertTrue(m.find(), "area() in the code segment");
        assertTrue(Integer.parseInt(m.group(1)) > 0);
    }

    @Test
    void multiFileProjectsWithPackagesCompileAndTrace() throws Exception {
        String main = """
                package edu.example.app;

                import edu.example.app.models.Year;

                public class Application {
                    public static void main(String[] args) {
                        Year y = new Year(2024);
                        System.out.println(y.days());
                    }
                }""";
        String year = """
                package edu.example.app.models;

                public class Year {
                    private final int number;

                    public Year(int number) {
                        this.number = number;
                    }

                    public int days() {
                        return number % 4 == 0 ? 366 : 365;
                    }
                }""";
        Compiler.Result c = Compiler.compile(main, "edu/example/app/Application.java",
                java.util.List.of(new Compiler.Source("edu/example/app/models/Year.java", year)));
        try {
            assertTrue(c.ok(), "compile: " + c.diags());
            assertEquals("edu.example.app.Application", c.mainClass());
            String json = Tracer.run(c, "");
            assertEquals("\"366\\n\"", stdoutOf(json));
            // Steps inside Year say which file they're in; steps in the main file don't.
            assertTrue(json.contains("\"file\":\"edu/example/app/models/Year.java\""), "step in Year.java");
            assertFalse(json.contains("\"file\":\"edu/example/app/Application.java\""));
            assertTrue(json.contains("{\"name\":\"number\",\"type\":\"int\",\"final\":true,"), "fields of the other file's class");
        } finally {
            Compiler.deleteQuietly(c.dir());
        }
    }

    @Test
    void projectJarsAndDataFilesWork() throws Exception {
        Path project = Files.createTempDirectory("lens project");
        Compiler.Result c = null;
        try {
            // A library jar, like lib/commons-csv.jar in a class project.
            Path libSrc = Files.createDirectories(project.resolve("libsrc/lib"));
            Files.writeString(libSrc.resolve("Shout.java"), "package lib; public class Shout { public static String up(String s) { return s.toUpperCase(); } }");
            Path libOut = Files.createDirectories(project.resolve("libout"));
            assertEquals(0, javax.tools.ToolProvider.getSystemJavaCompiler().run(null, null, null,
                    "-d", libOut.toString(), libSrc.resolve("Shout.java").toString()));
            Path jar = Files.createDirectories(project.resolve("lib")).resolve("shout.jar");
            try (var out = new java.util.jar.JarOutputStream(Files.newOutputStream(jar))) {
                out.putNextEntry(new java.util.jar.JarEntry("lib/Shout.class"));
                out.write(Files.readAllBytes(libOut.resolve("lib/Shout.class")));
                out.closeEntry();
            }
            // A data file the program reads by a path relative to the project folder.
            Files.createDirectories(project.resolve("data"));
            Files.writeString(project.resolve("data/word.txt"), "hello");

            String main = """
                    import java.nio.file.*;
                    public class App {
                        public static void main(String[] args) throws Exception {
                            String word = Files.readString(Path.of("data/word.txt"));
                            System.out.println(lib.Shout.up(word));
                        }
                    }""";
            c = Compiler.compile(main, "App.java", java.util.List.of(), java.util.List.of(jar), project);
            assertTrue(c.ok(), "compile: " + c.diags());
            String json = Tracer.run(c, "");
            assertEquals("\"HELLO\\n\"", stdoutOf(json));
            assertFalse(json.contains("\"file\":"), "library code isn't stepped into");
        } finally {
            if (c != null) Compiler.deleteQuietly(c.dir());
            Compiler.deleteQuietly(project);
        }
    }

    @Test
    void errorsInOtherFilesSayWhichFile() throws Exception {
        Compiler.Result c = Compiler.compile(
                "package p; public class Main { public static void main(String[] a) { new p.util.Helper().go(); } }",
                "p/Main.java",
                java.util.List.of(new Compiler.Source("p/util/Helper.java", "package p.util; public class Helper { public void go() { int x = \"no\"; } }")));
        try {
            assertFalse(c.ok());
            assertTrue(c.diags().stream().anyMatch(d -> "p/util/Helper.java".equals(d.file()) && d.line() == 1), c.diags().toString());
        } finally {
            Compiler.deleteQuietly(c.dir());
        }
    }

    @Test
    void unrelatedBrokenFilesInTheFolderAreIgnored() throws Exception {
        Compiler.Result c = Compiler.compile(
                "public class Hello { public static void main(String[] a) { System.out.println(\"hi\"); } }",
                "Hello.java",
                java.util.List.of(new Compiler.Source("Scratch.java", "public class Scratch { this does not compile }")));
        try {
            assertTrue(c.ok(), c.diags().toString());
        } finally {
            Compiler.deleteQuietly(c.dir());
        }
    }

    @Test
    void collectionsShowTheirContents() throws Exception {
        String json = trace(sample("CollectionsDemo"), "");
        assertTrue(json.contains("\"role\":\"stack\",\"type\":\"Stack\""));
        assertTrue(json.contains("\"role\":\"queue\",\"type\":\"ArrayDeque\""));
        assertTrue(json.contains("\"kind\":\"map\",\"type\":\"HashMap\""));
    }

    @Test
    void infiniteLoopIsStoppedByTheTimeout() throws Exception {
        String json = trace("""
                public class Loop {
                    public static void main(String[] args) {
                        int x = 0;
                        while (true) {
                            x++;
                        }
                    }
                }""", "");
        assertTrue(json.contains("\"end\":\"timeout\"") || json.contains("\"end\":\"step_limit\""), json);
    }

    @Test
    void missingBaseCaseIsStoppedBeforeItGetsHuge() throws Exception {
        String json = trace("""
                public class Deep {
                    static int f(int n) { return f(n + 1); }
                    public static void main(String[] args) { f(0); }
                }""", "");
        assertTrue(json.contains("\"end\":\"too_deep\""));
        assertTrue(json.length() < 3_000_000, "trace too big: " + json.length());
    }

    @Test
    void compileErrorsComeBackAsDiagnostics() throws Exception {
        assertTrue(trace("public class Bad { void f() { int x = \"hi\"; } public static void main(String[] a) {} }", "")
                .startsWith("COMPILE_ERROR"));
    }

    @Test
    void crashesAreReportedOnTheStep() throws Exception {
        String json = trace("public class Crash { public static void main(String[] a) { int[] b = new int[2]; b[5] = 1; } }", "");
        assertTrue(json.contains("ArrayIndexOutOfBoundsException"));
    }

    @Test
    void caughtExceptionsSayWhereTheyAreCaught() throws Exception {
        String json = trace(sample("Exceptions"), "");
        // parseAge's NumberFormatException first goes to checkedAge's finally block (line 17)...
        assertTrue(json.contains("\"exception\":\"java.lang.NumberFormatException: For input string: \\\"abc\\\"\",\"caught\":true,\"catchLine\":17"), json);
        // ...which throws it on to main's catch (line 27)
        assertTrue(json.contains("\"caught\":true,\"catchLine\":27,\"catchFrame\":1"), json);
        // the last one isn't caught: no catch info, and the run ends there
        Matcher last = Pattern.compile("\"exception\":\"java.lang.ArrayIndexOutOfBoundsException[^\"]*\"(,\"caught\")?").matcher(json);
        assertTrue(last.find(), json);
        assertNull(last.group(1), "the out-of-bounds exception is not caught");
    }

    @Test
    void exceptionsTheJdkThrowsAndCatchesItselfAreLeftOut() throws Exception {
        // Class loading and Integer.parseInt's internals throw and catch exceptions inside the JDK;
        // only the one student code catches should appear.
        String json = trace("""
                public class Main {
                    public static void main(String[] args) {
                        java.util.List<String> xs = new java.util.ArrayList<>(java.util.List.of("1", "x"));
                        int ok = 0;
                        for (String s : xs) {
                            try { ok += Integer.parseInt(s); } catch (NumberFormatException e) { ok--; }
                        }
                        System.out.println(ok);
                    }
                }
                """, "");
        assertEquals("\"0\\n\"", stdoutOf(json));
        assertEquals(1, json.split("\"kind\":\"exception\"", -1).length - 1, json);
    }

    @Test
    void stepsOnlyCarryWhatChanged() throws Exception {
        String json = trace(sample("LinkedList"), "");
        assertTrue(json.contains("\"delta\":true"));
        assertTrue(json.contains("{\"id\":1,\"same\":1}"), "main's frame unchanged between steps");
    }

    @Test
    void objectsAreReReadAfterAnyWriteToThem() throws Exception {
        // Objects of the student's classes are only re-read after a field is written (see Tracer.watch);
        // writes from another method, through another variable, and in a constructor must all show up.
        String json = trace("""
                public class Main {
                    static class Box { int v; Box next; Box(int v) { this.v = v; } }
                    static void bump(Box b) { b.v = b.v + 10; }
                    public static void main(String[] args) {
                        Box a = new Box(1);
                        Box alias = a;
                        alias.v = 2;
                        bump(a);
                        a.next = new Box(7);
                        a.next.v = 8;
                        System.out.println(a.v + " " + a.next.v);
                    }
                }
                """, "");
        assertEquals("\"12 8\\n\"", stdoutOf(json));
        for (String v : new String[]{"1", "2", "12"}) {
            assertTrue(json.contains("\"name\":\"v\",\"type\":\"int\",\"v\":{\"k\":\"p\",\"v\":\"" + v + "\"}"), "a.v = " + v);
        }
        assertTrue(json.contains("\"name\":\"v\",\"type\":\"int\",\"v\":{\"k\":\"p\",\"v\":\"8\"}"), "a.next.v = 8");
    }

    @Test
    void programInputReachesScanner() throws Exception {
        String json = trace("""
                import java.util.Scanner;
                public class Echo {
                    public static void main(String[] args) {
                        Scanner in = new Scanner(System.in);
                        System.out.println(in.nextInt() * 2);
                    }
                }""", "21");
        assertEquals("\"42\\n\"", stdoutOf(json));
    }

    @Test
    void windowsLineEndingsBecomePlainNewlines() throws Exception {
        // On Windows println writes \r\n; the page should see \n on every OS.
        String json = trace("public class Crlf { public static void main(String[] a) { System.out.print(\"a\\r\\nb\\r\\n\"); } }", "");
        assertEquals("\"a\\nb\\n\"", stdoutOf(json));
    }

    @Test
    void java25CompactMainWorks() throws Exception {
        assertEquals("\"hi\\n\"", stdoutOf(trace("void main() { IO.println(\"hi\"); }", "")));
    }

    @Test
    void countModeCountsLines() throws Exception {
        Compiler.Result c = Compiler.compile(sample("BigO").replace("int n = 8;", "int n = 10;"));
        try {
            String json = Tracer.count(c, "");
            Matcher m = Pattern.compile("\"count\":(\\d+)").matcher(json);
            assertTrue(m.find());
            assertTrue(Integer.parseInt(m.group(1)) > 100, json); // a 10x10 double loop
        } finally {
            Compiler.deleteQuietly(c.dir());
        }
    }
}
