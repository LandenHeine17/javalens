#include <iostream>
#include <utility>

int main() {
    int nums[] = {29, 10, 14, 37, 13};
    int n = std::size(nums);
    for (int i = 0; i < n - 1; i++) {
        int smallest = i;
        for (int j = i + 1; j < n; j++) {
            if (nums[j] < nums[smallest]) {
                smallest = j;
            }
        }
        std::swap(nums[i], nums[smallest]);
    }
    for (int x : nums) {
        std::cout << x << " ";
    }
    std::cout << "\n";
}
