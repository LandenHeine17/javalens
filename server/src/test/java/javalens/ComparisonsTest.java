package javalens;

import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.*;

/** The Compare tab's run (every compare call) and starting a trace at one of those calls. */
class ComparisonsTest {

    private static final String SONGS = """
            import java.util.*;
            public class Songs {
                static class Song implements Comparable<Song> {
                    String title; int plays;
                    Song(String title, int plays) { this.title = title; this.plays = plays; }
                    public int compareTo(Song other) { return title.compareTo(other.title); }
                }
                static class ByPlays implements Comparator<Song> {
                    public int compare(Song a, Song b) { return Integer.compare(b.plays, a.plays); }
                }
                static void insertionSort(List<Song> list) {
                    for (int i = 1; i < list.size(); i++) {
                        for (int j = i; j > 0 && list.get(j).compareTo(list.get(j - 1)) < 0; j--) {
                            Collections.swap(list, j, j - 1);
                        }
                    }
                }
                public static void main(String[] args) {
                    List<Song> songs = new ArrayList<>(List.of(new Song("b", 5), new Song("a", 9), new Song("c", 1)));
                    songs.sort(new ByPlays());
                    insertionSort(songs);
                    System.out.println(songs.get(0).title);
                }
            }""";

    static String compare(String code) throws Exception {
        Compiler.Result c = Compiler.compile(code);
        try {
            assertTrue(c.ok(), c.diags().toString());
            return Comparisons.run(c, "");
        } finally {
            Compiler.deleteQuietly(c.dir());
        }
    }

    @Test
    void recordsEveryCompareCallWithItsObjectsResultAndCaller() throws Exception {
        String json = compare(SONGS);
        assertTrue(json.startsWith("{\"ok\":true,\"end\":\"finished\""), json);
        // The library sort with the Comparator...
        assertTrue(json.contains("\"cls\":\"Songs.ByPlays\""), json);
        assertTrue(json.contains("\"caller\":\"main\",\"line\":20,\"via\":\"ArrayList.sort\""), json);
        // ...and the student's own sort with compareTo: no library sort in between.
        assertTrue(json.contains("\"cls\":\"Songs.Song\""), json);
        assertTrue(Pattern.compile("\"caller\":\"insertionSort\",\"line\":13,\"r\":-?\\d+").matcher(json).find(), json);
        // Objects with their fields, described once.
        assertTrue(json.contains("{\"type\":\"Songs.Song\",\"fields\":[[\"title\",\"\\\"a\\\"\"],[\"plays\",\"9\"]]}"), json);
        // Numbered 1, 2, 3... in call order.
        Matcher n = Pattern.compile("\"n\":(\\d+)").matcher(json);
        int count = 0;
        while (n.find()) assertEquals(++count, Integer.parseInt(n.group(1)));
        assertTrue(count >= 4, "a few calls: " + count);
    }

    @Test
    void aTestRunRecordsTheComparisonsInTheTest() throws Exception {
        String test = """
                import java.util.*;
                import org.junit.Test;
                import static org.junit.Assert.*;
                public class SortTest {
                    static class ByLength implements Comparator<String> {
                        public int compare(String a, String b) { return a.length() - b.length(); }
                    }
                    @Test public void shortestFirst() {
                        List<String> words = new ArrayList<>(List.of("ccc", "a", "bb"));
                        words.sort(new ByLength());
                        assertEquals("a", words.get(0));
                    }
                }""";
        Compiler.Result c = Compiler.compile(test, "SortTest.java", List.of(), List.of(), null, Compiler.TestTarget.of("SortTest", "shortestFirst"));
        try {
            assertTrue(c.ok(), c.diags().toString());
            String json = Comparisons.run(c, "");
            assertTrue(json.contains("\"cls\":\"SortTest.ByLength\""), json);
            assertTrue(json.contains("\"caller\":\"shortestFirst\",\"line\":10,\"via\":\"ArrayList.sort\""), json);
            assertTrue(json.contains("[\"value\",\"\\\"ccc\\\"\"]"), "strings show their text: " + json);
        } finally {
            Compiler.deleteQuietly(c.dir());
        }
    }

    @Test
    void aCompareThatStartsWithALoopCountsOnceAndLambdasAreLeftOut() throws Exception {
        String code = """
                import java.util.*;
                public class Words {
                    static class ByLetters implements Comparator<String> {
                        public int compare(String a, String b) {
                            int i = 0;
                            while (i < a.length() && i < b.length()) {
                                if (a.charAt(i) != b.charAt(i)) return a.charAt(i) - b.charAt(i);
                                i++;
                            }
                            return a.length() - b.length();
                        }
                    }
                    static class Loop implements Comparator<String> {
                        public int compare(String a, String b) {
                            while (a.length() > 99) a = a.substring(1);
                            return a.compareTo(b);
                        }
                    }
                    public static void main(String[] args) {
                        List<String> w = new ArrayList<>(List.of("bbb", "bba", "abc"));
                        w.sort(new Loop());
                        w.sort((x, y) -> y.compareTo(x));
                        System.out.println(w);
                    }
                }""";
        String json = compare(code);
        Matcher n = Pattern.compile("\"n\":(\\d+),\"cls\":\"([^\"]+)\"").matcher(json);
        int count = 0;
        while (n.find()) {
            assertEquals(++count, Integer.parseInt(n.group(1)), json);
            assertEquals("Words.Loop", n.group(2), "lambdas aren't listed");
        }
        assertTrue(count >= 2 && count <= 3, "3 strings take 2 or 3 comparisons, each counted once: " + json);
        // Stepping through the last call starts in it, not at a re-hit of an earlier one.
        Compiler.Result c = Compiler.compile(code);
        try {
            String trace = Tracer.runFromCompare(c, "", count);
            assertTrue(trace.contains("\"stdout\":\"[bbb, bba, abc]\\n\""), trace.substring(0, Math.min(300, trace.length())));
            Matcher first = Pattern.compile("\"steps\":\\[\\{\"kind\":\"line\",\"line\":(\\d+)").matcher(trace);
            assertTrue(first.find());
            assertEquals(15, Integer.parseInt(first.group(1)), "starts in Loop.compare (its while line)");
        } finally {
            Compiler.deleteQuietly(c.dir());
        }
    }

    @Test
    void aTraceCanStartAtTheNthCompareCall() throws Exception {
        // The first compareTo call: its number comes from the Compare run.
        Matcher call = Pattern.compile("\"n\":(\\d+),\"cls\":\"Songs.Song\"").matcher(compare(SONGS));
        assertTrue(call.find());
        int n = Integer.parseInt(call.group(1));
        Compiler.Result c = Compiler.compile(SONGS);
        try {
            String json = Tracer.runFromCompare(c, "", n);
            Matcher first = Pattern.compile("\"steps\":\\[\\{\"kind\":\"line\",\"line\":(\\d+)").matcher(json);
            assertTrue(first.find(), json);
            assertEquals(6, Integer.parseInt(first.group(1)), "starts in compareTo");
            assertTrue(json.contains("\"method\":\"insertionSort\""), "the callers are on the stack");
            assertFalse(json.contains("\"method\":\"compareTo\",\"cls\":\"Songs$Song\",\"line\":3,"), "no frame for javac's bridge compareTo(Object)");
            assertTrue(json.contains("\"stdout\":\"a\\n\""), "and runs on to the end: " + json.substring(0, 200));
        } finally {
            Compiler.deleteQuietly(c.dir());
        }
    }
}
