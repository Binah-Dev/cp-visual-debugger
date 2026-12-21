// CP-VIZ Demo 4: DSU Connectivity & Trace Timeline Bug-Hunt
// Showcases: Execution Trace Timeline v2 (● 录制轨迹), Single-line loop & function tracing,
//            goto / changes / watch queries, and fast ignore_count Replay (重放到此步)
#include <iostream>
#include <utility>
#include <vector>
using namespace std;

const int N = 16;

int fa[N];
int sz[N];
int comp = 0;

// Single-line recursive function: fully traced (arg `x` & `fa[x]`) in CP-VIZ v0.2.0
int find(int x) { return fa[x] == x ? x : fa[x] = find(fa[x]); }

bool unite(int u, int v) {
    int ru = find(u);
    int rv = find(v);
    if (ru == rv) return false;
    if (sz[ru] < sz[rv]) swap(ru, rv);
    fa[rv] = ru;
    sz[ru] += sz[rv];
    comp--;
    return true;
}

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    int n, m;
    if (!(cin >> n >> m)) return 0;

    // Single-line init loops: every iteration is recorded in v0.2.0
    for (int i = 1; i <= n; i++) fa[i] = i;
    for (int i = 1; i <= n; i++) sz[i] = 1;
    comp = n;

    vector<int> history;
    for (int step = 1; step <= m; step++) {
        int u, v;
        cin >> u >> v;
        bool merged = unite(u, v);
        history.push_back(comp); // <-- Click "● 录制轨迹" then try `watch comp`, `goto comp == 2`, `changes fa[4]`
        if (merged && comp == 1) {
            break;
        }
    }

    cout << comp << '\n';
    for (int i = 1; i <= n; i++) {
        if (i > 1) cout << ' ';
        cout << find(i);
    }
    cout << '\n';
    return 0;
}
