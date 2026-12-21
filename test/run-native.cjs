// Usage: node test/run-native.cjs <extension-directory> [--screenshot]
// Creates an isolated VS Code user/extension directory, leaving the normal editor profile intact.
const fs=require('fs'),os=require('os'),path=require('path'),net=require('net');
const {spawn}=require('child_process');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'cpviz-native-'));
const extension=path.resolve(process.argv[2]||path.join(__dirname,'..'));
const code=process.env.VSCODE_EXECUTABLE||path.join(process.env.LOCALAPPDATA,'Programs','Microsoft VS Code','Code.exe');
const user=path.join(root,'user-data');
fs.mkdirSync(path.join(user,'User'),{recursive:true});
fs.writeFileSync(path.join(user,'User','settings.json'),JSON.stringify({'workbench.startupEditor':'none','security.workspace.trust.enabled':false,'extensions.autoUpdate':false,'extensions.autoCheckUpdates':false,'window.restoreWindows':'none','telemetry.telemetryLevel':'off','workbench.colorTheme':'Default Dark Modern'}));
(async()=>{
  const port=await new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
  const env={...process.env,CPVIZ_NATIVE_DIR:root,CPVIZ_NATIVE_SCREENSHOT:process.argv.includes('--screenshot')?'1':'0'};
  delete env.ELECTRON_RUN_AS_NODE;
  const args=['--new-window','--user-data-dir',user,'--extensions-dir',path.join(root,'extensions'),'--disable-extensions','--disable-workspace-trust','--skip-welcome',
    '--extensionDevelopmentPath='+extension,'--extensionTestsPath='+path.join(__dirname,'native-test.cjs'),'--remote-debugging-port='+port,root];
  fs.writeFileSync(path.join(root,'launch.json'),JSON.stringify({code,args,port,extension},null,2));
  console.log(JSON.stringify({root,port,extension}));
  const p=spawn(code,args,{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const log=fs.createWriteStream(path.join(root,'vscode.log'));
  p.stdout.on('data',d=>log.write(d));p.stderr.on('data',d=>log.write(d));
  const timer=setTimeout(()=>{p.kill();console.error('Native acceptance timeout');process.exitCode=1;},180000);
  p.on('error',e=>{clearTimeout(timer);console.error(e);process.exitCode=1;});
  p.on('close',code=>{
    clearTimeout(timer);log.end();
    const resultFile=path.join(root,'result.json');
    if(!fs.existsSync(resultFile)){console.error('No native result, VS Code exit '+code);process.exitCode=1;return;}
    const result=JSON.parse(fs.readFileSync(resultFile,'utf8'));
    console.log(JSON.stringify({ok:result.ok,checks:result.checks,error:result.error,resultFile}));
    if(!result.ok)process.exitCode=1;
  });
})().catch(e=>{console.error(e);process.exitCode=1;});
