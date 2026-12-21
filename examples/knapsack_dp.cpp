// CP-VIZ Demo 2: 0/1 Knapsack 2D DP & Bitmask Reconstruction
// Showcases: 2D DP Heatmap + (i, j) Crosshair + Transpose (T) + -∞ sentinels + 0b Binary Bitmask toggle
#include <algorithm>
#include <iostream>
#include <vector>
using namespace std;

const int NEG_INF = -0x3f3f3f3f;

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    int n, W;
    if (!(cin >> n >> W)) return 0;
    vector<int> wt(n + 1, 0), val(n + 1, 0);
    for (int i = 1; i <= n; i++) {
        cin >> wt[i] >> val[i];
    }

    // Exact-weight DP: unreachable states stay -∞ (displayed cleanly in the 2D heatmap)
    vector<vector<int>> dp(n + 1, vector<int>(W + 1, NEG_INF));
    dp[0][0] = 0;

    for (int i = 1; i <= n; i++) {
        for (int j = 0; j <= W; j++) {
            dp[i][j] = dp[i - 1][j];
            if (j >= wt[i] && dp[i - 1][j - wt[i]] != NEG_INF) {
                int cand = dp[i - 1][j - wt[i]] + val[i];
                if (cand > dp[i][j]) {
                    dp[i][j] = cand; // <-- Set breakpoint here to watch 2D Heatmap & (i, j) Crosshair
                }
            }
        }
    }

    int bestW = 0;
    for (int j = 1; j <= W; j++) {
        if (dp[n][j] > dp[n][bestW]) bestW = j;
    }

    int mask = 0;
    int curW = bestW;
    for (int i = n; i >= 1; i--) {
        if (curW >= wt[i] && dp[i - 1][curW - wt[i]] != NEG_INF &&
            dp[i][curW] == dp[i - 1][curW - wt[i]] + val[i]) {
            mask |= (1 << (i - 1)); // <-- Click "0b" on scalar `mask` to inspect chosen items as a bitmask
            curW -= wt[i];
        }
    }

    cout << dp[n][bestW] << ' ' << mask << '\n';
    return 0;
}
