// How many ways from the top left to the bottom right, moving only right or down?
#include <iostream>

int main() {
    const int ROWS = 3, COLS = 4;
    int paths[ROWS][COLS] = {};
    for (int i = 0; i < ROWS; i++) {
        for (int j = 0; j < COLS; j++) {
            if (i == 0 || j == 0) {
                paths[i][j] = 1;
            } else {
                paths[i][j] = paths[i - 1][j] + paths[i][j - 1];
            }
        }
    }
    std::cout << paths[ROWS - 1][COLS - 1] << " paths\n";
}
