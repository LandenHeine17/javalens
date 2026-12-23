// A copy, a reference and a pointer. Watch which of them changes the original.
#include <iostream>
#include <vector>

void byValue(int x) {
    x = 100; // only the copy changes
}

void byReference(int &x) {
    x = 100; // x is another name for the caller's variable
}

void byPointer(int *x) {
    *x = 200; // follow the pointer to the caller's variable
}

int main() {
    int n = 1;
    byValue(n);
    std::cout << n << "\n";
    byReference(n);
    std::cout << n << "\n";
    byPointer(&n);
    std::cout << n << "\n";

    std::vector<int> a = {1, 2, 3};
    std::vector<int> copy = a; // C++ copies the whole vector
    std::vector<int> &same = a;
    same.push_back(4);
    std::cout << a.size() << " " << copy.size() << "\n";

    int nums[] = {10, 20, 30};
    int *p = nums; // an array's name points at its first element
    p++;
    std::cout << *p << "\n";
}
