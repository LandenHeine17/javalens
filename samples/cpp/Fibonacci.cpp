// Open the "Call tree" tab to see how often the same call is made again.
#include <iostream>

int fib(int n) {
    if (n < 2) {
        return n;
    }
    return fib(n - 1) + fib(n - 2);
}

int main() {
    std::cout << "fib(4) = " << fib(4) << "\n";
}
