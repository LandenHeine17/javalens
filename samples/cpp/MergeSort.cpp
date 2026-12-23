#include <iostream>
#include <vector>

void merge(std::vector<int> &arr, int lo, int mid, int hi) {
    std::vector<int> left(arr.begin() + lo, arr.begin() + mid + 1);
    std::vector<int> right(arr.begin() + mid + 1, arr.begin() + hi + 1);
    int leftSize = left.size(), rightSize = right.size();
    int i = 0, j = 0, k = lo;
    while (i < leftSize && j < rightSize) {
        if (left[i] <= right[j]) {
            arr[k] = left[i];
            i++;
        } else {
            arr[k] = right[j];
            j++;
        }
        k++;
    }
    while (i < leftSize) {
        arr[k] = left[i];
        i++;
        k++;
    }
    while (j < rightSize) {
        arr[k] = right[j];
        j++;
        k++;
    }
}

void mergeSort(std::vector<int> &arr, int lo, int hi) {
    if (lo >= hi) {
        return; // one element: already sorted
    }
    int mid = (lo + hi) / 2;
    mergeSort(arr, lo, mid);
    mergeSort(arr, mid + 1, hi);
    merge(arr, lo, mid, hi);
}

int main() {
    std::vector<int> nums = {38, 27, 43, 3, 9, 82, 10, 19};
    mergeSort(nums, 0, nums.size() - 1);
    for (int x : nums) {
        std::cout << x << " ";
    }
    std::cout << "\n";
}
