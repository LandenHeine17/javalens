package javalens;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * A C++ program's classes as written in the source: parents, fields and methods (the Classes tab), in the same
 * JSON as {@link ClassOutline}. It reads the source without a real parser, which is enough for class bodies; the
 * program has already compiled, so what it reads is valid C++.
 */
final class CppOutline {
    private CppOutline() {}

    private static final Pattern CLASS = Pattern.compile(
            "\\b(enum\\s+class|enum\\s+struct|enum|class|struct)\\s+(?:alignas\\s*\\([^)]*\\)\\s*|\\[\\[.*?]]\\s*)*(\\w+)\\s*(?:<[^{};]*?>\\s*)?(?:final\\s*)?(?::(?!:)([^{};]*))?\\{");
    private static final Pattern NOISE = Pattern.compile(
            "/\\*.*?\\*/|//[^\\n]*|R\"(\\w*)\\(.*?\\)\\1\"|\"(?:\\\\.|[^\"\\\\\\n])*\"|(?<![0-9a-fA-F])'(?:\\\\.|[^'\\\\\\n])+'|(?m:^[ \\t]*#(?:[^\\n]*\\\\\\n)*[^\\n]*)", Pattern.DOTALL);

    static String json(Map<String, String> files, String main) {
        List<String> out = new ArrayList<>();
        for (var e : files.entrySet()) {
            if (e.getKey().matches("(?i).*\\.(cpp|cc|cxx|c\\+\\+|h|hpp|hh|hxx|h\\+\\+|inl|ipp|tpp)")) {
                try {
                    String code = blank(e.getValue());
                    find(code, 0, code.length(), e.getKey().equals(main) ? null : e.getKey(), null, out);
                } catch (RuntimeException ex) {
                    ex.printStackTrace(); // the trace is still good without it
                }
            }
        }
        return "[" + String.join(",", out) + "]";
    }

    /** Comments, strings and # lines blanked out, everything else where it was. */
    static String blank(String code) {
        return NOISE.matcher(code).replaceAll(m -> m.group().replaceAll("[^\\n]", " "));
    }

    private static void find(String code, int from, int to, String file, String owner, List<String> out) {
        Matcher m = CLASS.matcher(code).region(from, to);
        int at = from;
        while (at < to && m.find(at)) {
            if (m.end() > to) return;
            int close = closing(code, m.end() - 1);
            // "template <class T>" isn't a class, and neither is a variable's "struct Point p{1, 2}"
            if (close > to) return;
            out.add(describe(code, m, close, file, owner, out));
            at = close;
        }
    }

    /** The index just after the bracket that closes the one at `open`. */
    private static int closing(String code, int open) {
        char a = code.charAt(open), b = a == '{' ? '}' : a == '(' ? ')' : ']';
        int depth = 0;
        for (int i = open; i < code.length(); i++) {
            if (code.charAt(i) == a) depth++;
            else if (code.charAt(i) == b && --depth == 0) return i + 1;
        }
        return code.length();
    }

    private static String describe(String code, Matcher m, int close, String file, String owner, List<String> out) {
        String kind = m.group(1).startsWith("enum") ? "enum" : "class", name = m.group(2);
        List<String> bases = new ArrayList<>();
        if (m.group(3) != null && !kind.equals("enum")) {
            for (String b : split(m.group(3))) {
                bases.add(Json.str(b.replaceAll("\\b(public|protected|private|virtual)\\b", "").replaceAll("<.*", "").replaceAll(".*::", "").strip()));
            }
        }
        Map<String, String> fields = new LinkedHashMap<>();
        List<String> methods = new ArrayList<>(), inside = new ArrayList<>();
        boolean isAbstract = false;
        if (kind.equals("enum")) {
            for (String v : split(code.substring(m.end(), close - 1))) {
                String constant = v.replaceFirst("=.*", "").strip();
                if (!constant.isEmpty()) fields.put(constant, "{\"name\":" + Json.str(constant) + ",\"static\":true}");
            }
        } else {
            for (int at = m.end(); at < close - 1; ) {
                int end = member(code, at, close - 1);
                String text = code.substring(at, end);
                String label = text.replaceFirst("^\\s*(?:(?:public|protected|private)\\s*:\\s*)+", "");
                int start = at + text.length() - label.length();
                start += label.length() - label.stripLeading().length();
                Matcher nested = CLASS.matcher(code).region(start, end);
                String plain = label.strip();
                at = Math.max(end, at + 1);
                if (nested.lookingAt() || plain.startsWith("template") && nested.reset().region(start, end).find() && !code.substring(start, nested.start()).contains("(")) {
                    find(code, start, end, file, name, inside);
                    int after = closing(code, nested.end() - 1);
                    if (after < end && !plain.startsWith("template")) fields(nested.group(2) + " " + code.substring(after, end), fields); // enum Kind { A, B } kind;
                    continue;
                }
                if (plain.isEmpty() || plain.matches("(?s)(using|typedef|friend|static_assert|class|struct|union)\\b.*")) continue;
                plain = plain.replaceFirst("(?s)^template\\s*<[^()]*?>\\s*(?=\\w)", "").replaceAll("\\[\\[.*?]]", "").strip();
                String method = method(plain, name, line(code, start));
                if (method != null) {
                    methods.add(method);
                    isAbstract |= method.contains("\"abstract\":true");
                } else {
                    fields(plain, fields);
                }
            }
        }
        out.addAll(inside);
        return "{\"cls\":" + Json.str(name) + ",\"kind\":\"" + (isAbstract ? "abstract" : kind) + "\",\"bases\":[" + String.join(",", bases)
                + "],\"line\":" + line(code, m.start()) + ",\"fields\":[" + String.join(",", fields.values()) + "],\"methods\":[" + String.join(",", methods) + "]"
                + (owner != null ? ",\"owner\":" + Json.str(owner) : "") + (file != null ? ",\"file\":" + Json.str(file) : "") + "}";
    }

    /** Where the class member that starts at `at` ends: after its ; or its body. */
    private static int member(String code, int at, int limit) {
        boolean params = false; // ( ) seen: a { is then a body, not the start of a value
        for (int i = at; i < limit; i++) {
            char c = code.charAt(i);
            if (c == ';') return i + 1;
            if (c == '(' || c == '[') {
                params |= c == '(';
                i = closing(code, i) - 1;
            } else if (c == '{') {
                i = closing(code, i) - 1;
                int next = i + 1;
                while (next < limit && Character.isWhitespace(code.charAt(next))) next++;
                // "Node() : next{nullptr} {": the body is still to come
                if (next < limit && (code.charAt(next) == '{' || code.charAt(next) == ',')) continue;
                if (next < limit && code.charAt(next) == ';') return next + 1;
                if (params) return i + 1;
            }
        }
        return limit;
    }

    private static final Pattern METHOD = Pattern.compile(
            "(?s)((?:\\boperator\\s*(?:\\(\\s*\\)|[^\\s(]+(?:\\s+\\w+)?))|~\\s*\\w+|\\b\\w+)\\s*\\(");

    private static String method(String text, String cls, int line) {
        Matcher m = METHOD.matcher(text);
        String before = null;
        while (before == null || before.chars().filter(c -> c == '<').count() > before.chars().filter(c -> c == '>').count()) { // not the void( of function<void(int)>
            if (!m.find()) return null;
            before = text.substring(0, m.start());
        }
        String rest = text.substring(m.end());
        if (before.contains("=") || before.contains("{") || rest.stripLeading().startsWith("*")) return null;
        String name = m.group(1).replaceAll("\\s+", "");
        if (before.isBlank() && !name.equals(cls) && !name.startsWith("~") && !name.startsWith("operator")) return null; // a macro
        int close = closing("(" + rest, 0) - 1;
        String inside = rest.substring(0, Math.max(0, close - 1)), after = rest.substring(Math.min(close, rest.length()));
        if (after.matches("(?s)\\s*=\\s*delete.*")) return null; // says there is none
        List<String> params = new ArrayList<>();
        for (String p : split(inside)) {
            String param = p.replaceFirst("(?s)=.*", "").replaceAll("\\s+", " ").replaceAll("\\s*([*&]+)\\s*", "$1 ").replaceAll("\\bstd::", "").strip();
            if (!param.isEmpty() && !param.equals("void")) params.add(Json.str(param));
        }
        return "{\"name\":" + Json.str(name) + ",\"params\":[" + String.join(",", params) + "],\"line\":" + line
                + (before.matches("(?s).*\\bstatic\\b.*") ? ",\"static\":true" : "")
                + (after.matches("(?s)[^{;]*=\\s*0\\s*;?\\s*") ? ",\"abstract\":true" : "") + "}";
    }

    /** "static int made, *p = nullptr;" adds made and p. */
    private static void fields(String text, Map<String, String> out) {
        boolean shared = text.matches("(?s).*\\bstatic\\b.*");
        String type = null;
        for (String part : split(text.replaceFirst(";\\s*$", ""))) {
            String decl = part.replaceFirst("(?s)(?<![=<>!])=(?!=).*", "").replaceFirst("(?s)\\{.*", "").replaceFirst("(?s)(?<!:):(?!:).*", "").strip();
            Matcher pointer = Pattern.compile("(?s)(.*)\\(\\s*\\*\\s*(\\w+)\\s*\\)\\s*\\((.*)\\)").matcher(decl);
            String name, own;
            if (pointer.matches()) { // int (*compare)(int, int)
                name = pointer.group(2);
                own = "function";
            } else {
                Matcher m = Pattern.compile("(?s)(.*?)([*&\\s]*)\\b(\\w+)\\s*((?:\\[[^]]*]\\s*)*)$").matcher(decl);
                if (!m.matches()) continue;
                name = m.group(3);
                if (type == null) {
                    type = m.group(1).replaceAll("\\b(static|inline|constexpr|const|mutable|volatile)\\b\\s*|\\bstd::", "")
                            .replaceAll("\\s+", " ").strip();
                    if (type.isEmpty()) return;
                }
                own = type + m.group(2).replaceAll("\\s", "") + "[]".repeat(m.group(4).isBlank() ? 0 : m.group(4).split("\\[").length - 1);
            }
            out.put(name, "{\"name\":" + Json.str(name) + ",\"type\":" + Json.str(own) + (shared ? ",\"static\":true" : "") + "}");
        }
    }

    /** Splits at the commas that aren't inside brackets. */
    private static List<String> split(String text) {
        List<String> out = new ArrayList<>();
        int depth = 0, start = 0;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if ("<([{".indexOf(c) >= 0) depth++;
            else if (">)]}".indexOf(c) >= 0) depth--;
            else if (c == ',' && depth == 0) {
                out.add(text.substring(start, i));
                start = i + 1;
            }
        }
        if (!text.substring(start).isBlank()) out.add(text.substring(start));
        return out;
    }

    private static int line(String code, int at) {
        return 1 + (int) code.substring(0, at).chars().filter(c -> c == '\n').count();
    }
}
