// Open the "Logic" tab: the truth table of each condition, with the row being decided marked.
#include <iostream>
#include <string>

bool leap(int year) {
    return year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
}

std::string canEnter(int age, bool member, bool guest) {
    if (age >= 18 && (member || guest)) {
        return "come in";
    } else if (!(member || guest)) {
        return "members and guests only";
    }
    return "too young";
}

int main() {
    for (int year : {1900, 2000, 2024}) {
        std::cout << year << " " << leap(year) << "\n";
    }
    std::cout << canEnter(20, false, true) << "\n";
    std::cout << canEnter(20, false, false) << "\n";
    std::cout << canEnter(16, true, false) << "\n";
}
