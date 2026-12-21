// Loaded by the real VS Code extension test host, including when testing an unpacked VSIX.
const vscode = require('vscode');
const fs = require('fs'), path = require('path'), assert = require('assert/strict');
exports.run = async () => {
  const root = process.env.CPVIZ_NATIVE_DIR;
  const evidence = {checks:[], events:[], stackErrors:[], extension:null};
  const disposables = [];
  const events = [], sessions = [];
  const waitFor = (fn, label, timeout=30000) => new Promise((resolve,reject) => {
    const begin=Date.now();
    const timer=setInterval(()=>{
      try { const found=fn(); if(found){clearInterval(timer);resolve(found);} else if(Date.now()-begin>timeout){clearInterval(timer);reject(new Error('Timed out: '+label));} }
      catch(e){clearInterval(timer);reject(e);}
    },50);
  });
  const mark = text => {evidence.checks.push(text);console.log('PASS native:',text);};
  try {
    const ext=vscode.extensions.getExtension('cpviz-dev.cp-visual-debugger');
    assert(ext,'extension must be discovered by the real VS Code host');
    await ext.activate();
    evidence.extension={version:ext.packageJSON.version,path:ext.extensionPath};
    assert.equal(ext.packageJSON.version,require('../package.json').version);
    mark('VS Code activated extension version '+ext.packageJSON.version);
    const config=vscode.workspace.getConfiguration('cpviz');
    for(const [k,v] of Object.entries({'compiler.path':process.env.CPVIZ_NATIVE_COMPILER||'g++','gdb.path':process.env.CPVIZ_NATIVE_GDB||'gdb','build.dir':path.join(root,'build'),'view.defaultCount':3,'trace.maxSeconds':20,'debug.stopAtEntry':false})) {
      await config.update(k,v,vscode.ConfigurationTarget.Global);
    }
    disposables.push(vscode.debug.onDidStartDebugSession(s=>{if(s.type==='cpviz')sessions.push(s);}));
    disposables.push(vscode.debug.registerDebugAdapterTrackerFactory('cpviz', {
      createDebugAdapterTracker: () => ({onDidSendMessage: message => {
        if(message.type==='event'&&message.event==='output'&&String(message.body?.output).includes('读取调用栈失败')) evidence.stackErrors.push(message.body.output);
      }})
    }));
    disposables.push(vscode.debug.onDidReceiveDebugSessionCustomEvent(e=>{if(e.session.type==='cpviz'){events.push(e);evidence.events.push({session:e.session.id,event:e.event,body:e.body});}}));
    const sourceFile=path.join(root,'main.cpp'), inputFile=path.join(root,'main.in');
    const source=['#include <cstdio>','#include <vector>','int value = 10;','std::vector<int> globalItems{1,2,3,4,5,6,7,8};',
      'int main() {','    int value = 20;','    std::vector<int> localItems{9,8,7};','    int a[8] = {};','    int i = 0;','    int sample = 0;',
      '    scanf("%d", &sample);','    a[i++] = 7;','    a[i++] = 9;','    printf("RESULT %d %d %d %d\\n", i, a[0], a[1], sample);','    return 0;','}',''].join('\n');
    fs.writeFileSync(sourceFile,source);fs.writeFileSync(inputFile,'42\n');
    const doc=await vscode.workspace.openTextDocument(sourceFile);
    await vscode.window.showTextDocument(doc,{preview:false});
    const line=source.split('\n').findIndex(l=>l.includes('printf'));
    const breakpoint=new vscode.SourceBreakpoint(new vscode.Location(doc.uri,new vscode.Position(line,0)));
    vscode.debug.addBreakpoints([breakpoint]);
    await vscode.commands.executeCommand('cpviz.debug');
    const first=await waitFor(()=>sessions[0],'first debug session');
    await waitFor(()=>events.find(e=>e.session===first&&e.event==='cpviz/stopped'),'source breakpoint');
    const panel=await first.customRequest('cpviz/panel',{count:3});
    assert(panel.vars.some(v=>v.scope==='global'&&v.name==='value'&&v.value==='10'));
    assert(panel.vars.some(v=>v.scope==='local'&&v.name==='value'&&v.value==='20'));
    assert(panel.vars.some(v=>v.scope==='global'&&v.name==='globalItems'&&v.size===8));
    assert(panel.vars.some(v=>v.scope==='local'&&v.name==='localItems'&&v.size===3));
    mark('F5 command compiles, stops at source breakpoint and exposes scoped scalar/STL variables');
    const threads=await first.customRequest('threads',{});
    for(const thread of threads.threads) {
      const frames=await first.customRequest('stackTrace',{threadId:thread.id,startFrame:0,levels:20});
      assert(Array.isArray(frames.stackFrames));
      const afterEnd=await first.customRequest('stackTrace',{threadId:thread.id,startFrame:10000,levels:20});
      assert.deepEqual(afterEnd.stackFrames,[]);
    }
    assert.deepEqual(evidence.stackErrors,[]);
    mark('native multi-thread stack paging handles shallow stacks and pages beyond the end');
    await vscode.commands.executeCommand('cpviz.openPanel');
    await vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
    fs.writeFileSync(path.join(root,'stage.json'),JSON.stringify({stage:'live',sourceFile,sessionId:first.id}));
    if(process.env.CPVIZ_NATIVE_SCREENSHOT==='1') {
      await waitFor(()=>fs.existsSync(path.join(root,'screenshot-done')),'native screenshot capture',60000);
    }
    const edit=new vscode.WorkspaceEdit();
    edit.replace(doc.uri,new vscode.Range(doc.positionAt(0),doc.positionAt(doc.getText().length)),source.replace('RESULT ','UPDATED '));
    assert(await vscode.workspace.applyEdit(edit));assert(await doc.save());
    const inputDoc=await vscode.workspace.openTextDocument(inputFile);
    const inputEdit=new vscode.WorkspaceEdit();
    inputEdit.replace(inputDoc.uri,new vscode.Range(inputDoc.positionAt(0),inputDoc.positionAt(inputDoc.getText().length)),'84\n');
    assert(await vscode.workspace.applyEdit(inputEdit));
    await vscode.window.showTextDocument(inputDoc,{preview:false});
    assert(inputDoc.isDirty);
    await vscode.commands.executeCommand('cpviz.record');
    const second=await waitFor(()=>sessions.find(s=>s!==first),'fresh recording session');
    assert(!inputDoc.isDirty,'record must save edited input');
    const recorded=await waitFor(()=>events.find(e=>e.session===second&&e.event==='cpviz/traceReady'),'recorded trace',45000);
    const output=events.filter(e=>e.session===second&&e.event==='cpviz/stdout').map(e=>e.body.text).join('');
    assert(output.includes('UPDATED 2 7 9 84'),JSON.stringify(output));
    const records=fs.readFileSync(recorded.body.file,'utf8').trim().split('\n').map(JSON.parse);
    const target=records.find(r=>r.l===line+1&&!r.e);
    assert(target,'trace must contain printf line');
    mark('record from input editor rebuilds saved source, saves new sample and preserves i++ behavior');
    const after=events.length;
    await second.customRequest('cpviz/replayTo',{step:target.s});
    await waitFor(()=>events.slice(after).find(e=>e.session===second&&e.event==='cpviz/stopped'),'replay stop');
    const i=await second.customRequest('cpviz/eval',{expr:'i'});
    const a0=await second.customRequest('cpviz/eval',{expr:'a[0]'});
    assert.equal(i.text??i.value,'2');assert.equal(a0.text??a0.value,'7');
    mark('replay reaches a real stopped GDB state with expected index and array values');
    assert.deepEqual(evidence.stackErrors,[]);
    vscode.debug.removeBreakpoints([breakpoint]);
    await vscode.debug.stopDebugging(second);
    evidence.ok=true;
  } catch(e) {
    evidence.ok=false;evidence.error=e.stack||String(e);throw e;
  } finally {
    fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(evidence,null,2));
    for(const d of disposables)d.dispose();
    for(const s of sessions)await vscode.debug.stopDebugging(s).catch(()=>{});
  }
};
