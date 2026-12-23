#include <iostream>
#include <vector>

int search(const std::vector<int> &arr, int target) {
    int lo = 0, hi = arr.size() - 1;
    while (lo <= hi) {
        int mid = lo + (hi - lo) / 2;
        if (arr[mid] == target) {
            return mid;
        }
        if (arr[mid] < target) {
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return -1;
}

int main() {
    std::vector<int> nums = {3, 9, 10, 19, 27, 38, 43, 82};
    std::cout << "found at " << search(nums, 38) << "\n";
}
