# Open the "Classes" tab: which class each method comes from, and who holds whom.
from abc import ABC, abstractmethod


class Shape(ABC):
    count = 0  # one value, shared by the whole class

    def __init__(self, name):
        self.name = name
        Shape.count += 1

    @abstractmethod
    def area(self):
        ...

    def describe(self):
        return f"{self.name}: {self.area()}"


class Rectangle(Shape):
    def __init__(self, width, height):
        super().__init__("rectangle")
        self.width = width
        self.height = height

    def area(self):
        return self.width * self.height


class Square(Rectangle):
    def __init__(self, side):
        super().__init__(side, side)
        self.name = "square"


class Drawing:
    def __init__(self):
        self.shapes = []

    def add(self, shape):
        self.shapes.append(shape)

    def total(self):
        return sum(shape.area() for shape in self.shapes)


drawing = Drawing()
drawing.add(Rectangle(2, 5))
drawing.add(Square(3))
for shape in drawing.shapes:
    print(shape.describe())
print(Shape.count, "shapes, total area", drawing.total())
