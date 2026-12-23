# The same recursion as Fibonacci, but each answer is remembered.
# Compare the two "Call tree" tabs.
def fib(n, memo):
    if n in memo:
        return memo[n]
    if n < 2:
        return n
    memo[n] = fib(n - 1, memo) + fib(n - 2, memo)
    return memo[n]


print("fib(6) =", fib(6, {}))
