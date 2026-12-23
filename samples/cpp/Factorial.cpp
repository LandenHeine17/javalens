#include <iostream>

int factorial(int n) {
    if (n <= 1) {
        return 1;
    }
    return n * factorial(n - 1);
}

int main() {
    int answer = factorial(4);
    std::cout << "4! = " << answer << "\n";
}
