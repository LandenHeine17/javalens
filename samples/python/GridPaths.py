# How many ways from the top left to the bottom right, moving only right or down?
rows = 3
cols = 4
paths = [[0] * cols for _ in range(rows)]
for i in range(rows):
    for j in range(cols):
        if i == 0 or j == 0:
            paths[i][j] = 1
        else:
            paths[i][j] = paths[i - 1][j] + paths[i][j - 1]
print(paths[rows - 1][cols - 1], "paths")
