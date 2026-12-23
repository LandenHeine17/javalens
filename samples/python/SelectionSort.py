nums = [29, 10, 14, 37, 13]
for i in range(len(nums) - 1):
    smallest = i
    for j in range(i + 1, len(nums)):
        if nums[j] < nums[smallest]:
            smallest = j
    nums[i], nums[smallest] = nums[smallest], nums[i]
print(nums)
