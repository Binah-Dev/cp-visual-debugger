// Real compiler/process tests for Ctrl+F5; only the VS Code UI APIs are mocked.
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('assert/strict');
const {create}=require('./helpers/controller-host');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cpviz-run-regression-'));
const source=path.join(dir,'main.cpp'),input=path.join(dir,'main.in'),answer=path.join(dir,'main.out');
const program='#include <cstdio>\nint main(){int n; if(scanf("%d",&n)!=1)return 2; printf("%d\\n",n*2);}\n';
fs.writeFileSync(source,program);fs.writeFileSync(input,'1\n');fs.writeFileSync(answer,'84\n');
const h=create(source,{'build.dir':path.join(dir,'build'),'run.timeoutSeconds':0.25}),c=h.controller;
const waitFor=async predicate=>{const end=Date.now()+10000;while(!predicate()){if(Date.now()>end)throw Error('Timed out waiting for process completion');await new Promise(r=>setTimeout(r,25));}};
const run=async()=>{const before=h.requests.length;await c.runOnly();await waitFor(()=>h.requests.slice(before).some(r=>r.command?.[0]==='cpviz.panel.focus'));};
(async()=>{
  await c.inputs.remember(source,{kind:'file',file:input});
  const inputDoc={uri:{fsPath:input,scheme:'file'},languageId:'plaintext',isDirty:true,save:async()=>{fs.writeFileSync(input,'42\n');inputDoc.isDirty=false;return true;}};
  h.vscode.workspace.textDocuments.push(inputDoc);h.vscode.window.activeTextEditor={document:inputDoc};
  await run();
  assert.equal(c.stdout.trim(),'84');assert(c.log.some(e=>e.text.includes('答案正确')));assert(!inputDoc.isDirty);
  console.log('PASS Ctrl+F5 saves the sample, compiles and runs real C++, compares stdout');
  const beforeWrong=c.log.length;fs.writeFileSync(answer,'85\n');await run();
  assert(c.log.slice(beforeWrong).some(e=>e.text.includes('答案错误')&&e.text.includes('期望：85')&&e.text.includes('实际：84')));
  console.log('PASS repeated run reports the differing answer line');
  const beforeTimeout=c.log.length;fs.writeFileSync(source,'int main(){volatile int stop=0;while(!stop){}}\n');await run();
  assert(c.log.slice(beforeTimeout).some(e=>e.text.includes('运行超过')&&e.type==='err'));
  console.log('PASS infinite loop is terminated at configured timeout');
  fs.writeFileSync(source,program);fs.writeFileSync(answer,'84\n');const beforeRecovery=c.log.length;await run();
  assert.equal(c.stdout.trim(),'84');assert(c.log.slice(beforeRecovery).some(e=>e.text.includes('答案正确')));
  console.log('PASS another run succeeds after timeout without stale output');
})().catch(e=>{console.error(e);process.exitCode=1;});
