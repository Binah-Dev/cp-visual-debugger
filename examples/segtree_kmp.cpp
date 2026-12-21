// CP-VIZ Demo 3: 1-Indexed Segment Tree, KMP Prefix Function & Bitset
// Showcases: 1D "树(1-idx)" Binary/SegTree View + String "字符格" View + Compact bitset Strip
#include <bitset>
#include <iostream>
#include <string>
#include <vector>
using namespace std;

int n;
int a[16];
int tr[32];
bitset<32> used;

void build(int p, int l, int r) {
    used.set(p);
    if (l == r) {
        tr[p] = a[l];
        return;
    }
    int mid = (l + r) >> 1;
    build(p << 1, l, mid);
    build(p << 1 | 1, mid + 1, r);
    tr[p] = tr[p << 1] + tr[p << 1 | 1];
}

void update(int p, int l, int r, int pos, int val) {
    used.set(p);
    if (l == r) {
        tr[p] = val;
        return;
    }
    int mid = (l + r) >> 1;
    if (pos <= mid) update(p << 1, l, mid, pos, val);
    else update(p << 1 | 1, mid + 1, r, pos, val);
    tr[p] = tr[p << 1] + tr[p << 1 | 1]; // <-- Set breakpoint here & click "树(1-idx)" on `tr`
}

int query(int p, int l, int r, int ql, int qr) {
    if (ql <= l && r <= qr) return tr[p];
    int mid = (l + r) >> 1;
    int ans = 0;
    if (ql <= mid) ans += query(p << 1, l, mid, ql, qr);
    if (qr > mid) ans += query(p << 1 | 1, mid + 1, r, ql, qr);
    return ans;
}

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    if (!(cin >> n)) return 0;
    for (int i = 1; i <= n; i++) cin >> a[i];

    int pos, val, ql, qr;
    cin >> pos >> val >> ql >> qr;

    string s;
    cin >> s;

    build(1, 1, n);
    used.reset();
    update(1, 1, n, pos, val);
    int rangeSum = query(1, 1, n, ql, qr);

    int len = static_cast<int>(s.size());
    vector<int> pi(len, 0);
    for (int i = 1, j = 0; i < len; i++) {
        while (j > 0 && s[i] != s[j]) j = pi[j - 1];
        if (s[i] == s[j]) j++;
        pi[i] = j; // <-- Set breakpoint here & click "字符格" on `s` to watch i/j pointers
    }

    cout << rangeSum << '\n';
    for (int i = 0; i < len; i++) {
        if (i > 0) cout << ' ';
        cout << pi[i];
    }
    cout << '\n';
    return 0;
}
