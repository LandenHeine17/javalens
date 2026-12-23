# JavaLens for VS Code

See your Java or Python program run, step by step, right beside your code.

Open a `.java` or `.py` file and click the **eye** button in the editor's title bar (or run **JavaLens: Visualize** from the Command Palette). A panel opens beside the editor with:

- **Memory**: the call stack and the objects on the heap, with arrows for references.
- **Classes**: your classes, what each one extends and holds, and where the running method comes from.
- **Logic**: the truth table of any condition in your program, with the row it's on marked.
- **Tables** (Python): the tables of a SQLite database as the program changes them.
- **Memory map** (Java): every variable, field and object with its (simulated) address, size and type; `static`, `final` and the string pool.
- **Memory layout** (Java): the whole memory drawn as one rectangle: code, static data and the heap at the top, the stack at the bottom, growing toward each other. *Fit to screen* shows it all without scrolling.
- **Sort & Search**: the array being sorted or searched as bars, with comparisons, swaps, recursion ranges, live counters and a race between two algorithms.
- **Call tree** and **Growth (Big-O)**.

The line being shown is highlighted in your editor, and the visualization re-runs as you type. Compile errors are underlined.

## Projects with several files

Classes in other files and packages just work. JavaLens finds your source folder from the `package` line (for `src/edu/unl/raikes/memory/Application.java` that's `src/`) and compiles the files your program uses, including unsaved edits. When a step goes into another file, that file opens with the line highlighted, like a debugger. Opening a file without `main` (a model class, say) keeps visualizing your program; opening another file with `main` switches to it.

## Python

Python programs run with, in this order: the `javalens.pythonPath` setting, the interpreter picked in the Python extension, the project's `.venv`, or `python3` on your PATH (3.8 or newer). Imports between your files work, and `unittest` and pytest-style tests can be picked next to Run.

## Requirements

A **JDK 25** or newer (a JRE is not enough), for Python programs too: JavaLens itself runs on Java. JavaLens looks for it in this order:

1. the `javalens.javaHome` setting
2. `JAVA_HOME`
3. the Java extension's `java.jdt.ls.java.home` setting
4. `java` on your PATH

No JDK? Get one from [Adoptium](https://adoptium.net/temurin/releases/?version=25).

## Settings

| Setting | What it does |
|---|---|
| `javalens.javaHome` | Folder of the JDK to use, e.g. `/usr/lib/jvm/java-25-openjdk` |
| `javalens.pythonPath` | Full path of the Python that runs Python programs |
| `javalens.showCompileErrors` | Underline compile errors JavaLens finds (default: on) |

If something goes wrong, the **JavaLens** output channel (View → Output) shows what happened.
