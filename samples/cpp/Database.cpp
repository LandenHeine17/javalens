// Open the "Tables" tab to watch the database change. (Needs the SQLite library: libsqlite3-dev on
// Ubuntu, sqlite-devel on Fedora, already there on macOS.)
#include <iostream>
#include <sqlite3.h>
#include <string>

int printRow(void *, int columns, char **values, char **) {
    for (int i = 0; i < columns; i++) {
        std::cout << values[i] << " ";
    }
    std::cout << "\n";
    return 0;
}

void run(sqlite3 *db, const std::string &sql) {
    char *error = nullptr;
    if (sqlite3_exec(db, sql.c_str(), printRow, nullptr, &error) != SQLITE_OK) {
        std::cout << "problem: " << error << "\n";
        sqlite3_free(error);
    }
}

int main() {
    sqlite3 *db = nullptr;
    sqlite3_open(":memory:", &db);
    run(db, "CREATE TABLE author (id INTEGER PRIMARY KEY, name TEXT)");
    run(db, "CREATE TABLE book (id INTEGER PRIMARY KEY, title TEXT, year INTEGER,"
            " author_id INTEGER REFERENCES author(id))");

    run(db, "INSERT INTO author (name) VALUES ('Le Guin'), ('Butler')");
    run(db, "INSERT INTO book (title, year, author_id) VALUES ('The Dispossessed', 1974, 1)");
    run(db, "INSERT INTO book (title, year, author_id) VALUES ('Kindred', 1979, 2), ('Dawn', 1987, 2)");

    run(db, "BEGIN");
    run(db, "UPDATE book SET year = 1975 WHERE title = 'Dawn'");
    run(db, "ROLLBACK"); // undo everything since BEGIN

    run(db, "SELECT author.name, COUNT(*) FROM author JOIN book ON book.author_id = author.id"
            " GROUP BY author.name ORDER BY author.name");
    sqlite3_close(db);
}
