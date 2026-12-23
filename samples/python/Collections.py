from collections import deque

stack = []
stack.append("a")
stack.append("b")
top = stack.pop()

queue = deque()
queue.append("first")
queue.append("second")
served = queue.popleft()

counts = {}
for word in "to be or not to be".split():
    counts[word] = counts.get(word, 0) + 1

letters = set("hello")
point = (3, 4)
print(top, served, counts["to"], len(letters), point)
