#include <iostream>
#include <stdexcept>
#include <string>

int parseAge(const std::string &text) {
    int age = std::stoi(text);
    if (age < 0) {
        throw std::invalid_argument("age can't be negative");
    }
    return age;
}

void check(const std::string &text) {
    try {
        std::cout << "age " << parseAge(text) << "\n";
    } catch (const std::invalid_argument &error) {
        std::cout << "problem: " << error.what() << "\n";
    }
    std::cout << "checked " << text << "\n";
}

int main() {
    check("42");
    check("abc");
    check("-5");
    std::string word = "hi";
    std::cout << word.at(10); // nothing catches this one
}
