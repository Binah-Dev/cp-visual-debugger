#include <cstdio>

int calls = 0;
int next_index() {
    ++calls;
    return 5;
}
struct Index {
    int operator+(int offset) {
        ++calls;
        return offset + 5;
    }
};
struct Container {
    int data[2] = {};
    int &operator[](int index) {
        ++calls;
        return data[index];
    }
};

int main() {
    int a[12] = {};
    int i = 0;
    int j = 5;
    a[i++] = 7;
    a[i++] = 9;
    a[--j] = 11;
    a[next_index()] = 13;
    Index index;
    a[index + 1] = 17;
    Container box;
    box[0] = 19;
    int indices[1] = {6};
    a[indices[0] + 1] = 23;
    std::printf("RESULT i=%d j=%d calls=%d a=%d,%d,%d,%d,%d,%d box=%d\n",
                i, j, calls, a[0], a[1], a[4], a[5], a[6], a[7], box.data[0]);
    return 0;
}
