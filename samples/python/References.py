# Two names can point at the same list. Follow the arrows in the Memory tab.
a = [1, 2, 3]
b = a          # the same list
c = list(a)    # a copy
b.append(4)
print(a, c)
print(a is b, a is c, a == c)

# A classic surprise: * repeats the reference to one row, not the row.
grid = [[0] * 3] * 2
grid[0][0] = 9
print(grid)

fixed = [[0] * 3 for _ in range(2)]
fixed[0][0] = 9
print(fixed)


# Another one: a default value is made once and shared by every call.
def add(item, items=[]):
    items.append(item)
    return items


add("x")
print(add("y"))
