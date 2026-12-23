#include <iostream>
#include <vector>

int find(const std::vector<int> &arr, int target) {
    int n = arr.size();
    for (int i = 0; i < n; i++) {
        if (arr[i] == target) {
            return i;
        }
    }
    return -1;
}

int main() {
    std::vector<int> nums = {38, 27, 43, 3, 9, 82, 10, 19};
    std::cout << "82 found at index " << find(nums, 82) << "\n";
}
