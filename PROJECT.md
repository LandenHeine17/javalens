---
status: active
summary: A live Java and Python teaching tool. Type a program and watch it run step by step: call stack, heap objects with reference arrows, and output. Ships as a desktop app and a VS Code extension.
tags: [java, python, teaching, web, vscode]
updated: 2026-12-22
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
- [ ] Try Python in VS Code on a real project, then merge python-support
- [ ] Python in class mode (the sandbox only runs Java)
- [ ] Try it all in VS Code on the RAIK183 sorting lab, then merge project-runs to master
- [ ] Faster steps when the heap is big (hundreds of objects)
- [ ] "Start a quick main" for a class with no main and no tests

## Where I left off
2026-12-22: Added Python and the Classes, Logic and Tables tabs on branch python-support (on top of project-runs). Next: try both branches in VS Code, merge, and decide on a release.
2026-12-04: Built tests and Compare support on branch project-runs (3 commits, tests pass, checked in the browser). Next: try it in VS Code on the sorting lab and merge.
2026-11-30: Released version 1.5.0: Sort & Search chart legend, and each program keeps its own step and view in VS Code. Next: decide what to build after 1.5.0.

## Notes
- Dev: `./start.sh` (Java server on 7070 plus Vite on 5173). Tests: `./gradlew test`. Needs JDK 25 and Node 18+; Python 3.8+ for Python programs.
- Release: push a version tag (`vX.Y.Z`); GitHub Actions builds installers and publishes the extension (needs `VSCE_PAT` and `OVSX_PAT` secrets).
- Agent guide is in AGENTS.md. No new dependencies without asking.
