// A small stand-in for GoogleTest, Catch2 and doctest, so one test can be run and stepped through without
// installing any of them (CppRunner puts it in place of their headers). It covers what course tests use.
#pragma once
#include <cmath>
#include <cstring>
#include <exception>
#include <functional>
#include <iostream>
#include <memory>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

extern "C" void lens_begin(); // the tracer records what happens between these two (see lens_runtime.cpp)
extern "C" void lens_end();

namespace lens {

struct Test {
    std::string name; // "Suite.Name", or the text of a TEST_CASE
    std::function<void()> run;
};
std::vector<Test> &tests();
void failed(const std::string &message); // remembers it and carries on
int run_tests();
inline int add(std::string name, std::function<void()> run) {
    tests().push_back({std::move(name), std::move(run)});
    return 0;
}

struct AssertionFailed { // what a REQUIRE that doesn't hold throws
    std::string message;
};

// ---- showing values

template <class T> std::string show(const T &v) {
    std::ostringstream out;
    out << std::boolalpha;
    if constexpr (std::is_same_v<T, std::string> || std::is_convertible_v<T, const char *>) {
        out << '"' << v << '"';
    } else if constexpr (std::is_same_v<T, std::nullptr_t>) {
        out << "nullptr";
    } else if constexpr (std::is_enum_v<T>) {
        out << static_cast<long long>(v);
    } else if constexpr (requires { out << v; }) {
        out << v;
    } else if constexpr (requires { v.begin() != v.end(); }) {
        out << "{";
        const char *gap = "";
        for (const auto &x : v) out << gap << show(x), gap = ", ";
        out << "}";
    } else {
        out << "(an object)";
    }
    return out.str();
}

// ---- comparing. C strings are compared by their text only where the libraries do (EXPECT_STREQ).

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wsign-compare"
#define LENS_COMPARE(NAME, OP)                                                                      \
    template <class A, class B> std::string NAME(const A &a, const B &b, const char *text) {         \
        if (a OP b) return "";                                                                      \
        return std::string(text) + "\n    left:  " + show(a) + "\n    right: " + show(b);            \
    }
LENS_COMPARE(eq, ==)
LENS_COMPARE(ne, !=)
LENS_COMPARE(lt, <)
LENS_COMPARE(le, <=)
LENS_COMPARE(gt, >)
LENS_COMPARE(ge, >=)
#undef LENS_COMPARE

struct Outcome { // of a whole CHECK(...) expression
    bool ok;
    std::string values;
};
template <class T> struct Left {
    const T &v;
#define LENS_OPERATOR(OP) \
    template <class B> Outcome operator OP(const B &b) const { return {bool(v OP b), show(v) + " " #OP " " + show(b)}; }
    LENS_OPERATOR(==) LENS_OPERATOR(!=) LENS_OPERATOR(<) LENS_OPERATOR(<=) LENS_OPERATOR(>) LENS_OPERATOR(>=)
#undef LENS_OPERATOR
    operator Outcome() const { return {bool(v), show(bool(v))}; }
};
struct Start {
    template <class T> Left<T> operator<=(const T &v) const { return {v}; }
};
#pragma GCC diagnostic pop

inline std::string truth(bool value, bool wanted, const char *text) {
    return value == wanted ? "" : std::string(text) + "\n    is " + (value ? "true" : "false");
}
inline std::string near(double a, double b, double gap, const char *text) {
    return std::fabs(a - b) <= gap ? "" : std::string(text) + "\n    left:  " + show(a) + "\n    right: " + show(b);
}
inline std::string text_equal(const char *a, const char *b, bool wanted, const char *text) {
    bool same = a == b || (a && b && !std::strcmp(a, b));
    return same == wanted ? "" : std::string(text) + "\n    left:  \"" + (a ? a : "") + "\"\n    right: \"" + (b ? b : "") + "\"";
}

struct Message { // what a test adds with <<
    std::ostringstream text;
    template <class T> Message &operator<<(const T &v) {
        text << v;
        return *this;
    }
};
struct Report {
    std::string what;
    void operator=(const Message &m) const { failed(what + (m.text.str().empty() ? "" : "\n    " + m.text.str())); }
};

inline void check(const Outcome &o, bool wanted, bool stop, const char *text) {
    if (o.ok == wanted) return;
    std::string message = std::string(text) + "\n    is " + o.values;
    if (stop) throw AssertionFailed{message};
    failed(message);
}
template <class F> std::string thrown(F &&body, const char *text, const std::function<bool(std::exception_ptr)> &right) {
    try {
        body();
    } catch (...) {
        return right(std::current_exception()) ? "" : std::string(text) + "\n    threw something else";
    }
    return std::string(text) + "\n    threw nothing";
}
template <class E> bool is_a(std::exception_ptr e) {
    try {
        std::rethrow_exception(e);
    } catch (const E &) {
        return true;
    } catch (...) {
        return false;
    }
}
template <class F> std::string quiet(F &&body, const char *text) {
    try {
        body();
        return "";
    } catch (const std::exception &e) {
        return std::string(text) + "\n    threw " + e.what();
    } catch (...) {
        return std::string(text) + "\n    threw something";
    }
}
inline void must(const std::string &problem, bool stop) {
    if (problem.empty()) return;
    if (stop) throw AssertionFailed{problem};
    failed(problem);
}

// ---- sections: the test runs again for each one

struct Section {
    bool entered;
    explicit Section(const std::string &name);
    ~Section();
    explicit operator bool() const { return entered; }
};
} // namespace lens

namespace testing {
struct Test {
    virtual ~Test() {}
    static void SetUpTestSuite() {}
    static void TearDownTestSuite() {}
    virtual void SetUp() {}
    virtual void TearDown() {}
    virtual void TestBody() = 0;
    void lens_run() {
        SetUp();
        TestBody();
        TearDown();
    }
};
inline void InitGoogleTest(int *, char **) {}
inline void InitGoogleTest() {}
} // namespace testing

#define LENS_JOIN2(a, b) a##b
#define LENS_JOIN(a, b) LENS_JOIN2(a, b)
#define LENS_UNIQUE(name) LENS_JOIN(name, __LINE__)

// ---- GoogleTest

#define LENS_GTEST(suite, name, parent)                                                             \
    struct suite##_##name##_Test : parent {                                                         \
        void TestBody() override;                                                                   \
        static void lens_suite(bool start) { start ? SetUpTestSuite() : TearDownTestSuite(); }      \
    };                                                                                              \
    static int lens_added_##suite##_##name = lens::add(#suite "." #name, [] {                       \
        suite##_##name##_Test::lens_suite(true);                                                    \
        auto test = std::make_unique<suite##_##name##_Test>();                                      \
        test->lens_run();                                                                           \
        test.reset();                                                                               \
        suite##_##name##_Test::lens_suite(false);                                                   \
    });                                                                                             \
    void suite##_##name##_Test::TestBody()
#define TEST(suite, name) LENS_GTEST(suite, name, ::testing::Test)
#define TEST_F(fixture, name) LENS_GTEST(fixture, name, fixture)
#define RUN_ALL_TESTS() ::lens::run_tests()

// if/else so that `EXPECT_EQ(a, b) << "why"` and `if (x) EXPECT_EQ(a, b);` both work
#define LENS_EXPECT(problem) \
    if (std::string lens_problem = problem; lens_problem.empty()) {} else ::lens::Report{lens_problem} = ::lens::Message()
#define LENS_ASSERT(problem) \
    if (std::string lens_problem = problem; lens_problem.empty()) {} else return ::lens::Report{lens_problem} = ::lens::Message()
#define EXPECT_EQ(a, b) LENS_EXPECT(::lens::eq(a, b, "EXPECT_EQ(" #a ", " #b ")"))
#define EXPECT_NE(a, b) LENS_EXPECT(::lens::ne(a, b, "EXPECT_NE(" #a ", " #b ")"))
#define EXPECT_LT(a, b) LENS_EXPECT(::lens::lt(a, b, "EXPECT_LT(" #a ", " #b ")"))
#define EXPECT_LE(a, b) LENS_EXPECT(::lens::le(a, b, "EXPECT_LE(" #a ", " #b ")"))
#define EXPECT_GT(a, b) LENS_EXPECT(::lens::gt(a, b, "EXPECT_GT(" #a ", " #b ")"))
#define EXPECT_GE(a, b) LENS_EXPECT(::lens::ge(a, b, "EXPECT_GE(" #a ", " #b ")"))
#define EXPECT_TRUE(x) LENS_EXPECT(::lens::truth(bool(x), true, "EXPECT_TRUE(" #x ")"))
#define EXPECT_FALSE(x) LENS_EXPECT(::lens::truth(bool(x), false, "EXPECT_FALSE(" #x ")"))
#define EXPECT_NEAR(a, b, gap) LENS_EXPECT(::lens::near(a, b, gap, "EXPECT_NEAR(" #a ", " #b ", " #gap ")"))
#define EXPECT_DOUBLE_EQ(a, b) LENS_EXPECT(::lens::near(a, b, 1e-15 * (1 + std::fabs(double(b))), "EXPECT_DOUBLE_EQ(" #a ", " #b ")"))
#define EXPECT_FLOAT_EQ(a, b) LENS_EXPECT(::lens::near(a, b, 5e-7 * (1 + std::fabs(double(b))), "EXPECT_FLOAT_EQ(" #a ", " #b ")"))
#define EXPECT_STREQ(a, b) LENS_EXPECT(::lens::text_equal(a, b, true, "EXPECT_STREQ(" #a ", " #b ")"))
#define EXPECT_STRNE(a, b) LENS_EXPECT(::lens::text_equal(a, b, false, "EXPECT_STRNE(" #a ", " #b ")"))
#define EXPECT_THROW(code, type) LENS_EXPECT(::lens::thrown([&] { code; }, "EXPECT_THROW(" #code ", " #type ")", ::lens::is_a<type>))
#define EXPECT_ANY_THROW(code) LENS_EXPECT(::lens::thrown([&] { code; }, "EXPECT_ANY_THROW(" #code ")", [](std::exception_ptr) { return true; }))
#define EXPECT_NO_THROW(code) LENS_EXPECT(::lens::quiet([&] { code; }, "EXPECT_NO_THROW(" #code ")"))
#define ASSERT_EQ(a, b) LENS_ASSERT(::lens::eq(a, b, "ASSERT_EQ(" #a ", " #b ")"))
#define ASSERT_NE(a, b) LENS_ASSERT(::lens::ne(a, b, "ASSERT_NE(" #a ", " #b ")"))
#define ASSERT_LT(a, b) LENS_ASSERT(::lens::lt(a, b, "ASSERT_LT(" #a ", " #b ")"))
#define ASSERT_LE(a, b) LENS_ASSERT(::lens::le(a, b, "ASSERT_LE(" #a ", " #b ")"))
#define ASSERT_GT(a, b) LENS_ASSERT(::lens::gt(a, b, "ASSERT_GT(" #a ", " #b ")"))
#define ASSERT_GE(a, b) LENS_ASSERT(::lens::ge(a, b, "ASSERT_GE(" #a ", " #b ")"))
#define ASSERT_TRUE(x) LENS_ASSERT(::lens::truth(bool(x), true, "ASSERT_TRUE(" #x ")"))
#define ASSERT_FALSE(x) LENS_ASSERT(::lens::truth(bool(x), false, "ASSERT_FALSE(" #x ")"))
#define ASSERT_NEAR(a, b, gap) LENS_ASSERT(::lens::near(a, b, gap, "ASSERT_NEAR(" #a ", " #b ", " #gap ")"))
#define ASSERT_DOUBLE_EQ(a, b) LENS_ASSERT(::lens::near(a, b, 1e-15 * (1 + std::fabs(double(b))), "ASSERT_DOUBLE_EQ(" #a ", " #b ")"))
#define ASSERT_STREQ(a, b) LENS_ASSERT(::lens::text_equal(a, b, true, "ASSERT_STREQ(" #a ", " #b ")"))
#define ASSERT_THROW(code, type) LENS_ASSERT(::lens::thrown([&] { code; }, "ASSERT_THROW(" #code ", " #type ")", ::lens::is_a<type>))
#define ASSERT_ANY_THROW(code) LENS_ASSERT(::lens::thrown([&] { code; }, "ASSERT_ANY_THROW(" #code ")", [](std::exception_ptr) { return true; }))
#define ASSERT_NO_THROW(code) LENS_ASSERT(::lens::quiet([&] { code; }, "ASSERT_NO_THROW(" #code ")"))
#define FAIL() return ::lens::Report{"FAIL()"} = ::lens::Message()
#define ADD_FAILURE() ::lens::Report{"ADD_FAILURE()"} = ::lens::Message()
#define SUCCEED() ::lens::Message()

// ---- Catch2 and doctest

#define LENS_CASE(name, ...)                                                                        \
    static void LENS_UNIQUE(lens_case_)();                                                          \
    static int LENS_UNIQUE(lens_added_) = lens::add(name, LENS_UNIQUE(lens_case_));                 \
    static void LENS_UNIQUE(lens_case_)()
#define LENS_CASE_METHOD(fixture, name, ...)                                                        \
    namespace {                                                                                     \
    struct LENS_UNIQUE(lens_fixture_) : fixture {                                                   \
        void lens_body();                                                                           \
    };                                                                                              \
    }                                                                                               \
    static int LENS_UNIQUE(lens_added_) = lens::add(name, [] { LENS_UNIQUE(lens_fixture_)().lens_body(); }); \
    void LENS_UNIQUE(lens_fixture_)::lens_body()
#define TEST_CASE(...) LENS_CASE(__VA_ARGS__, 0)
#define TEST_CASE_METHOD(fixture, ...) LENS_CASE_METHOD(fixture, __VA_ARGS__, 0)
#define TEST_CASE_FIXTURE(fixture, ...) LENS_CASE_METHOD(fixture, __VA_ARGS__, 0)
#define SCENARIO(...) LENS_CASE(__VA_ARGS__, 0)
#define SECTION(...) if (::lens::Section LENS_UNIQUE(lens_section_)(__VA_ARGS__); LENS_UNIQUE(lens_section_))
#define SUBCASE(...) SECTION(__VA_ARGS__)
#define GIVEN(text) SECTION(text)
#define WHEN(text) SECTION(text)
#define THEN(text) SECTION(text)

#define CHECK(...) ::lens::check(::lens::Start() <= __VA_ARGS__, true, false, "CHECK(" #__VA_ARGS__ ")")
#define CHECK_FALSE(...) ::lens::check(::lens::Start() <= __VA_ARGS__, false, false, "CHECK_FALSE(" #__VA_ARGS__ ")")
#define REQUIRE(...) ::lens::check(::lens::Start() <= __VA_ARGS__, true, true, "REQUIRE(" #__VA_ARGS__ ")")
#define REQUIRE_FALSE(...) ::lens::check(::lens::Start() <= __VA_ARGS__, false, true, "REQUIRE_FALSE(" #__VA_ARGS__ ")")
#define CHECK_THROWS(code) ::lens::must(::lens::thrown([&] { (void)(code); }, "CHECK_THROWS(" #code ")", [](std::exception_ptr) { return true; }), false)
#define REQUIRE_THROWS(code) ::lens::must(::lens::thrown([&] { (void)(code); }, "REQUIRE_THROWS(" #code ")", [](std::exception_ptr) { return true; }), true)
#define CHECK_THROWS_AS(code, type) ::lens::must(::lens::thrown([&] { (void)(code); }, "CHECK_THROWS_AS(" #code ", " #type ")", ::lens::is_a<type>), false)
#define REQUIRE_THROWS_AS(code, type) ::lens::must(::lens::thrown([&] { (void)(code); }, "REQUIRE_THROWS_AS(" #code ", " #type ")", ::lens::is_a<type>), true)
#define CHECK_NOTHROW(code) ::lens::must(::lens::quiet([&] { (void)(code); }, "CHECK_NOTHROW(" #code ")"), false)
#define REQUIRE_NOTHROW(code) ::lens::must(::lens::quiet([&] { (void)(code); }, "REQUIRE_NOTHROW(" #code ")"), true)
#define CHECK_EQ(a, b) ::lens::must(::lens::eq(a, b, "CHECK_EQ(" #a ", " #b ")"), false)
#define CHECK_NE(a, b) ::lens::must(::lens::ne(a, b, "CHECK_NE(" #a ", " #b ")"), false)
#define REQUIRE_EQ(a, b) ::lens::must(::lens::eq(a, b, "REQUIRE_EQ(" #a ", " #b ")"), true)
#define REQUIRE_NE(a, b) ::lens::must(::lens::ne(a, b, "REQUIRE_NE(" #a ", " #b ")"), true)
#define INFO(...) (void)0
#define CAPTURE(...) (void)0
#define MESSAGE(...) (void)0

namespace lens {
struct Approx { // Catch::Approx and doctest::Approx
    double value, gap = 1.2e-5;
    explicit Approx(double v) : value(v) {}
    Approx &epsilon(double e) { return gap = e, *this; }
    Approx &margin(double m) { return extra = m, *this; }
    double extra = 0;
    bool close(double v) const { return std::fabs(v - value) <= extra + gap * (1 + std::fabs(value)); }
    friend bool operator==(double v, const Approx &a) { return a.close(v); }
    friend bool operator!=(double v, const Approx &a) { return !a.close(v); }
    friend std::ostream &operator<<(std::ostream &out, const Approx &a) { return out << "about " << a.value; }
};
} // namespace lens
namespace Catch {
using lens::Approx;
}
namespace doctest {
using lens::Approx;
}
