#include <iostream>
#include <utility>

int main() {
    int nums[] = {5, 2, 9, 1, 6};
    int n = std::size(nums);
    for (int i = 0; i < n - 1; i++) {
        for (int j = 0; j < n - 1 - i; j++) {
            if (nums[j] > nums[j + 1]) {
                std::swap(nums[j], nums[j + 1]);
            }
        }
    }
    for (int x : nums) {
        std::cout << x << " ";
    }
    std::cout << "\n";
}
