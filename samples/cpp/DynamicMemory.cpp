// new makes an object on the heap that stays until delete. Watch what happens to each one.
#include <iostream>
#include <memory>

struct Box {
    int value;
    Box(int v) : value(v) {}
    ~Box() {
        std::cout << "box " << value << " is gone\n";
    }
};

void forget() {
    Box *lost = new Box(1);
    std::cout << "made box " << lost->value << "\n";
} // the pointer is gone, the box isn't: a memory leak

int main() {
    Box *mine = new Box(2);
    Box *same = mine; // two pointers, one box
    delete mine;
    mine = nullptr; // same still points at memory that was given back
    std::cout << "same is " << (same == nullptr ? "null" : "dangling") << "\n";

    forget();

    int *scores = new int[4]{90, 75, 60, 85};
    scores[2] = 65;
    delete[] scores; // an array needs delete[]

    // A smart pointer deletes its object by itself.
    std::unique_ptr<Box> owner = std::make_unique<Box>(3);
    std::cout << "owner has box " << owner->value << "\n";
}
