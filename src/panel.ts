// CP-VIZ 面板（侧栏 WebviewView + 可选编辑器标签页 WebviewPanel）的宿主
import * as crypto from 'crypto';
import * as vscode from 'vscode';

export type PanelSink = 'view' | 'tab';

export class PanelProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private viewReady = false;
  private tab?: vscode.WebviewPanel;
  private tabReady = false;

  constructor(
    private readonly extUri: vscode.Uri,
    private readonly onMessage: (msg: any, sink?: PanelSink) => void,
  ) {}

  private buildHtml(webview: vscode.Webview): string {
    const media = vscode.Uri.joinPath(this.extUri, 'media');
    const nonce = crypto.randomBytes(16).toString('base64');
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css'));
    return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}">
<title>CP-VIZ</title></head>
<body><div id="app"></div><script nonce="${nonce}" src="${js}"></script></body></html>`;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.viewReady = false;
    const media = vscode.Uri.joinPath(this.extUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.buildHtml(view.webview);
    view.webview.onDidReceiveMessage(msg => {
      if (msg?.type === 'ready') this.viewReady = true;
      this.onMessage(msg, 'view');
    });
    view.onDidDispose(() => { this.view = undefined; this.viewReady = false; });
  }

  openTab(): void {
    if (this.tab) {
      this.tab.reveal(vscode.ViewColumn.Beside, false);
      return;
    }
    const media = vscode.Uri.joinPath(this.extUri, 'media');
    const panel = vscode.window.createWebviewPanel(
      'cpviz.panelTab',
      'CP-VIZ 可视化',
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] },
    );
    panel.iconPath = vscode.Uri.joinPath(this.extUri, 'resources', 'panel.svg');
    this.tab = panel;
    this.tabReady = false;
    panel.webview.html = this.buildHtml(panel.webview);
    panel.webview.onDidReceiveMessage(msg => {
      if (msg?.type === 'ready') this.tabReady = true;
      this.onMessage(msg, 'tab');
    });
    panel.onDidDispose(() => { this.tab = undefined; this.tabReady = false; });
  }

  post(msg: any, target?: PanelSink): void {
    if ((!target || target === 'view') && this.view && this.viewReady) {
      const payload = msg?.type === 'status' ? { ...msg, isTab: false } : msg;
      void this.view.webview.postMessage(payload);
    }
    if ((!target || target === 'tab') && this.tab && this.tabReady) {
      const payload = msg?.type === 'status' ? { ...msg, isTab: true } : msg;
      void this.tab.webview.postMessage(payload);
    }
  }

  dispose(): void {
    this.tab?.dispose();
    this.tab = undefined;
    this.tabReady = false;
  }
}
