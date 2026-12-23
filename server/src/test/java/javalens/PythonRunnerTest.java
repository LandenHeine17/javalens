package javalens;

import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.*;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/** Runs real Python programs through the runner, exactly like /run does for "lang": "python". */
@Execution(ExecutionMode.CONCURRENT) // most of the time is waiting for a program that has to time out
class PythonRunnerTest {

    @BeforeAll
    static void needsPython() {
        // GitHub's build machines all have Python: there, a missing one is a failure, not a skip.
        if (System.getenv("CI") == null) assumeTrue(PythonRunner.find(null) != null, "no Python on this computer");
    }

    static String run(String code, String... more) throws Exception {
        Map<String, String> req = new HashMap<>(Map.of("lang", "python", "code", code));
        for (int i = 0; i < more.length; i += 2) req.put(more[i], more[i + 1]);
        return PythonRunner.run(req, null, false);
    }

    static String sample(String name) throws Exception {
        return Files.readString(Path.of("samples", "python", name + ".py"));
    }

    static void assertHas(String json, String... parts) {
        for (String p : parts) assertTrue(json.contains(p), "missing " + p + " in " + json.substring(0, Math.min(3000, json.length())));
    }

    @ParameterizedTest(name = "{0}")
    @CsvSource(delimiter = '|', textBlock = """
            BigO          | 8 -> 64\\n
            BinarySearch  | found at 5\\n
            BinaryTree    | [20, 30, 40, 50, 70]\\n
            BubbleSort    | [1, 2, 5, 6, 9]\\n
            Classes       | rectangle: 10\\nsquare: 9\\n2 shapes, total area 19\\n
            Collections   | b first 2 4 (3, 4)\\n
            Database      | Butler 2\\nLe Guin 1\\n
            Factorial     | 4! = 24\\n
            Fibonacci     | fib(4) = 3\\n
            Generators    | 3\\n2\\n1\\n
            GridPaths     | 10 paths\\n
            InsertionSort | [3, 9, 10, 19, 27, 38, 43, 82]\\n
            LinearSearch  | 82 found at index 5\\n
            LinkedList    | 1\\n2\\n3\\n
            Logic         | 1900 False\\n2000 True\\n2024 True\\ncome in\\nmembers and guests only\\ntoo young\\n
            Memoization   | fib(6) = 8\\n
            MergeSort     | [3, 9, 10, 19, 27, 38, 43, 82]\\n
            QuickSort     | [3, 9, 10, 19, 27, 38, 43, 82]\\n
            SelectionSort | [10, 13, 14, 29, 37]\\n
            Testing       | median of 5, 1, 3 is 3\\n
            """)
    void everySampleRunsToTheEnd(String name, String expected) throws Exception {
        String json = run(sample(name));
        assertHas(json, "\"end\":\"finished\"");
        assertEquals("\"" + expected + "\"", TracerTest.stdoutOf(json));
    }

    @Test
    void referencesAndExceptionsSamplesRunToo() throws Exception {
        assertTrue(TracerTest.stdoutOf(run(sample("References"))).endsWith("['x', 'y']\\n\""));
        assertHas(run(sample("Exceptions")), "\"exception\":\"ValueError: age can't be negative\"", "\"caught\":true,\"catchLine\":11",
                "ZeroDivisionError: division by zero\"", "Traceback (most recent call last)");
    }

    @Test
    void everySampleIsTested() throws Exception {
        try (Stream<Path> files = Files.list(Path.of("samples", "python"))) {
            assertEquals(22, files.filter(p -> p.toString().endsWith(".py")).count(), "add new samples to the table above");
        }
    }

    @Test
    void anInfiniteLoopAndASleepStop() throws Exception {
        assertHas(run("x = 0\nwhile True:\n    x += 1\n"), "\"end\":\"step_limit\"");
        assertHas(run("import time\nprint('hi')\ntime.sleep(60)\n"), "\"end\":\"timeout\"", "\"stdout\":\"hi\\n\"");
    }

    @Test
    void oneEndlessLibraryCallIsKilled() throws Exception {
        assertHas(run("sum(range(10 ** 13))\n"), "\"ok\":false", "one line ran for longer");
    }

    @Test
    void runawayRecursionStops() throws Exception {
        assertHas(run("def f(n):\n    return f(n + 1)\nf(0)\n"), "\"end\":\"too_deep\"");
    }

    @Test
    void syntaxErrorsPointAtTheLineAndFile() throws Exception {
        assertHas(run("x = 1\nif x\n    pass\n"), "\"error\":\"compile\"", "\"line\": 2");
        assertHas(run("import helper\n", "fileCount", "1", "file.0.path", "helper.py", "file.0.code", "\ndef f(:\n"),
                "\"error\":\"compile\"", "\"line\": 2", "\"file\": \"helper.py\"");
    }

    @Test
    void severalFilesAndInput() throws Exception {
        String json = run("from shapes.square import area\nprint(area(int(input('side? '))))\n", "stdin", "4\n", "mainPath", "app/main.py",
                "fileCount", "2", "file.0.path", "app/shapes/__init__.py", "file.0.code", "",
                "file.1.path", "app/shapes/square.py", "file.1.code", "def area(s):\n    return s * s\n");
        assertHas(json, "\"stdout\":\"side? 16\\n\"", "\"file\":\"app/shapes/square.py\"");
    }

    @Test
    void theProgramRunsInItsFolderAndLeavesNothingThere(@org.junit.jupiter.api.io.TempDir Path dir) throws Exception {
        Files.writeString(dir.resolve("data.txt"), "from the file");
        Map<String, String> req = Map.of("lang", "python", "root", dir.toString(), "mainPath", "main.py",
                "code", "import other, pathlib\nprint(open('data.txt').read())\nprint(pathlib.Path(__file__).with_name('data.txt').exists())\n",
                "fileCount", "1", "file.0.path", "other.py", "file.0.code", "x = 1\n");
        assertHas(PythonRunner.run(req, dir, false), "\"stdout\":\"from the file\\nTrue\\n\"");
        try (Stream<Path> left = Files.list(dir)) { assertEquals(1, left.count()); }
    }

    @Test
    void oneTestRunsWithItsSetupHidden() throws Exception {
        String passed = run(sample("Testing"), "runClass", "MedianTest", "runMethod", "test_odd_length");
        assertHas(passed, "Test passed: test_odd_length");
        assertFalse(passed.contains("\"method\":\"setUp\""));
        assertHas(run(sample("Testing"), "runClass", "MedianTest", "runMethod", "test_even_length"),
                "Test failed: test_even_length", "\"exception\":\"AssertionError: 3 != 2.5\"");
        assertHas(run("import pytest\n@pytest.fixture\ndef nums():\n    return [1, 2]\ndef test_sum(nums):\n    with pytest.raises(TypeError):\n        sum(nums, 'a')\n    assert sum(nums) == pytest.approx(3.0)\n",
                "runMethod", "test_sum"), "Test passed: test_sum");
    }

    @Test
    void databaseRowsAreRecorded() throws Exception {
        assertHas(run(sample("Database")), "\"dbs\":[{\"name\":\"in memory\"", "\"ref\":\"author.id\"", "\"dbsSame\":1");
    }

    @Test
    void countModeCountsLines() throws Exception {
        String json = PythonRunner.run(Map.of("lang", "python", "code", "n = 0\nfor i in range(1000):\n    n += 1\n"), null, true);
        assertHas(json, "\"end\":\"finished\"", "\"count\":2002");
    }

    @Test
    void theJavaOutlineListsClassesFieldsAndMethods() throws Exception {
        String code = """
                import java.util.*;
                public class Zoo {
                    interface Pet { String name(); }
                    static abstract class Animal implements Pet { static int count; List<Animal> friends; abstract void speak(); }
                    static class Dog extends Animal { Dog() { } public String name() { return "d"; } void speak() { } }
                    enum Size { BIG, SMALL }
                    public static void main(String[] args) { new Dog().speak(); }
                }
                """;
        Compiler.Result compiled = Compiler.compile(code);
        try {
            assertHas(ClassOutline.json(compiled, code, java.util.List.of()),
                    "{\"cls\":\"Pet\",\"kind\":\"interface\"", "\"cls\":\"Animal\",\"kind\":\"abstract\",\"bases\":[\"Pet\"]",
                    "{\"name\":\"count\",\"type\":\"int\",\"static\":true}", "{\"name\":\"friends\",\"type\":\"List<Animal>\"}",
                    "\"cls\":\"Dog\",\"kind\":\"class\",\"bases\":[\"Animal\"]", "{\"name\":\"Dog\",\"params\":[],\"line\":5}",
                    "{\"name\":\"BIG\",\"type\":\"Size\",\"static\":true}");
        } finally {
            Compiler.deleteQuietly(compiled.dir());
        }
    }

    // ---- the tracer must not change what the program does

    @Test
    void filesTheProgramForgetsToCloseKeepTheirContents(@TempDir Path dir) throws Exception {
        String save = "def save():\n    f = open('scores.txt', 'w')\n    f.write('Ann 10')\n";
        PythonRunner.run(new HashMap<>(Map.of("lang", "python", "code", save + "save()\n")), dir, false);
        assertEquals("Ann 10", Files.readString(dir.resolve("scores.txt")));
        assertEquals("\"Ann 10\\n\"", TracerTest.stdoutOf(run(save + "save()\nprint(open('scores.txt').read())\n"))); // read back in the same run
        PythonRunner.run(new HashMap<>(Map.of("lang", "python", "code", "f = open('scores.txt', 'w')\nf.write('Bo 7')\nwhile True: pass\n")), dir, false);
        assertEquals("Bo 7", Files.readString(dir.resolve("scores.txt"))); // stopped at a limit
    }

    @Test
    void objectsAreFreedAndTheProgramWindsDownLikeInPlainPython() throws Exception {
        String json = run("""
                import atexit, threading, time
                class Res:
                    def __init__(self, name): self.name = name
                    def __del__(self): print('bye', self.name)
                atexit.register(print, 'at exit')
                a = Res('a')
                b = [Res('b')]
                del a
                print(1)
                b = None
                print(2)
                c = Res('c')
                threading.Thread(target=lambda: (time.sleep(0.1), print('worker'))).start()
                """);
        assertEquals("\"bye a\\n1\\nbye b\\n2\\nworker\\nat exit\\nbye c\\n\"", TracerTest.stdoutOf(json));
    }

    @Test
    void processesTheProgramStartsEndWithIt() throws Exception {
        String json = run("import subprocess, sys\np = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\nimport time\ntime.sleep(0.5)\nprint(p.pid)\n");
        long pid = Long.parseLong(TracerTest.stdoutOf(json).replaceAll("\\D", ""));
        for (int i = 0; i < 50 && ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false); i++) Thread.sleep(100);
        assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
    }

    @Test
    void lookingAtADatabaseLeavesTheProgramAlone() throws Exception {
        String json = run("""
                import sqlite3
                db = sqlite3.connect(':memory:', detect_types=sqlite3.PARSE_DECLTYPES)
                db.execute('create table t(day DATE)')
                db.execute("insert into t values ('next week')")
                db.set_trace_callback(print)
                x = 1
                print('done')
                """);
        assertEquals("\"done\\n\"", TracerTest.stdoutOf(json));
        assertHas(json, "next week");
    }

    // ---- what the steps say

    @Test
    void theRightExceptionShows() throws Exception {
        assertHas(run("first = next(x for x in [1] if x > 10)  # looks for one\n"), "\"exception\":\"StopIteration\"");
        assertFalse(run("import asyncio\nasync def g():\n    yield 1\nasync def m():\n    async for x in g():\n        print(x)\nasyncio.run(m())\n").contains("\"exception\""));
        String json = run("def h():\n    try: int('q')\n    except ValueError: pass\ndef f(d):\n    try:\n        return d['age']\n    except KeyError:\n        h()\n        raise\nf({})\n");
        assertTrue(json.lastIndexOf("\"exception\":\"KeyError: 'age'\"") > json.lastIndexOf("\"exception\":\"ValueError"));
    }

    @Test
    void onlyTheProgramsOwnVariablesAndCallsShow() throws Exception {
        String json = run("from math import *\ndef area(a, b): return a * b\narea = area(3, 4)\npi = 3\nprint(area)\n");
        assertHas(json, "\"name\":\"area\",\"type\":\"int\"", "\"name\":\"pi\"");
        assertFalse(json.contains("\"name\":\"acos\""));
        assertFalse(run("from dataclasses import dataclass\n@dataclass\nclass P:\n    x: int\np = P(1)\nprint(p.x)\n").contains("__annotate__"));
        assertFalse(run("def test_a():\n    assert 1\n", "runMethod", "test_a").contains("\"Output\""));
        assertHas(run("import sys\nsys.stdout.reconfigure(encoding='utf-8')\nprint('ok')\n"), "\"stdout\":\"ok\\n\"");
    }
}
