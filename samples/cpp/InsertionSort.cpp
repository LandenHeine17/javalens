#include <iostream>
#include <vector>

int main() {
    std::vector<int> nums = {38, 27, 43, 3, 9, 82, 10, 19};
    int n = nums.size();
    for (int i = 1; i < n; i++) {
        int key = nums[i];
        int j = i - 1;
        while (j >= 0 && nums[j] > key) {
            nums[j + 1] = nums[j];
            j--;
        }
        nums[j + 1] = key;
    }
    for (int x : nums) {
        std::cout << x << " ";
    }
    std::cout << "\n";
}
