# Open the "Growth" tab: JavaLens re-runs this with n = 1..20
# (the @vary comment below) and charts how many lines run.
n = 8  # @vary 1..20
count = 0
for i in range(n):
    for j in range(n):
        count += 1
print(n, "->", count)
