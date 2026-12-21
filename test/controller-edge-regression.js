// Exercise asynchronous UI actions against the shipped controller bundle.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert/strict');
const { create } = require('./helpers/controller-host');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpviz-controller-edge-'));
const source = path.join(dir, 'main.cpp'), trace = path.join(dir, 'trace.ndjson');
fs.writeFileSync(source, 'int main() { int x = 1; return x; }\n');
fs.writeFileSync(trace, [{s:0,l:1,d:0,f:'main',e:true,n:['x'],v:{x:'1'}},{s:1,l:1,d:0,f:'main',v:{x:'2'}},{end:true}].map(JSON.stringify).join('\n'));
const pending = [];
const h = create(source), c = h.controller;
const session = {type:'cpviz',configuration:{sourceFile:source},customRequest:(command,args)=>new Promise(resolve=>pending.push({command,args,resolve}))};
const view = start => ({kind:'array',start,size:40,items:[{index:start,value:String(start)}]});
const live = () => ({frame:{line:1},vars:[{scope:'local',name:'a',view:view(0)},{scope:'local',name:'b',view:view(0)}]});
(async()=>{
  c.onSessionStart(session); c.stopped=true; c.live=live();
  const page = (name,start) => c.onPanelMessage({type:'page',key:'local:'+name,scope:'local',name,mode:'array',start});
  const first=page('a',10), second=page('a',20), independent=page('b',10);
  pending[1].resolve(view(20)); await second;
  pending[2].resolve(view(10)); await independent;
  pending[0].resolve(view(10)); await first;
  assert.equal(c.live.vars[0].view.start,20,'a late page reply must not undo the latest requested page');
  assert.equal(c.live.vars[1].view.start,10,'paging another variable must remain independent');
  console.log('PASS rapid paging retains latest page per variable');

  await c.onCustomEvent({session,event:'cpviz/traceReady',body:{file:trace}});
  c.traceView=false;
  const refresh=c.refreshLive();
  c.setCursor(1);
  const afterSeek=h.posted.length;
  pending[3].resolve(live()); await refresh;
  assert.equal(h.posted.slice(afterSeek).filter(m=>m.type==='live').length,0,'a pending live refresh must not replace the selected historical step');
  assert(c.traceView);
  await c.onPanelMessage({type:'live'});
  assert.equal(h.posted.at(-1).type,'live');
  console.log('PASS seeking while a live refresh is pending keeps historical view, with live data available on return');

  const oldPage=page('a',30);
  c.setCursor(0);
  const afterPageSeek=h.posted.length;
  pending[4].resolve(view(30)); await oldPage;
  assert.equal(h.posted.slice(afterPageSeek).filter(m=>m.type==='window').length,0,'late paging must not redraw historical view');
  console.log('PASS pending paging does not replace historical values');

  c.traceView=false; c.live=live();
  const olderRefresh=c.refreshLive();
  const newerPage=page('a',20);
  pending[6].resolve(view(20)); await newerPage;
  const refreshed=live(); refreshed.vars[1].view=view(7);
  pending[5].resolve(refreshed); await olderRefresh;
  assert.equal(c.live.vars[0].view.start,20,'an older full refresh must preserve a newer completed page');
  assert.equal(c.live.vars[1].view.start,7,'other variables from the full refresh must still update');
  console.log('PASS full refresh merges newer pages while updating independent variables');

  await c.onCustomEvent({session,event:'cpviz/stdout',body:{text:'70\n',append:true}});
  assert.equal(c.stdout,'70\n');
  await c.onCustomEvent({session,event:'cpviz/stdout',body:{text:'',append:false}});
  assert.equal(c.stdout,'','replay must clear output from the previous execution');
  assert.deepEqual(h.posted.at(-1),{type:'stdout',text:'',append:false});
  await c.onCustomEvent({session,event:'cpviz/stdout',body:{text:'21\n'}});
  assert.equal(c.stdout,'21\n','new output must append to the cleared execution');
  console.log('PASS execution reset clears recorded stdout before replay produces any output');

  session.customRequest=async()=>live();
  c.onSessionStart(session);
  const focusCount=()=>h.requests.filter(r=>r.command?.[0]==='cpviz.panel.focus').length;
  const beforeStop=focusCount();
  await c.onCustomEvent({session,event:'cpviz/stopped'});
  assert.equal(focusCount(),beforeStop+1,'the first stop must reveal visualization after VS Code opens Run and Debug');
  await c.onCustomEvent({session,event:'cpviz/stopped'});
  assert.equal(focusCount(),beforeStop+1,'later steps must respect the user-selected sidebar');
  console.log('PASS first stop reveals CP-VIZ without stealing the sidebar on subsequent steps');
})().catch(e=>{console.error(e);process.exitCode=1;});
