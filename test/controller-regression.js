// Exercise the shipped controller bundle; VS Code APIs are isolated by the small host mock.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert/strict');
const { create } = require('./helpers/controller-host');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpviz-controller-'));
const a = path.join(dir, 'a.cpp'), b = path.join(dir, 'b.cpp'), trace = path.join(dir, 'a.ndjson');
fs.writeFileSync(a, 'int main() { return 1; }\n');
fs.writeFileSync(b, 'int main() { return 2; }\n');
fs.writeFileSync(trace, [{s:0,l:1,d:0,f:'main',e:true,n:['x'],v:{x:'1'}},{s:1,l:1,d:0,f:'main',v:{x:'2'}},{end:true}].map(x=>JSON.stringify(x)).join('\n'));

(async () => {
  const h = create(a), c = h.controller, calls = [];
  const session = file => ({ type: 'cpviz', configuration: {sourceFile:file}, customRequest: async (command,args) => { calls.push({file,command,args}); return {frame:{line:1},vars:[]}; } });
  const sa = session(a), sb = session(b);
  c.onSessionStart(sa);
  await c.onCustomEvent({session:sa,event:'cpviz/traceReady',body:{file:trace}});
  c.setCursor(1);
  await c.replayAtCursor();
  assert.equal(calls.at(-1).file,a);
  assert.deepEqual(calls.at(-1).args,{step:1,targetLine:1,targetHitCount:2,expectLine:1,expectFunc:'main',expectDepth:0});
  h.doc.uri.fsPath=b;
  c.onSessionStart(sb);
  assert.equal(c.trace,undefined);
  assert.equal(c.cursor,-1);
  assert(h.posted.some(m=>m.type==='reset'));
  const before=calls.length;
  await c.replayAtCursor();
  assert.equal(calls.length,before,'old trace must never replay a new program');
  await c.onPanelMessage({type:'openLine',line:1});
  assert.equal(h.requests.at(-1).openFile,b);
  await c.onCustomEvent({session:sa,event:'cpviz/traceReady',body:{file:trace}});
  assert.equal(c.trace,undefined,'late old-session events must be ignored');
  console.log('PASS session switch clears trace, refuses stale replay, opens current source and ignores late events');

  let finishOld;
  sa.customRequest = () => new Promise(resolve => {finishOld=resolve;});
  c.onSessionStart(sa); c.stopped=true;
  const pending=c.refreshLive();
  c.onSessionStart(sb);
  finishOld({frame:{line:1},vars:[{name:'stale'}]});
  await pending;
  assert.equal(c.live,undefined,'late old live response must not overwrite current state');
  console.log('PASS late live responses cannot overwrite the new session');

  h.doc.uri.fsPath=a; c.onSessionStart(sa);
  fs.writeFileSync(a,'int main() { return 99; }\n'); h.doc.version++; h.doc.isDirty=false;
  const input=path.join(dir,'a.in'); fs.writeFileSync(input,'1\n');
  await c.inputs.remember(a,{kind:'file',file:input});
  const inputDoc={uri:{fsPath:input,scheme:'file'},languageId:'plaintext',isDirty:true,
    save:async()=>{fs.writeFileSync(input,'42\n');inputDoc.isDirty=false;return true;}};
  h.vscode.workspace.textDocuments.push(inputDoc);
  h.vscode.window.activeTextEditor={document:inputDoc};
  c.updateStatusItem();
  assert(h.requests.some(r=>r.command?.[0]==='setContext' && r.command[1]==='cpviz.inputEditor' && r.command[2]===true));
  await c.record();
  assert.equal(h.started.length,1);
  assert.equal(h.started[0].sourceFile,a);
  assert.equal(h.started[0].record,true);
  assert.equal(h.started[0].stdinFile,input);
  assert(h.requests.some(r=>r.startDebugOptions?.suppressDebugView===true),'the CP session must preserve its visualization sidebar after the host processes the stop');
  assert.equal(fs.readFileSync(input,'utf8'),'42\n');
  assert(!calls.slice(before).some(x=>x.command==='cpviz/record'));
  console.log('PASS saved source edit records with fresh launch; input editor keeps source context and saves current sample');

  h.doc.isDirty=true; h.doc.save=async()=>false;
  await c.startDebug(false);
  assert.equal(h.started.length,1,'failed save must not launch stale source');
  console.log('PASS cancelled source save aborts launch');
})().catch(e=>{console.error(e);process.exitCode=1;});
