// Open the "Classes" tab: which class each method comes from, and who holds whom.
#include <iostream>
#include <memory>
#include <string>
#include <vector>

class Shape {
public:
    static int count; // one value, shared by the whole class

    explicit Shape(std::string name) : name(name) {
        count++;
    }
    virtual ~Shape() = default;

    virtual double area() const = 0;

    void describe() const {
        std::cout << name << ": " << area() << "\n";
    }

protected:
    std::string name;
};

int Shape::count = 0;

class Rectangle : public Shape {
public:
    Rectangle(double width, double height) : Shape("rectangle"), width(width), height(height) {}

    double area() const override {
        return width * height;
    }

private:
    double width, height;
};

class Square : public Rectangle {
public:
    explicit Square(double side) : Rectangle(side, side) {
        name = "square";
    }
};

class Drawing {
public:
    void add(std::unique_ptr<Shape> shape) {
        shapes.push_back(std::move(shape));
    }

    double total() const {
        double sum = 0;
        for (const auto &shape : shapes) {
            sum += shape->area();
        }
        return sum;
    }

    std::vector<std::unique_ptr<Shape>> shapes;
};

int main() {
    Drawing drawing;
    drawing.add(std::make_unique<Rectangle>(2, 5));
    drawing.add(std::make_unique<Square>(3));
    for (const auto &shape : drawing.shapes) {
        shape->describe();
    }
    std::cout << Shape::count << " shapes, total area " << drawing.total() << "\n";
}
