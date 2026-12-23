#include <iostream>

struct Node {
    int value;
    Node *next;
};

int main() {
    Node *head = nullptr;
    for (int i = 3; i > 0; i--) {
        Node *node = new Node{i, nullptr};
        node->next = head;
        head = node;
    }

    Node *current = head;
    while (current != nullptr) {
        std::cout << current->value << "\n";
        current = current->next;
    }

    while (head != nullptr) { // give every node back
        Node *next = head->next;
        delete head;
        head = next;
    }
}
