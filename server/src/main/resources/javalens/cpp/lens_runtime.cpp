// Compiled into every C++ program JavaLens runs (see cpptrace.py and CppRunner.java).
//  - Sends what the program prints to a file, at once, so each step knows what has been printed so far.
//  - Logs every new and delete, so the tracer knows how long arrays are and which memory was deleted.
//  - When only counting lines (LENS_COUNT), saves the counts and stops after a time limit.
#include <csignal>
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <iostream>
#include <new>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#else
#include <sys/time.h>
#include <unistd.h>
#endif

static_assert(sizeof(void *) == 8, "JavaLens needs a 64-bit C++ compiler");

// The tracer has breakpoints on these two: only what runs between them is shown, when running one test.
extern "C" __attribute__((used, noinline)) void lens_begin() { __asm__ volatile(""); }
extern "C" __attribute__((used, noinline)) void lens_end() { __asm__ volatile(""); }

#ifdef LENS_COUNT
extern "C" void __gcov_dump(void);
static void out_of_time() {
    if (const char *path = std::getenv("LENS_TIMEOUT_FILE")) std::fclose(std::fopen(path, "w"));
    __gcov_dump();
    std::_Exit(0);
}
static void crashed(int) { // the lines counted up to a crash still count
    __gcov_dump();
    std::_Exit(1);
}
#ifdef _WIN32
static DWORD WINAPI wait_for_limit(void *ms) {
    Sleep((DWORD)(size_t)ms);
    out_of_time();
    return 0;
}
#else
static void on_alarm(int) { out_of_time(); }
#endif
#else
static const size_t CAPACITY = 1 << 20;
extern "C" {
// Marked "used": only the debugger reads them.
__attribute__((used)) unsigned long long lens_count = 0;
__attribute__((used)) unsigned long long lens_log[CAPACITY][3];
__attribute__((used)) long long lens_number = 0;
__attribute__((used)) char lens_main[] = "main";
}

static void log(unsigned long long op, void *p, size_t size) {
    if (!p || lens_count >= CAPACITY) return;
    unsigned long long *entry = lens_log[lens_count];
    entry[0] = op, entry[1] = (unsigned long long)(size_t)p, entry[2] = size;
    lens_count++;
}
// Every block starts with a note of its own. Deleted memory isn't handed out again (up to a limit), so an
// address always means the same object, a pointer to a deleted one is never mistaken for a pointer to a new
// one, and deleting twice is noticed.
struct Note {
    unsigned long long state;
    size_t size;
};
static const unsigned long long LIVE = 0x4c454e534c495645, DEAD = 0x4c454e5344454144;
static size_t kept = 0;

static void *get(unsigned long long op, size_t size) {
    Note *note = (Note *)std::malloc(sizeof(Note) + (size ? size : 1));
    if (!note) throw std::bad_alloc();
    note->state = LIVE, note->size = size;
    log(op, note + 1, size);
    return note + 1;
}
static void give_back(void *p) {
    if (!p) return;
    Note *note = (Note *)p - 1;
    if (note->state != LIVE) {
        std::fputs(note->state == DEAD ? "delete was used twice on the same memory\n" : "delete was used on memory that didn't come from new\n", stderr);
        std::abort();
    }
    note->state = DEAD;
    log(0, p, 0);
    kept += note->size;
    if (kept > (size_t)64 << 20) std::free(note);
}
#define OWN __attribute__((weak)) // a program can still define its own
OWN void *operator new(size_t size) { return get(1, size); }
OWN void *operator new[](size_t size) { return get(2, size); }
OWN void operator delete(void *p) noexcept { give_back(p); }
OWN void operator delete[](void *p) noexcept { give_back(p); }
OWN void operator delete(void *p, size_t) noexcept { give_back(p); }
OWN void operator delete[](void *p, size_t) noexcept { give_back(p); }
#endif

// 101: before the program's own global variables are built.
#ifdef __APPLE__ // there, it's the order of the files on the command line that counts
#define FIRST __attribute__((constructor))
#else
#define FIRST __attribute__((constructor(101)))
#endif
FIRST static void lens_start() {
    if (const char *path = std::getenv("LENS_IN")) (void)!std::freopen(path, "r", stdin);
    if (const char *path = std::getenv("LENS_OUT")) {
        (void)!std::freopen(path, "wb", stdout);
#ifdef _WIN32
        _setmode(_fileno(stdout), _O_BINARY);
        _dup2(_fileno(stdout), 2);
        _setmode(2, _O_BINARY);
#else
        dup2(fileno(stdout), 2);
#endif
        std::setvbuf(stdout, nullptr, _IONBF, 0);
        std::setvbuf(stderr, nullptr, _IONBF, 0);
        static std::ios_base::Init streams;
        std::cout << std::unitbuf; // at once, also after sync_with_stdio(false)
    }
#ifdef LENS_COUNT
#ifndef _WIN32
    setpgid(0, 0); // so that everything it starts can be stopped with it
#endif
    const char *limit = std::getenv("LENS_LIMIT_MS");
    long ms = limit ? std::atol(limit) : 4000;
    std::signal(SIGSEGV, crashed), std::signal(SIGABRT, crashed), std::signal(SIGFPE, crashed), std::signal(SIGILL, crashed);
#ifdef _WIN32
    CreateThread(nullptr, 0, wait_for_limit, (void *)(size_t)ms, 0, nullptr);
#else
    signal(SIGALRM, on_alarm);
    itimerval timer = {{0, 0}, {ms / 1000, (int)(ms % 1000) * 1000}};
    setitimer(ITIMER_REAL, &timer, nullptr);
#endif
#endif
}
