#include <iostream>
#include <map>
#include <queue>
#include <set>
#include <sstream>
#include <stack>
#include <string>
#include <utility>

int main() {
    std::stack<std::string> stack;
    stack.push("a");
    stack.push("b");
    std::string top = stack.top();
    stack.pop();

    std::queue<std::string> queue;
    queue.push("first");
    queue.push("second");
    std::string served = queue.front();
    queue.pop();

    std::map<std::string, int> counts;
    std::istringstream words("to be or not to be");
    std::string word;
    while (words >> word) {
        counts[word]++;
    }

    std::set<char> letters = {'h', 'e', 'l', 'l', 'o'};
    std::pair<int, int> point = {3, 4};
    std::cout << top << " " << served << " " << counts["to"] << " " << letters.size() << " " << point.first << "\n";
}
