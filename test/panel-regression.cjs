// Run: node test/panel-regression.cjs (auto headless Edge/Chrome verification)
// Or:  node test/panel-regression.cjs --serve (keep HTTP server open for manual browser inspection)
// The fixture uses the production panel assets and the CSP from PanelProvider.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const provider = fs.readFileSync(path.join(root, 'src/panel.ts'), 'utf8');
const match = provider.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/);
if (!match) throw new Error('Could not find CSP meta tag in src/panel.ts');
const policy = match[1]
  .replace(/\$\{[^}]*cspSource\}/g, "'self'")
  .replace(/\$\{nonce\}/g, 'panel-test');

const files = {
  '/panel.js': [path.join(root, 'media/panel.js'), 'application/javascript; charset=utf-8'],
  '/panel.css': [path.join(root, 'media/panel.css'), 'text/css; charset=utf-8'],
  '/regression.js': [path.join(__dirname, 'panel-regression.js'), 'application/javascript; charset=utf-8'],
};

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><link rel="stylesheet" href="/panel.css"><link rel="stylesheet" href="/fixture.css"><title>CP-VIZ panel regression</title></head><body><div id="app"></div><script nonce="panel-test">window.__sent=[];window.__cspViolations=[];document.addEventListener('securitypolicyviolation',e=>window.__cspViolations.push({directive:e.violatedDirective,blocked:e.blockedURI}));</script><script nonce="panel-test" src="/panel.js"></script><script nonce="panel-test" src="/regression.js"></script></body></html>`);
    return;
  }
  if (req.url === '/fixture.css') {
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
    res.end(':root { --vscode-font-family: "Segoe UI", sans-serif; --vscode-font-size: 13px; --vscode-editor-background: #1e1e1e; --vscode-sideBar-background: #181818; } body { background: #1e1e1e; }');
    return;
  }
  if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  const file = files[req.url];
  if (!file) { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', file[1]);
  res.end(fs.readFileSync(file[0]));
});

function findBrowser() {
  const envBin = process.env.PANEL_TEST_BROWSER;
  if (envBin && fs.existsSync(envBin)) return envBin;
  const cands = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ];
  return cands.find(p => fs.existsSync(p)) || null;
}

const serveOnly = process.argv.includes('--serve');
const port = serveOnly ? Number(process.env.PANEL_TEST_PORT || 18763) : Number(process.env.PANEL_TEST_PORT || 0);

server.listen(port, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  if (serveOnly) {
    console.log(`Panel regressions: ${url}`);
    return;
  }
  const browser = findBrowser();
  if (!browser) {
    console.error('No headless Edge/Chrome binary found. Run with --serve and open ' + url);
    server.close(() => process.exit(1));
    return;
  }
  const child = spawn(browser, [
    '--headless=new',
    ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--virtual-time-budget=10000',
    '--dump-dom',
    url,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let dom = '', errOut = '', settled = false;
  const finish = (code, msg) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close();
    if (msg) console.error(msg);
    process.exit(code);
  };
  const timer = setTimeout(() => {
    try { child.kill(); } catch { /* ignore */ }
    finish(1, 'Headless browser timed out after 30s');
  }, 30000);

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { dom += chunk; });
  child.stderr.on('data', chunk => { errOut += chunk; });
  child.on('error', err => finish(1, 'Failed to launch headless browser: ' + err.message));
  child.on('close', () => {
    const m = dom.match(/<pre id="__panel_result"[^>]*>([\s\S]*?)<\/pre>/);
    if (!m) {
      console.error('Headless browser did not produce #__panel_result.');
      console.error('stderr:', errOut.slice(0, 1000));
      console.error('dom snippet:', dom.slice(0, 1000));
      finish(1);
      return;
    }
    const raw = m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    const res = JSON.parse(raw);
    const passed = res.checks.filter(c => c.passed).length;
    console.log(`Panel regressions (${path.basename(browser)}): ${passed}/${res.checks.length} checks passed, ${res.cspViolations.length} CSP violations`);
    if (!res.passed || res.cspViolations.length) {
      for (const c of res.checks) if (!c.passed) console.error('  FAIL:', c.name);
      if (res.error) console.error('  ERROR:', res.error);
      if (res.cspViolations.length) console.error('  CSP:', JSON.stringify(res.cspViolations));
      finish(1);
      return;
    }
    finish(0);
  });
});
