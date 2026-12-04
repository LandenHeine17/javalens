package javalens;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * A small stand-in for JUnit 4 and 5, so a test class compiles and one test can run without the
 * JUnit jars: the annotations, Assert / Assertions with the common asserts, and their failure
 * messages. Compiled with the student's code only when it imports org.junit and the project has no
 * JUnit jar. Its classes never show in the views (Compiler leaves them out of the user classes).
 */
final class JUnitShim {
    private JUnitShim() {}

    /** Source path (relative to the source root) -> code. */
    static Map<String, String> sources() {
        Map<String, String> out = new LinkedHashMap<>();
        // JUnit 4
        out.put("org/junit/Test.java", """
                package org.junit;
                import java.lang.annotation.*;
                @Retention(RetentionPolicy.RUNTIME) @Target(ElementType.METHOD)
                public @interface Test {
                    Class<? extends Throwable> expected() default None.class;
                    long timeout() default 0L;
                    class None extends Throwable { private None() {} }
                }
                """);
        for (String a : new String[]{"Before", "After", "BeforeClass", "AfterClass", "Ignore"}) {
            out.put("org/junit/" + a + ".java", annotation("org.junit", a, a.equals("Ignore")));
        }
        out.put("org/junit/Assert.java", junit4Assert());
        // JUnit 5
        for (String a : new String[]{"Test", "BeforeEach", "AfterEach", "BeforeAll", "AfterAll", "Disabled", "DisplayName"}) {
            out.put("org/junit/jupiter/api/" + a + ".java", annotation("org.junit.jupiter.api", a, a.equals("Disabled") || a.equals("DisplayName")));
        }
        out.put("org/junit/jupiter/api/function/Executable.java", """
                package org.junit.jupiter.api.function;
                @FunctionalInterface
                public interface Executable { void execute() throws Throwable; }
                """);
        out.put("org/junit/jupiter/api/Assertions.java", junit5Assertions());
        return out;
    }

    private static String annotation(String pkg, String name, boolean withValue) {
        return "package " + pkg + ";\nimport java.lang.annotation.*;\n"
                + "@Retention(RetentionPolicy.RUNTIME) @Target({ElementType.METHOD, ElementType.TYPE})\n"
                + "public @interface " + name + " {" + (withValue ? " String value() default \"\"; " : "") + "}\n";
    }

    private static String junit4Assert() {
        return """
                package org.junit;
                public class Assert {
                    protected Assert() {}
                    private static String pre(String m) { return m == null || m.isEmpty() ? "" : m + " "; }
                    private static boolean same(Object a, Object b) { return a == null ? b == null : a.equals(b); }
                    private static String format(String m, Object e, Object a) {
                        String es = String.valueOf(e), as = String.valueOf(a);
                        if (es.equals(as)) {
                            es = (e == null ? "null" : e.getClass().getName()) + "<" + es + ">";
                            as = (a == null ? "null" : a.getClass().getName()) + "<" + as + ">";
                            return pre(m) + "expected: " + es + " but was: " + as;
                        }
                        return pre(m) + "expected:<" + es + "> but was:<" + as + ">";
                    }
                    public static void fail() { throw new AssertionError(); }
                    public static void fail(String m) { throw m == null ? new AssertionError() : new AssertionError(m); }
                    public static void assertTrue(boolean c) { if (!c) fail(); }
                    public static void assertTrue(String m, boolean c) { if (!c) fail(m); }
                    public static void assertFalse(boolean c) { if (c) fail(); }
                    public static void assertFalse(String m, boolean c) { if (c) fail(m); }
                    public static void assertEquals(Object e, Object a) { assertEquals(null, e, a); }
                    public static void assertEquals(String m, Object e, Object a) { if (!same(e, a)) fail(format(m, e, a)); }
                    public static void assertEquals(long e, long a) { assertEquals(null, e, a); }
                    public static void assertEquals(String m, long e, long a) { if (e != a) fail(format(m, e, a)); }
                    public static void assertEquals(double e, double a, double d) { assertEquals(null, e, a, d); }
                    public static void assertEquals(String m, double e, double a, double d) {
                        if (Double.compare(e, a) != 0 && !(Math.abs(e - a) <= d)) fail(format(m, e, a));
                    }
                    public static void assertEquals(float e, float a, float d) { assertEquals(null, e, a, d); }
                    public static void assertEquals(String m, float e, float a, float d) {
                        if (Float.compare(e, a) != 0 && !(Math.abs(e - a) <= d)) fail(format(m, e, a));
                    }
                    @Deprecated public static void assertEquals(double e, double a) { fail("Use assertEquals(expected, actual, delta) to compare floating-point numbers"); }
                    public static void assertNotEquals(Object u, Object a) { assertNotEquals(null, u, a); }
                    public static void assertNotEquals(String m, Object u, Object a) { if (same(u, a)) fail(pre(m) + "Values should be different. Actual: " + a); }
                    public static void assertNotEquals(long u, long a) { assertNotEquals(null, u, a); }
                    public static void assertNotEquals(String m, long u, long a) { if (u == a) fail(pre(m) + "Values should be different. Actual: " + a); }
                    public static void assertNull(Object o) { assertNull(null, o); }
                    public static void assertNull(String m, Object o) { if (o != null) fail(pre(m) + "expected null, but was:<" + o + ">"); }
                    public static void assertNotNull(Object o) { assertNotNull(null, o); }
                    public static void assertNotNull(String m, Object o) { if (o == null) fail(m); }
                    public static void assertSame(Object e, Object a) { assertSame(null, e, a); }
                    public static void assertSame(String m, Object e, Object a) { if (e != a) fail(pre(m) + "expected same:<" + e + "> was not:<" + a + ">"); }
                    public static void assertNotSame(Object u, Object a) { assertNotSame(null, u, a); }
                    public static void assertNotSame(String m, Object u, Object a) { if (u == a) fail(pre(m) + "expected not same"); }
                    public static void assertArrayEquals(Object[] e, Object[] a) { assertArrayEquals(null, e, a); }
                    public static void assertArrayEquals(String m, Object[] e, Object[] a) {
                        if (!java.util.Arrays.deepEquals(e, a)) fail(format(m, java.util.Arrays.deepToString(e), java.util.Arrays.deepToString(a)));
                    }
                    public static void assertArrayEquals(int[] e, int[] a) { assertArrayEquals(null, e, a); }
                    public static void assertArrayEquals(String m, int[] e, int[] a) {
                        if (!java.util.Arrays.equals(e, a)) fail(format(m, java.util.Arrays.toString(e), java.util.Arrays.toString(a)));
                    }
                    public static void assertArrayEquals(long[] e, long[] a) {
                        if (!java.util.Arrays.equals(e, a)) fail(format(null, java.util.Arrays.toString(e), java.util.Arrays.toString(a)));
                    }
                    public static void assertArrayEquals(char[] e, char[] a) {
                        if (!java.util.Arrays.equals(e, a)) fail(format(null, java.util.Arrays.toString(e), java.util.Arrays.toString(a)));
                    }
                    public static void assertArrayEquals(double[] e, double[] a, double d) { assertArrayEquals(null, e, a, d); }
                    public static void assertArrayEquals(String m, double[] e, double[] a, double d) {
                        boolean ok = e == null ? a == null : a != null && e.length == a.length;
                        for (int i = 0; ok && e != null && i < e.length; i++) ok = Double.compare(e[i], a[i]) == 0 || Math.abs(e[i] - a[i]) <= d;
                        if (!ok) fail(format(m, java.util.Arrays.toString(e), java.util.Arrays.toString(a)));
                    }
                }
                """;
    }

    private static String junit5Assertions() {
        StringBuilder sb = new StringBuilder("""
                package org.junit.jupiter.api;
                import org.junit.jupiter.api.function.Executable;
                public class Assertions {
                    protected Assertions() {}
                    private static String pre(String m) { return m == null || m.isEmpty() ? "" : m + " ==> "; }
                    private static boolean same(Object a, Object b) { return a == null ? b == null : a.equals(b); }
                    private static String format(String m, Object e, Object a) {
                        String es = String.valueOf(e), as = String.valueOf(a);
                        if (es.equals(as) && !same(e, a)) {
                            es = (e == null ? "null" : e.getClass().getName()) + "@" + es;
                            as = (a == null ? "null" : a.getClass().getName()) + "@" + as;
                        }
                        return pre(m) + "expected: <" + es + "> but was: <" + as + ">";
                    }
                    public static <V> V fail() { throw new AssertionError(); }
                    public static <V> V fail(String m) { throw m == null ? new AssertionError() : new AssertionError(m); }
                    public static void assertTrue(boolean c) { assertTrue(c, (String) null); }
                    public static void assertTrue(boolean c, String m) { if (!c) fail(pre(m) + "expected: <true> but was: <false>"); }
                    public static void assertFalse(boolean c) { assertFalse(c, (String) null); }
                    public static void assertFalse(boolean c, String m) { if (c) fail(pre(m) + "expected: <false> but was: <true>"); }
                    public static void assertNull(Object o) { assertNull(o, null); }
                    public static void assertNull(Object o, String m) { if (o != null) fail(format(m, null, o)); }
                    public static void assertNotNull(Object o) { assertNotNull(o, null); }
                    public static void assertNotNull(Object o, String m) { if (o == null) fail(pre(m) + "expected: not <null>"); }
                    public static void assertSame(Object e, Object a) { assertSame(e, a, null); }
                    public static void assertSame(Object e, Object a, String m) { if (e != a) fail(format(m, e, a)); }
                    public static void assertNotSame(Object u, Object a) { assertNotSame(u, a, null); }
                    public static void assertNotSame(Object u, Object a, String m) { if (u == a) fail(pre(m) + "expected: not same but was: <" + a + ">"); }
                    public static void assertNotEquals(Object u, Object a) { assertNotEquals(u, a, null); }
                    public static void assertNotEquals(Object u, Object a, String m) { if (same(u, a)) fail(pre(m) + "expected: not equal but was: <" + a + ">"); }
                    public static void assertEquals(Object e, Object a) { assertEquals(e, a, (String) null); }
                    public static void assertEquals(Object e, Object a, String m) { if (!same(e, a)) fail(format(m, e, a)); }
                    public static void assertEquals(double e, double a, double d) { assertEquals(e, a, d, null); }
                    public static void assertEquals(double e, double a, double d, String m) {
                        if (Double.compare(e, a) != 0 && !(Math.abs(e - a) <= d)) fail(format(m, e, a));
                    }
                    public static void assertArrayEquals(Object[] e, Object[] a) { assertArrayEquals(e, a, null); }
                    public static void assertArrayEquals(Object[] e, Object[] a, String m) {
                        if (!java.util.Arrays.deepEquals(e, a)) fail(format(m, java.util.Arrays.deepToString(e), java.util.Arrays.deepToString(a)));
                    }
                    public static void assertArrayEquals(int[] e, int[] a) { assertArrayEquals(e, a, null); }
                    public static void assertArrayEquals(int[] e, int[] a, String m) {
                        if (!java.util.Arrays.equals(e, a)) fail(format(m, java.util.Arrays.toString(e), java.util.Arrays.toString(a)));
                    }
                    public static void assertArrayEquals(long[] e, long[] a) {
                        if (!java.util.Arrays.equals(e, a)) fail(format(null, java.util.Arrays.toString(e), java.util.Arrays.toString(a)));
                    }
                    public static void assertArrayEquals(char[] e, char[] a) {
                        if (!java.util.Arrays.equals(e, a)) fail(format(null, java.util.Arrays.toString(e), java.util.Arrays.toString(a)));
                    }
                    public static void assertArrayEquals(double[] e, double[] a) {
                        if (!java.util.Arrays.equals(e, a)) fail(format(null, java.util.Arrays.toString(e), java.util.Arrays.toString(a)));
                    }
                    public static <T extends Throwable> T assertThrows(Class<T> type, Executable x) { return assertThrows(type, x, null); }
                    public static <T extends Throwable> T assertThrows(Class<T> type, Executable x, String m) {
                        try {
                            x.execute();
                        } catch (Throwable t) {
                            if (type.isInstance(t)) return type.cast(t);
                            throw new AssertionError(pre(m) + "Unexpected exception type thrown, expected: <" + type.getName()
                                    + "> but was: <" + t.getClass().getName() + ">", t);
                        }
                        throw new AssertionError(pre(m) + "Expected " + type.getName() + " to be thrown, but nothing was thrown.");
                    }
                    public static void assertDoesNotThrow(Executable x) {
                        try {
                            x.execute();
                        } catch (Throwable t) {
                            throw new AssertionError("Unexpected exception thrown: " + t, t);
                        }
                    }
                """);
        // Like JUnit 5: each primitive type with itself, its box, and box with box, so assertEquals(3, list.size())
        // and assertEquals(3, someInteger) both pick an overload instead of being ambiguous.
        String[][] kinds = {{"byte", "Byte"}, {"short", "Short"}, {"char", "Character"}, {"int", "Integer"},
                {"long", "Long"}, {"float", "Float"}, {"double", "Double"}};
        for (String[] k : kinds) {
            String p = k[0], b = k[1];
            for (String[] pair : new String[][]{{p, p}, {p, b}, {b, p}, {b, b}}) {
                sb.append("    public static void assertEquals(").append(pair[0]).append(" e, ").append(pair[1])
                  .append(" a) { assertEquals((Object) e, (Object) a, (String) null); }\n");
                sb.append("    public static void assertEquals(").append(pair[0]).append(" e, ").append(pair[1])
                  .append(" a, String m) { assertEquals((Object) e, (Object) a, m); }\n");
            }
        }
        return sb.append("}\n").toString();
    }
}
