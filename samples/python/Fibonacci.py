# Open the "Call tree" tab to see how often the same call is made again.
def fib(n):
    if n < 2:
        return n
    return fib(n - 1) + fib(n - 2)


print("fib(4) =", fib(4))
