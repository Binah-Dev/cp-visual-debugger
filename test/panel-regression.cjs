// Run: node test/panel-regression.cjs, then open the printed URL in a browser.
// The fixture uses the production panel assets and the CSP from PanelProvider.
const http = require('http');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const provider = fs.readFileSync(path.join(root, 'src/panel.ts'), 'utf8');
const policy = provider.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)[1]
  .replace('${view.webview.cspSource}', "'self'")
  .replace('${view.webview.cspSource}', "'self'")
  .replace('${nonce}', 'panel-test');
const files = {
  '/panel.js': [path.join(root, 'media/panel.js'), 'application/javascript'],
  '/panel.css': [path.join(root, 'media/panel.css'), 'text/css'],
  '/regression.js': [path.join(__dirname, 'panel-regression.js'), 'application/javascript'],
};
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><link rel="stylesheet" href="/panel.css"><link rel="stylesheet" href="/fixture.css"><title>CP-VIZ panel regression</title></head><body><div id="app"></div><script nonce="panel-test">window.__sent=[];window.__cspViolations=[];document.addEventListener('securitypolicyviolation',e=>window.__cspViolations.push({directive:e.violatedDirective,blocked:e.blockedURI}));</script><script nonce="panel-test" src="/panel.js"></script><script nonce="panel-test" src="/regression.js"></script></body></html>`);
    return;
  }
  if (req.url === '/fixture.css') {
    res.setHeader('Content-Type', 'text/css');
    res.end(':root { --vscode-font-family: "Segoe UI", sans-serif; --vscode-font-size: 13px; --vscode-editor-background: #1e1e1e; } body { background: #1e1e1e; }');
    return;
  }
  if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  const file = files[req.url];
  if (!file) { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', file[1]);
  res.end(fs.readFileSync(file[0]));
});
server.listen(Number(process.env.PANEL_TEST_PORT || 18763), '127.0.0.1', () => {
  console.log(`Panel regressions: http://127.0.0.1:${server.address().port}`);
});
