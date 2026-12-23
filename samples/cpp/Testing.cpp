// Pick one test next to Run. One of them fails: step through it to find out why.
// (GoogleTest style; Catch2 and doctest tests work too, and none of them has to be installed.)
#include <algorithm>
#include <gtest/gtest.h>
#include <iostream>
#include <vector>

double median(std::vector<int> values) {
    std::sort(values.begin(), values.end());
    int middle = values.size() / 2;
    return values[middle];
}

class MedianTest : public testing::Test {
protected:
    std::vector<int> odd;

    void SetUp() override {
        odd = {5, 1, 3};
    }
};

TEST_F(MedianTest, OddLength) {
    EXPECT_EQ(median(odd), 3);
}

TEST_F(MedianTest, EvenLength) {
    EXPECT_EQ(median({1, 2, 3, 4}), 2.5);
}

TEST_F(MedianTest, LeavesTheVectorAlone) {
    median(odd);
    EXPECT_EQ(odd, (std::vector<int>{5, 1, 3}));
}

int main() {
    std::cout << "median of 5, 1, 3 is " << median({5, 1, 3}) << "\n";
}
