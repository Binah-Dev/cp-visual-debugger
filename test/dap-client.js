// 极简 DAP 客户端，用于端到端测试适配器
const { spawn } = require('child_process');
class Client {
  constructor(cmd, args, env) {
    this.p = spawn(cmd, args, { env });
    this.seq = 1; this.buf = Buffer.alloc(0); this.pending = new Map(); this.events = []; this.waiters = [];
    this.p.stdout.on('data', d => this.onData(d));
    this.p.stderr.on('data', d => process.stderr.write('[adapter stderr] ' + d));
  }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const h = this.buf.indexOf('\r\n\r\n'); if (h < 0) return;
      const m = /Content-Length: (\d+)/.exec(this.buf.slice(0, h).toString()); const len = +m[1];
      if (this.buf.length < h + 4 + len) return;
      const msg = JSON.parse(this.buf.slice(h + 4, h + 4 + len).toString('utf8'));
      this.buf = this.buf.slice(h + 4 + len);
      if (msg.type === 'response') { const p = this.pending.get(msg.request_seq); this.pending.delete(msg.request_seq); p && p(msg); }
      else if (msg.type === 'event') {
        if (msg.event === 'output' && process.env.SHOWOUT) process.stdout.write('  [out:' + msg.body.category + '] ' + msg.body.output);
        this.events.push(msg);
        for (const w of [...this.waiters]) if (w.pred(msg)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.res(msg); }
      }
    }
  }
  req(command, args) {
    const seq = this.seq++;
    const s = JSON.stringify({ seq, type: 'request', command, arguments: args });
    this.p.stdin.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`);
    return new Promise(r => this.pending.set(seq, r));
  }
  waitEvent(name, pred = () => true, timeout = 30000) {
    const hit = this.events.find(e => e.event === name && pred(e) && !e._used);
    if (hit) { hit._used = true; return Promise.resolve(hit); }
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout waiting ' + name)), timeout);
      this.waiters.push({ pred: e => e.event === name && pred(e) && !e._used && (e._used = true), res: e => { clearTimeout(t); res(e); } });
    });
  }
}
module.exports = { Client };
