#include <cstdio>
#include <vector>
#include <string>
#include <climits>

int main() {
    int setup = 0;
    int total = 0;
    for (int iteration = 0; iteration < 2; ++iteration) {
        int a[2] = {iteration * 10, iteration * 10 + 1};
        int observed = a[iteration];
        total += observed; // CHECK loop-lifetime
    }
    std::vector<int> values = {4, 5, 6};
    int observed = values[2];
    values.resize(1);
    total += observed; // CHECK vector-shrink
    observed = values[0];
    values.clear();
    total += observed; // CHECK vector-clear
    values.resize(3, 99);
    total += 1; // CHECK vector-regrow
    std::vector<std::vector<int>> grid = {{8, 9}};
    observed = grid[0][1];
    grid[0].clear();
    total += 1; // CHECK nested-clear
    std::string text = "ab";
    char character = text[1];
    text.clear();
    total += 1; // CHECK string-clear
    {
        long long big = 9007199254740993LL;
        long long smaller = 9007199254740992LL;
        long long negative = -9007199254740993LL;
        long long maximum = LLONG_MAX;
        long long minimum = LLONG_MIN;
        long long limits[2] = {LLONG_MIN, LLONG_MAX};
        long long sampled_limit = limits[0];
        sampled_limit = limits[1];
        int positive = 5;
        int small_negative = -7;
        total += 1; // CHECK wide-comparison
        std::printf("RESULT total=%d big=%lld smaller=%lld\n", total, big, smaller);
    }
    return setup;
}
