# A generator pauses at each yield and carries on where it stopped.
def countdown(n):
    while n > 0:
        yield n
        n -= 1


for number in countdown(3):
    print(number)
