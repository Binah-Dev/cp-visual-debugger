// CP-VIZ Demo 1: Dijkstra Shortest Path
// Showcases: Graph View + Node Overlay (dist/vis) + Min-Heap (小根堆) + u->v edge highlight + ∞ sentinel
#include <array>
#include <cstring>
#include <functional>
#include <iostream>
#include <queue>
#include <utility>
#include <vector>
using namespace std;

const int N = 10;
const int INF = 0x3f3f3f3f;

int n, m, s;
vector<array<int, 2>> g[N];
int dist[N];
int vis[N];

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    if (!(cin >> n >> m >> s)) return 0;
    for (int i = 0; i < m; i++) {
        int u, v, w;
        cin >> u >> v >> w;
        g[u].push_back({v, w});
    }

    memset(dist, 0x3f, sizeof(dist));
    memset(vis, 0, sizeof(vis));

    priority_queue<pair<int, int>, vector<pair<int, int>>, greater<pair<int, int>>> pq;
    dist[s] = 0;
    pq.push({0, s});

    while (!pq.empty()) {
        auto [d, u] = pq.top();
        pq.pop();
        if (vis[u]) continue;
        vis[u] = 1;

        for (auto [v, w] : g[u]) {
            if (dist[u] + w < dist[v]) {
                dist[v] = dist[u] + w; // <-- Set breakpoint here to watch Graph + Node Overlay(dist) + Min-Heap
                pq.push({dist[v], v});
            }
        }
    }

    for (int i = 1; i <= n; i++) {
        if (i > 1) cout << ' ';
        cout << (dist[i] >= INF ? -1 : dist[i]);
    }
    cout << '\n';
    return 0;
}
