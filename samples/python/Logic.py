# Open the "Logic" tab: the truth table of each condition, with the row being decided marked.
def leap(year):
    return year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)


def can_enter(age, member, guest):
    if age >= 18 and (member or guest):
        return "come in"
    elif not (member or guest):
        return "members and guests only"
    return "too young"


for year in [1900, 2000, 2024]:
    print(year, leap(year))
print(can_enter(20, False, True))
print(can_enter(20, False, False))
print(can_enter(16, True, False))
