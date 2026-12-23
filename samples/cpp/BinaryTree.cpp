#include <iostream>

struct Node {
    int value;
    Node *left = nullptr;
    Node *right = nullptr;
    Node(int v) : value(v) {}
};

Node *insert(Node *node, int value) {
    if (node == nullptr) {
        return new Node(value);
    }
    if (value < node->value) {
        node->left = insert(node->left, value);
    } else {
        node->right = insert(node->right, value);
    }
    return node;
}

void inOrder(Node *node) {
    if (node == nullptr) {
        return;
    }
    inOrder(node->left);
    std::cout << node->value << " ";
    inOrder(node->right);
}

// Children first: once a node is deleted, its pointers are gone.
void destroy(Node *node) {
    if (node == nullptr) {
        return;
    }
    destroy(node->left);
    destroy(node->right);
    delete node;
}

int main() {
    Node *root = nullptr;
    for (int value : {50, 30, 70, 20, 40}) {
        root = insert(root, value);
    }
    inOrder(root);
    std::cout << "\n";
    destroy(root);
}
