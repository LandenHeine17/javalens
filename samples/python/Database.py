# Open the "Tables" tab to watch the database change.
import sqlite3

db = sqlite3.connect(":memory:")
db.execute("CREATE TABLE author (id INTEGER PRIMARY KEY, name TEXT)")
db.execute("""CREATE TABLE book (
    id INTEGER PRIMARY KEY,
    title TEXT,
    year INTEGER,
    author_id INTEGER REFERENCES author(id)
)""")

db.execute("INSERT INTO author (name) VALUES (?)", ("Le Guin",))
db.execute("INSERT INTO author (name) VALUES (?)", ("Butler",))
books = [("The Dispossessed", 1974, 1), ("Kindred", 1979, 2), ("Dawn", 1987, 2)]
for book in books:
    db.execute("INSERT INTO book (title, year, author_id) VALUES (?, ?, ?)", book)
db.commit()

db.execute("UPDATE book SET year = 1975 WHERE title = 'Dawn'")
db.rollback()  # undo everything since the last commit

query = """SELECT author.name, COUNT(*)
           FROM author JOIN book ON book.author_id = author.id
           GROUP BY author.name ORDER BY author.name"""
for name, count in db.execute(query):
    print(name, count)
