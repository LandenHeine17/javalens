#include <iostream>
#include <utility>

void quickSort(int arr[], int lo, int hi) {
    if (lo >= hi) {
        return;
    }
    int pivot = arr[hi];
    int i = lo;
    for (int j = lo; j < hi; j++) {
        if (arr[j] < pivot) {
            std::swap(arr[i], arr[j]);
            i++;
        }
    }
    std::swap(arr[i], arr[hi]);
    quickSort(arr, lo, i - 1);
    quickSort(arr, i + 1, hi);
}

int main() {
    int nums[] = {38, 27, 43, 3, 9, 82, 10, 19};
    quickSort(nums, 0, std::size(nums) - 1);
    for (int x : nums) {
        std::cout << x << " ";
    }
    std::cout << "\n";
}
