class Node:
    def __init__(self, value):
        self.value = value
        self.next = None


head = None
for i in range(3, 0, -1):
    node = Node(i)
    node.next = head
    head = node

current = head
while current is not None:
    print(current.value)
    current = current.next
