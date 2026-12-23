// Runs the test asked for in LENS_TEST (all of them without it): the other half of lens_test.h.
#include "lens_test.h"

#include <cstdlib>

namespace lens {
std::vector<Test> &tests() {
    static std::vector<Test> all;
    return all;
}

static std::vector<std::string> problems;
void failed(const std::string &message) { problems.push_back(message); }

// Sections: each time round, the test goes into at most one section at each depth that isn't finished yet.
static std::set<std::string> finished;
static std::vector<std::string> path;
static size_t deepest; // how deep this round has gone, so that a second section waits for the next round
static bool more;      // a section was left for later

static std::string here() {
    std::string out;
    for (const std::string &p : path) out += "/" + p;
    return out;
}
Section::Section(const std::string &name) : entered(false) {
    path.push_back(name);
    if (finished.count(here())) {
        path.pop_back();
    } else if (deepest >= path.size()) {
        more = true;
        path.pop_back();
    } else {
        entered = true;
        deepest = path.size();
    }
}
Section::~Section() {
    if (!entered) return;
    if (!more) finished.insert(here());
    path.pop_back();
}

static void run(const Test &t) {
    finished.clear();
    do {
        path.clear();
        deepest = 0;
        more = false;
        t.run();
    } while (more);
}

int run_tests() {
    const char *wanted = std::getenv("LENS_TEST");
    bool found = false, good = true;
    for (const Test &t : tests()) {
        if (wanted && t.name != wanted) continue;
        found = true;
        problems.clear();
        lens_begin();
        try {
            run(t);
        } catch (const AssertionFailed &e) {
            failed(e.message);
        } catch (const std::exception &e) {
            failed(std::string("an exception wasn't caught: ") + e.what());
        } catch (...) {
            failed("an exception wasn't caught");
        }
        lens_end();
        std::cout << (problems.empty() ? "Test passed: " : "Test failed: ") << t.name << std::endl;
        for (const std::string &p : problems) std::cout << "  " << p << std::endl;
        good = good && problems.empty();
    }
    if (!found) std::cout << "There is no test called " << (wanted ? wanted : "(any)") << std::endl;
    return good && found ? 0 : 1;
}
} // namespace lens

#ifdef LENS_TEST_MAIN
int main() { return lens::run_tests(); }
#endif
