// The same recursion as Fibonacci, but each answer is remembered.
// Compare the two "Call tree" tabs.
#include <iostream>
#include <map>

int fib(int n, std::map<int, int> &memo) {
    if (memo.count(n)) {
        return memo[n];
    }
    if (n < 2) {
        return n;
    }
    memo[n] = fib(n - 1, memo) + fib(n - 2, memo);
    return memo[n];
}

int main() {
    std::map<int, int> memo;
    std::cout << "fib(6) = " << fib(6, memo) << "\n";
}
