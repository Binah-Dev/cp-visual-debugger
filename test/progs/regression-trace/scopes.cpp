#include <cstdio>

int a[1] = {7};

void child(int value) {
    int a[1] = {value};
    int read = a[0];
    read += 1; // CHECK child
}

void recurse(int depth) {
    int a[1] = {100 + depth};
    int read = a[0];
    if (depth > 0) {
        recurse(depth - 1);
    }
    read += 1; // CHECK recursion-return
}

int main() {
    int setup = 0;
    int global_read = a[0];
    int a[1] = {10};
    int read = a[0];
    child(99);
    read += 1; // CHECK caller-return
    {
        int a[1] = {20};
        int inner = a[0];
        inner += 1; // CHECK inner-scope
    }
    read += 1; // CHECK outer-scope
    child(88);
    read += 1; // CHECK second-call-return
    recurse(2);
    read += 1; // CHECK recursive-caller-return
    std::printf("RESULT global=%d local=%d read=%d\n", ::a[0], a[0], read);
    return global_read == 7 ? 0 : 1;
}
