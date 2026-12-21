// CP-VIZ 面板（Webview 视图）的宿主
import * as crypto from 'crypto';
import * as vscode from 'vscode';

export class PanelProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private queue: unknown[] = [];
  private ready = false;

  constructor(private readonly extUri: vscode.Uri, private readonly onMessage: (msg: any) => void) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.extUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = crypto.randomBytes(16).toString('base64');
    const js = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.js'));
    const css = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css'));
    view.webview.html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${view.webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}">
<title>CP-VIZ</title></head>
<body><div id="app"></div><script nonce="${nonce}" src="${js}"></script></body></html>`;
    view.webview.onDidReceiveMessage(msg => {
      if (msg?.type === 'ready') {
        // 面板（重新）加载：控制器会把完整状态重发一遍，排队的增量消息直接丢弃
        this.ready = true;
        this.queue = [];
      }
      this.onMessage(msg);
    });
    view.onDidDispose(() => { this.view = undefined; this.ready = false; });
  }

  post(msg: unknown): void {
    if (this.view && this.ready) void this.view.webview.postMessage(msg);
    else {
      this.queue.push(msg);
      if (this.queue.length > 200) this.queue.splice(0, this.queue.length - 200);
    }
  }
}
