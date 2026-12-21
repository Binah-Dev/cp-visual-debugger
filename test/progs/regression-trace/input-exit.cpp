#include <cstdio>

int main() {
    int n = 0;
    int sum = 0;
    std::scanf("%d", &n);
    for (int i = 0; i < n; ++i) {
        int value = 0;
        std::scanf("%d", &value);
        sum += value;
    }
    std::printf("RESULT sum=%d\n", sum); // CHECK replay-input
    return 2;
}
