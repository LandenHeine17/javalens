def parse_age(text):
    age = int(text)
    if age < 0:
        raise ValueError("age can't be negative")
    return age


def check(text):
    try:
        print("age", parse_age(text))
    except ValueError as error:
        print("problem:", error)
    finally:
        print("checked", text)


check("42")
check("abc")
check("-5")
print(10 / 0)
