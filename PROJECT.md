---
status: active
summary: A live Java, Python and C++ teaching tool. Type a program and watch it run step by step: call stack, heap objects with reference arrows, and output. Ships as a desktop app and a VS Code extension.
tags: [java, python, cpp, teaching, web, vscode]
updated: 2026-12-23
---

## Roadmap
- [x] Desktop installers and portable builds for Windows, macOS and Linux
- [x] VS Code extension, published to the Marketplace and Open VSX
- [x] Class mode: serve JavaLens to a class from a laptop through a tunnel
- [x] Resizable panels, slim header bar, per-program step and view in VS Code (v1.4.1 to 1.5.0)
- [x] Run real class projects in VS Code: lib/ jars, test/ folder, data files in the project folder
- [x] Run one JUnit test from a picker next to Run (built-in JUnit stand-in, setup not recorded)
- [x] Compare tab: every compare/compareTo call, step through any one
- [x] Python support in the same extension: tracing, tests, projects, 22 examples
- [x] Topic views for any program: Classes, Logic (truth tables), Tables (SQLite)
- [x] C++ support with the same views: tracing through gdb or lldb, tests, projects, 22 examples (v1.6.0)
- [ ] Python and C++ in class mode (the sandbox only runs Java)
- [ ] Faster steps when the heap is big (hundreds of objects)
- [ ] "Start a quick main" for a class with no main and no tests

## Where I left off
2026-12-23: Added C++ and released 1.6.0 with Python, C++, the topic tabs, JUnit tests and Compare. Next: use it in class and see what's missing.
2026-12-22: Added Python and the Classes, Logic and Tables tabs.
2026-12-04: Built the JUnit test picker and the Compare tab.

## Notes
- Dev: `./start.sh` (Java server on 7070 plus Vite on 5173). Tests: `./gradlew test`. Needs JDK 25 and Node 22.18+; Python 3.8+ for Python programs, g++ and gdb (or clang++ and lldb) for C++.
- Release: push a version tag (`vX.Y.Z`); GitHub Actions builds installers and publishes the extension (needs `VSCE_PAT` and `OVSX_PAT` secrets).
- Agent guide is in AGENTS.md. No new dependencies without asking.
