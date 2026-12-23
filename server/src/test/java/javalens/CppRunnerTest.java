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
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.*;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/** Compiles and traces real C++ programs, exactly like /run does for "lang": "cpp". */
@Execution(ExecutionMode.CONCURRENT)
class CppRunnerTest {

    @BeforeAll
    static void needsACompilerAndADebugger() {
        // GitHub's build machines have both (see the workflows): there, a missing one is a failure, not a skip.
        if (System.getenv("CI") == null) assumeTrue(CppRunner.compiler(null) != null && CppRunner.debugger(null) != null, "no C++ on this computer");
    }

    static String run(String code, String... more) throws Exception {
        return CppRunner.run(request(code, more), Api.otherFiles(request(code, more)), null, false);
    }

    static Map<String, String> request(String code, String... more) {
        Map<String, String> req = new HashMap<>(Map.of("lang", "cpp", "code", code));
        for (int i = 0; i < more.length; i += 2) req.put(more[i], more[i + 1]);
        return req;
    }

    static String sample(String name) throws Exception {
        return Files.readString(Path.of("samples", "cpp", name + ".cpp"));
    }

    static void assertHas(String json, String... parts) {
        for (String p : parts) assertTrue(json.contains(p), "missing " + p + " in " + json.substring(0, Math.min(3000, json.length())));
    }

    @ParameterizedTest(name = "{0}")
    @CsvSource(delimiter = '|', textBlock = """
            BigO          | 8 -> 64\\n
            BinarySearch  | found at 5\\n
            BinaryTree    | 20 30 40 50 70 \\n
            BubbleSort    | 1 2 5 6 9 \\n
            Classes       | rectangle: 10\\nsquare: 9\\n2 shapes, total area 19\\n
            Containers    | b first 2 4 3\\n
            Database      | Butler 2 \\nLe Guin 1 \\n
            DynamicMemory | box 2 is gone\\nsame is dangling\\nmade box 1\\nowner has box 3\\nbox 3 is gone\\n
            Factorial     | 4! = 24\\n
            Fibonacci     | fib(4) = 3\\n
            GridPaths     | 10 paths\\n
            InsertionSort | 3 9 10 19 27 38 43 82 \\n
            LinearSearch  | 82 found at index 5\\n
            LinkedList    | 1\\n2\\n3\\n
            Logic         | 1900 0\\n2000 1\\n2024 1\\ncome in\\nmembers and guests only\\ntoo young\\n
            Memoization   | fib(6) = 8\\n
            MergeSort     | 3 9 10 19 27 38 43 82 \\n
            Pointers      | 1\\n100\\n200\\n4 3\\n20\\n
            QuickSort     | 3 9 10 19 27 38 43 82 \\n
            SelectionSort | 10 13 14 29 37 \\n
            Testing       | median of 5, 1, 3 is 3\\n
            """)
    void everySampleRunsToTheEnd(String name, String expected) throws Exception {
        String json = run(sample(name));
        if (System.getenv("CI") == null) assumeTrue(!json.contains("The SQLite library isn't installed"), "no SQLite library");
        assertHas(json, "\"end\":\"finished\"");
        assertEquals("\"" + expected + "\"", TracerTest.stdoutOf(json));
        if (name.equals("Database")) assertHas(json, "\"ref\":\"author.id\"", "\"v\":\"The Dispossessed\"");
    }

    @Test
    void everySampleIsTested() throws Exception {
        try (Stream<Path> files = Files.list(Path.of("samples", "cpp"))) {
            assertEquals(22, files.filter(p -> p.toString().endsWith(".cpp")).count(), "add new samples to the table above");
        }
    }

    @Test
    void exceptions() throws Exception {
        assertHas(run(sample("Exceptions")), "\"exception\":\"invalid_argument: age can't be negative\"", "\"caught\":true,\"catchLine\":16",
                "\"exception\":\"out_of_range: ");
    }

    @Test
    void memoryOfItsOwnAndGivenBack() throws Exception {
        String json = run(sample("DynamicMemory"));
        assertHas(json, "dangling (deleted)", "\"place\":\"leaked\"", "\"v\":\"nullptr\"");
        assertHas(run(sample("Pointers")), "\"v\":\"&nums[1]\"", "\"v\":\"&n\"", "\"place\":\"stack\"");
    }

    @Test
    void crashesSayWhy() throws Exception {
        assertHas(run("struct N { int v; };\nint main() {\n    N *p = nullptr;\n    p->v = 1;\n}\n"), "\"kind\":\"exception\",\"line\":4", "null");
        assertHas(run("int main() {\n    int *p = new int(1);\n    delete p;\n    delete p;\n}\n"), "deleted");
    }

    @Test
    void runawayProgramsStop() throws Exception {
        assertHas(run("int main() {\n    int x = 0;\n    while (true) {\n        x++;\n    }\n}\n"), "\"end\":\"");
        assertHas(run("#include <thread>\nint main() {\n    std::this_thread::sleep_for(std::chrono::seconds(60));\n}\n"), "\"end\":\"timeout\"");
        assertHas(run("int f(int n) {\n    return f(n + 1) + 1;\n}\nint main() {\n    return f(0);\n}\n"), "\"end\":\"too_deep\"");
    }

    @Test
    void mistakesPointAtTheLineAndFile() throws Exception {
        assertHas(run("int main() {\n    int x = 1\n    return nope;\n}\n"), "\"error\":\"compile\"", "\"severity\":\"error\"");
        assertHas(run("#include \"helper.h\"\nint main() {}\n", "fileCount", "1", "file.0.path", "helper.h", "file.0.code", "\nint f( {}\n"),
                "\"error\":\"compile\"", "\"line\":2", "\"file\":\"helper.h\"");
        // a mistake that shows up deep in the library is marked where the program causes it
        assertHas(run("#include <algorithm>\n#include <vector>\nstruct P {};\nint main() {\n    std::vector<P> v(3);\n    std::sort(v.begin(), v.end());\n}\n"),
                "\"error\":\"compile\"", "\"line\":6");
        assertHas(run("int f(int);\nint main() {\n    return f(2);\n}\n"), "its code wasn't found: f(int)");
        assertHas(run("int f() { return 1; }\n"), "no main() function");
        assertHas(run("#include <iostream>\nint main() {\n    int x = 1;\n    if (x = 2) std::cout << x;\n}\n"), "\"ok\":true", "\"severity\":\"warning\"");
    }

    @Test
    void severalFilesAndInput() throws Exception {
        String json = run("#include \"shapes/square.h\"\n#include <iostream>\nint twice(int);\nint main() {\n    int side;\n    std::cin >> side;\n    std::cout << area(side) << \" \" << twice(side) << \"\\n\";\n}\n",
                "stdin", "4\n", "mainPath", "main.cpp", "fileCount", "4",
                "file.0.path", "shapes/square.h", "file.0.code", "#pragma once\nint area(int s);\n",
                "file.1.path", "shapes/square.cpp", "file.1.code", "#include \"square.h\"\nint area(int s) {\n    return s * s;\n}\n",
                "file.2.path", "util.cpp", "file.2.code", "int twice(int x) {\n    return x * 2;\n}\n",
                "file.3.path", "other.cpp", "file.3.code", "int main() { return 1; }\n");
        assertHas(json, "\"stdout\":\"16 8\\n\"", "\"file\":\"shapes/square.cpp\"", "\"file\":\"util.cpp\"");
        // the usual layout with include/ and src/; a broken file the program doesn't need is left out
        assertHas(run("#include <iostream>\n#include \"demo/one.h\"\nint main() {\n    std::cout << one();\n}\n", "mainPath", "src/main.cpp", "fileCount", "3",
                "file.0.path", "include/demo/one.h", "file.0.code", "int one();\n", "file.1.path", "src/one.cpp", "file.1.code", "#include <demo/one.h>\nint one() {\n    return 1;\n}\n",
                "file.2.path", "src/broken.cpp", "file.2.code", "int broken( {\n"), "\"stdout\":\"1\"", "\"file\":\"src/one.cpp\"");
        assertHas(run("#pragma once\nint one();\n", "mainPath", "one.h"), "This is a header.");
    }

    @Test
    void pointersIntoRowsAndEndedCalls() throws Exception {
        String dogs = run("#include <vector>\nstruct Dog {\n    int age;\n    int years() const {\n        return age;\n    }\n};\nint* bad() {\n    int local = 5;\n    int* p = &local;\n    return p;\n}\nint main() {\n"
                + "    std::vector<Dog> v{{1}, {2}};\n    int sum = 0;\n    for (auto it = v.begin(); it != v.end(); ++it) {\n        sum += it->years();\n    }\n    auto end = v.end();\n    int* p = bad();\n    return sum;\n}\n");
        assertHas(dogs, "\"the end of v\"", "dangling (its call has ended)", "\"name\":\"this\",\"type\":\"Dog*\",\"v\":{\"k\":\"r\"");
        assertFalse(dogs.contains("Dog[]") || dogs.contains("leaked") || dogs.contains("to ["), dogs);
        String shared = run("#include <memory>\nint main() {\n    auto a = std::make_shared<int>(5);\n    std::weak_ptr<int> w = a;\n    a.reset();\n    return 0;\n}\n");
        assertHas(shared, "\"name\":\"value\",\"type\":\"int\",\"v\":{\"k\":\"p\",\"v\":\"5\"}", "\"v\":\"expired\"");
    }

    @Test
    void leakedMeansNothingHasIt() throws Exception {
        String kept = run("#include <functional>\n#include <variant>\nstruct D { int v; };\nD* make() {\n    return new D{3};\n}\nint use(D* a, D* b) {\n    int sum = a->v + b->v;\n    delete a;\n    delete b;\n    return sum;\n}\nint main() {\n"
                + "    D* raw = new D{77};\n    std::function<int()> f = [raw] { return raw->v; };\n    raw = nullptr;\n    std::variant<int, D*> held = new D{88};\n    int n = use(make(), make());\n    return n;\n}\n");
        assertHas(kept, "\"end\":\"finished\"");
        assertFalse(kept.contains("leaked"), kept);
        assertHas(run("struct D { int v; };\nvoid lose() {\n    D* d = new D{9};\n    d->v++;\n}\nint main() {\n    lose();\n    int n = 1;\n    return n;\n}\n"), "\"place\":\"leaked\"");
    }

    @Test
    void whatCallsReturn() throws Exception {
        String json = run("#include <iostream>\n#include <optional>\nstruct Half {\n    int n, d;\n    Half(int a, int b) : n(a), d(b) {}\n    Half(const Half& o) : n(o.n), d(o.d) {}\n};\nstd::ostream& operator<<(std::ostream& os, const Half& h) {\n    return os << h.n;\n}\n"
                + "Half twice(const Half& h) {\n    return Half(h.n * 2, h.d);\n}\nstd::optional<int> find(int x) {\n    if (x) return 7;\n    return std::nullopt;\n}\nint main() {\n    std::cout << twice(Half(21, 5));\n    find(1);\n    find(0);\n}\n");
        assertHas(json, "\"stdout\":\"42\"", "\"v\":\"42\"", "\"ret\":{\"k\":\"p\",\"v\":\"7\"}", "\"ret\":{\"k\":\"p\",\"v\":\"nullopt\"}");
        assertFalse(json.contains("invalid reference"), json);
    }

    @Test
    void everyRoundOfAOneLineLoop() throws Exception {
        String json = run("#include <iostream>\n#include <string>\nstruct A { int a = 1; };\nstruct B : virtual A { int b = 2; };\nint main() {\n    std::ios::sync_with_stdio(false);\n    int total = 0;\n    for (int i = 1; i < 5; i++) total += i;\n    std::string names[2] = {\"a\", \"b\"};\n    B both;\n    std::cout << total;\n    return 0;\n}\n");
        assertHas(json, "\"name\":\"total\",\"type\":\"int\",\"v\":{\"k\":\"p\",\"v\":\"1\"}", "\"v\":\"3\"", "\"v\":\"6\"", "\"fields\":[{\"name\":\"a\"", "\"kind\":\"line\",\"line\":12,\"out\":2");
        assertFalse(json.substring(json.indexOf("\"line\":12,")).contains("\"kind\":\"line\",\"line\":9"), json); // the strings being destroyed
    }

    @Test
    void theRightFilesArePutTogether() throws Exception {
        String main = "#include \"stack.h\"\n#include <iostream>\nint main() {\n    Stack s;\n    s.push(2);\n    std::cout << s;\n}\n";
        String header = "#pragma once\n#include <ostream>\nstruct Stack {\n    int n = 0;\n    void push(int);\n};\nstd::ostream& operator<<(std::ostream&, const Stack&);\n";
        String push = "#include \"stack.h\"\nvoid Stack::push(int x) {\n    n += x;\n}\n// int main() { is in main.cpp\n#ifdef TRY\nint main() {\n    return 1;\n}\n#endif\n";
        assertHas(run(main, "mainPath", "main.cpp", "fileCount", "3", "file.0.path", "stack.h", "file.0.code", header, "file.1.path", "stack.cpp", "file.1.code", push,
                "file.2.path", "printing.cpp", "file.2.code", "#include \"stack.h\"\nstd::ostream& operator<<(std::ostream& o, const Stack& s) {\n    return o << s.n;\n}\n"), "\"stdout\":\"2\"");
    }

    @Test
    void nothingKeepsRunning() throws Exception {
        org.junit.jupiter.api.Assumptions.assumeFalse(System.getProperty("os.name").startsWith("Windows"));
        String code = "#include <iostream>\n#include <unistd.h>\nint main() {\n    if (fork() == 0) execlp(\"sleep\", \"sleep\", \"54.321\", nullptr);\n    usleep(200000);\n    std::cout << \"ok\";\n}\n";
        assertHas(run(code), "\"stdout\":\"ok\"");
        assertHas(CppRunner.run(request(code), java.util.List.of(), null, true), "\"end\":\"finished\"");
        Thread.sleep(200);
        assertFalse(ProcessHandle.allProcesses().anyMatch(p -> p.info().commandLine().orElse("").endsWith("sleep 54.321")));
    }

    @Test
    void theProgramRunsInItsFolderAndLeavesNothingThere(@TempDir Path dir) throws Exception {
        Files.writeString(dir.resolve("data.txt"), "from the file");
        String code = "#include <fstream>\n#include <iostream>\nint main() {\n    std::ifstream in(\"data.txt\");\n    std::string line;\n    std::getline(in, line);\n    std::cout << line;\n}\n";
        assertHas(CppRunner.run(request(code), java.util.List.of(), dir, false), "\"stdout\":\"from the file\"");
        try (Stream<Path> left = Files.list(dir)) { assertEquals(1, left.count()); }
    }

    @Test
    void oneTestRuns() throws Exception {
        String failed = run(sample("Testing"), "runClass", "MedianTest", "runMethod", "EvenLength");
        assertHas(failed, "Test failed: MedianTest.EvenLength", "\"method\":\"test MedianTest.EvenLength\"");
        assertHas(run(sample("Testing"), "runClass", "MedianTest", "runMethod", "OddLength"), "Test passed: MedianTest.OddLength");
        assertHas(run("#include \"catch.hpp\"\nTEST_CASE(\"near\") {\n    REQUIRE(0.1 + 0.2 == Approx(0.3));\n}\n", "runMethod", "near"), "Test passed: near");
        assertHas(run("#include <catch2/catch_test_macros.hpp>\nTEST_CASE(\"adds # two\", \"[math]\") {\n    int s = 1 + 2;\n    REQUIRE(s == 3);\n}\n",
                "runMethod", "adds # two"), "Test passed: adds # two");
        // a test file with a main of its own, next to the code it tests
        assertHas(run("#include <gtest/gtest.h>\n#include \"add.h\"\nTEST(Add, Works) {\n    EXPECT_EQ(add(1, 2), 3);\n}\nint main(int argc, char **argv) {\n    testing::InitGoogleTest(&argc, argv);\n    return RUN_ALL_TESTS();\n}\n",
                "mainPath", "add_test.cpp", "runClass", "Add", "runMethod", "Works", "fileCount", "2", "file.0.path", "add.h", "file.0.code", "int add(int a, int b);\n",
                "file.1.path", "add.cpp", "file.1.code", "int add(int a, int b) {\n    return a + b;\n}\n"),
                "Test passed: Add.Works", "\"file\":\"add.cpp\"");
    }

    @Test
    void growthCountsLines() throws Exception {
        long eight = count(sample("BigO")), sixteen = count(sample("BigO").replace("n = 8", "n = 16"));
        assertTrue(eight >= 8 * 8 && sixteen > 3 * eight && sixteen < 5 * eight, eight + " and " + sixteen);
        assertHas(CppRunner.run(request("int main() {\n    int i = 0;\n    while (true) i++;\n}\n"), java.util.List.of(), null, true), "\"end\":\"timeout\"");
    }

    private static long count(String code) throws Exception {
        String json = CppRunner.run(request(code), java.util.List.of(), null, true);
        Matcher m = Pattern.compile("\"end\":\"finished\",\"count\":(\\d+)").matcher(json);
        assertTrue(m.find(), json);
        return Long.parseLong(m.group(1));
    }

    @Test
    void theClassesOfAProgram() {
        String json = CppOutline.json(new LinkedHashMap<>(Map.of("main.cpp", """
                // class No {};
                #define CLASS class Macro {
                enum class Color { Red, Green = 4 };
                template <typename T, class U = int>
                class Box final : public Base<T>, private zoo::Other {
                public:
                    struct Node { T value; Node *next{nullptr}; };
                    static inline int made = 0;
                    explicit Box(int size = 3, const std::string &name = "a,b") : size{size}, name(name) {}
                    ~Box() override;
                    Box(const Box &) = delete;
                    virtual int area() const = 0;
                    bool operator==(const Box &other) const { return size == other.size; }
                    std::map<std::string, std::vector<int>> index;
                protected:
                    int size, *data, grid[3][4];
                    int (*compare)(int, int) = nullptr;
                    friend class Friend;
                    using Alias = int;
                };
                class Later;
                int main() { struct Local { int x; }; }
                """)), "main.cpp");
        assertHas(json, "{\"cls\":\"Color\",\"kind\":\"enum\",\"bases\":[],\"line\":3,\"fields\":[{\"name\":\"Red\",\"static\":true},{\"name\":\"Green\",\"static\":true}]",
                "{\"cls\":\"Box\",\"kind\":\"abstract\",\"bases\":[\"Base\",\"Other\"],\"line\":5", "{\"cls\":\"Node\",", "\"owner\":\"Box\"",
                "{\"name\":\"made\",\"type\":\"int\",\"static\":true}", "{\"name\":\"Box\",\"params\":[\"int size\",\"const string& name\"],\"line\":9}",
                "{\"name\":\"~Box\",\"params\":[],\"line\":10}", "{\"name\":\"area\",\"params\":[],\"line\":12,\"abstract\":true}", "\"name\":\"operator==\"",
                "{\"name\":\"index\",\"type\":\"map<string, vector<int>>\"}", "{\"name\":\"data\",\"type\":\"int*\"}", "{\"name\":\"grid\",\"type\":\"int[][]\"}",
                "{\"name\":\"compare\",\"type\":\"function\"}", "\"cls\":\"Local\"");
        for (String no : new String[] {"No", "Macro", "Later", "Friend", "Alias"}) assertFalse(json.contains("\"" + no + "\""), no + " in " + json);
    }
}
