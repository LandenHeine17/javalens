def find(arr, target):
    for i in range(len(arr)):
        if arr[i] == target:
            return i
    return -1


nums = [38, 27, 43, 3, 9, 82, 10, 19]
print("82 found at index", find(nums, 82))
