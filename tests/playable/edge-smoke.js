const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const root = fs.realpathSync(path.resolve(__dirname, '..', '..'));
const channel = process.env.SPIRIT_BROWSER || 'msedge';
const serverPort = Number(process.env.EDGE_SMOKE_PORT || 4174);
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp'
};
let server;
let browser;
let profile;

function executable() {
  const names = {
    msedge: ['Microsoft Edge', 'Microsoft/Edge/Application/msedge.exe', 'microsoft-edge', 'microsoft-edge-stable'],
    chrome: ['Google Chrome', 'Google/Chrome/Application/chrome.exe', 'google-chrome', 'google-chrome-stable'],
    chromium: ['Chromium', 'Chromium/Application/chrome.exe', 'chromium', 'chromium-browser'],
  };
  if (!Object.hasOwn(names, channel)) throw Error('Use SPIRIT_BROWSER=msedge, chrome or chromium');
  const [app, win, ...linux] = names[channel];
  const candidates = process.platform === 'darwin'
    ? ['/Applications', path.join(os.homedir(), 'Applications')].map(dir => path.join(dir, app + '.app', 'Contents/MacOS', app))
    : process.platform === 'win32'
      ? [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
          .filter(dir => dir && path.isAbsolute(dir)).map(dir => path.join(dir, win))
      : linux.map(name => path.join('/usr/bin', name));
  for (const file of candidates) {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch { /* Try the next standard installation for this same browser. */ }
  }
  throw Error('Browser not found: ' + channel + '. Select an installed browser with SPIRIT_BROWSER.');
}

// Chromium reads fd 3 and writes fd 4. Only this child holds the other ends.
// DevTools messages are UTF-8 JSON separated by NUL, including unsolicited events.
function devtools(child) {
  const input = child.stdio[3], output = child.stdio[4];
  let buffer = '', next = 0, failure;
  const pending = new Map();
  function stop(error) {
    failure = error;
    for (const finish of pending.values()) finish(error);
  }
  child.on('error', stop);
  child.once('exit', () => stop(Error('Browser exited before completing smoke test')));
  input.on('error', stop);
  output.on('error', stop);
  output.on('end', () => stop(Error('Browser debug pipe closed')));
  output.setEncoding('utf8');
  output.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let message;
      try { message = JSON.parse(line); } catch { stop(Error('Malformed browser reply')); return; }
      pending.get(message.id)?.(message.error && Error(message.error.message), message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    const id = ++next;
    const timer = setTimeout(() => stop(Error('Browser command timed out: ' + method)), params.awaitPromise ? 75000 : 15000);
    pending.set(id, (error, message) => {
      clearTimeout(timer);
      pending.delete(id);
      if (error) reject(error); else resolve(message);
    });
    input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}

async function main() {
  if (process.env.EDGE_SMOKE_DEBUG_PORT) throw Error('Remove EDGE_SMOKE_DEBUG_PORT. Smoke tests use a private pipe.');
  if (!Number.isInteger(serverPort) || serverPort < 0 || serverPort > 65535) throw Error('Invalid EDGE_SMOKE_PORT');
  if (process.argv.length > 2 && (process.argv.length !== 3 || process.argv[2] !== '--check')) {
    throw Error('Usage: node tests/playable/edge-smoke.js [--check]');
  }
  const file = executable();
  if (process.argv[2] === '--check') {
    console.log(JSON.stringify({ channel, executable: file, launched: false }));
    return;
  }
  server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end('Method not allowed'); return; }
    const missing = () => { res.writeHead(404); res.end(); };
    let file;
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      file = path.resolve(root, '.' + pathname);
      if (!file.startsWith(path.join(root, 'playable') + path.sep) || fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) return missing();
    } catch { return missing(); }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });
  server.listen(serverPort, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/playable/spirit-codex.html';
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'spirit-codex-edge-'));
  browser = spawn(file, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-sync', '--disable-extensions', '--disable-background-networking', '--use-mock-keychain',
    '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  await once(browser, 'spawn');
  const rpc = devtools(browser);
  const { product } = (await rpc('Browser.getVersion')).result;
  const { targetId } = (await rpc('Target.createTarget', { url: 'about:blank' })).result;
  const { sessionId } = (await rpc('Target.attachToTarget', { targetId, flatten: true })).result;
  const send = (method, params) => rpc(method, params, sessionId);
  await send('Runtime.enable');
  const { errorText } = (await send('Page.navigate', { url })).result;
  if (errorText) throw Error(errorText);
  const deadline = Date.now() + 10000;
  while (true) {
    const response = await send('Runtime.evaluate', { expression: 'document.readyState !== "loading" && !!window.SC' });
    if (response.result.result.value) break;
    if (Date.now() >= deadline) throw Error('Game did not become ready in ' + channel);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await send('Runtime.evaluate', { expression: `(() => {
    const speed=24, realNow=performance.now.bind(performance), start=realNow();
    const nativeSetTimeout=window.setTimeout.bind(window);
    performance.now=()=>start+(realNow()-start)*speed;
    window.setTimeout=(callback,delay,...args)=>nativeSetTimeout(callback,(Number(delay)||0)/speed,...args);
  })()` });
  console.log('[' + channel + '-smoke] browser ready');
  const expression = `(async () => {
    const out = {};
    out.autoDefault=SC.autoBattle&&document.querySelector('#auto-battle-btn').textContent==='自动：开';
    SC.setAutoBattle(false);
    const waitImages=images=>Promise.all([...images].map(image=>image.complete?true:new Promise(resolve=>{image.addEventListener('load',resolve,{once:true});image.addEventListener('error',resolve,{once:true});})));
    out.valid = SC.validateGameData();
    out.requiredArt=SC.REQUIRED_ART.length;
    out.manifestPaths=SC.REQUIRED_ART.every(src=>src.startsWith('assets/')&&(src.endsWith('.webp')||src.endsWith('.png')));
    await waitImages(document.querySelectorAll('#title-emblem img'));
    out.titleEmblem=!!document.querySelector('#title-emblem .loaded img');
    document.querySelector('.start-btn').click();
    out.startDestination=document.querySelector('#town-screen').classList.contains('active');
    await waitImages(document.querySelectorAll('#town-screen .building-art img'));
    out.townSeals=document.querySelectorAll('#town-screen .building-art.loaded img').length;
    document.querySelectorAll('#town-screen .town-building')[1].click();
    await waitImages(document.querySelectorAll('.char-card img'));
    out.cards = document.querySelectorAll('.char-card').length;
    out.rosterArt=document.querySelectorAll('.char-card .roster-art.loaded img').length;
    out.hiddenScreensBlocked=[...document.querySelectorAll('.screen:not(.active)')].every(s=>getComputedStyle(s).display==='none'&&getComputedStyle(s).pointerEvents==='none');
    showScreen('town-screen');
    document.querySelector('#town-screen .primary-building').click();
    out.townToFormation=document.querySelector('#formation-screen').classList.contains('active');
    out.exitButton=!!document.querySelector('.battle-top-actions .btn');
    resetGame();
    SC.setRandomSource(() => 0.99);
    const source = SC.makeUnit(SC.CHARACTERS[0], false);
    const low = SC.makeUnit({name:'low',element:'dark',hp:1000,atk:1,def:10,spd:1,skills:[]}, true);
    const high = SC.makeUnit({name:'high',element:'dark',hp:1000,atk:1,def:200,spd:1,skills:[]}, true);
    out.lowDamage = SC.dealDamage(source,{mult:1},low,true);
    out.highDamage = SC.dealDamage(source,{mult:1},high,true);
    out.dual = Object.keys(SC.FUSION2).filter(k => SC.fusionInfo(k.split('+'))).length;
    out.triple = Object.keys(SC.FUSION3).filter(k => SC.fusionInfo(k.split('+'))).length;
    SC.setTeam([9,0,2,1]); SC.startBattle();
    const karl=SC.state.allies.find(u=>u.name.includes('卡尔'));
    SC.state.turnOrder=[karl];SC.state.curIdx=0;SC.state.phase='player';karl.energy=100;
    const before=SC.state.enemies.reduce((s,e)=>s+e.curHp,0);SC.playerSelectSkill(3);
    out.karlDamage=before-SC.state.enemies.reduce((s,e)=>s+e.curHp,0);
    const summons=SC.state.allies.filter(u=>u.isSummon&&u.alive);
    out.summons=summons.length;
    out.summonPositions=summons.map(u=>u.pos);
    out.errorVisible=document.querySelector('#err-overlay').classList.contains('show');
    return out;
  })()`;
  const evaluated = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  console.log('[' + channel + '-smoke] navigation and art checks complete');
  const remote = evaluated.result.result;
  if (remote.exceptionDetails || remote.subtype === 'error' || !remote.value) {
    throw new Error('Browser evaluation failed: ' + JSON.stringify(evaluated.result));
  }
  const result = remote.value;
  result.browser = { channel, product };
  const failures = [];
  if (!result.valid || result.cards !== 12 || result.requiredArt !== 49 || !result.manifestPaths) failures.push('data, art manifest, or roster validation failed');
  if(!result.autoDefault)failures.push('auto battle default failed');
  if(!result.titleEmblem||result.townSeals!==6||result.rosterArt!==12)failures.push('Image2 DOM art failed');
  if(!result.startDestination||!result.townToFormation||!result.exitButton||!result.hiddenScreensBlocked)failures.push('navigation controls failed');
  if (result.lowDamage !== 152 || result.highDamage !== 61) failures.push('defense formula failed');
  if (result.dual !== 15 || result.triple !== 4) failures.push('fusion lookup failed');
  if (!(result.karlDamage > 0) || result.summons !== 2 || result.summonPositions.some(pos=>pos!=='front')) failures.push('Karl combo skill failed');
  if (result.errorVisible) failures.push('runtime error overlay visible');
  const longRun = await send('Runtime.evaluate', { expression: `(async () => {
    resetGame(); SC.setAutoBattle(false); SC.setTeam([1,2,8,10]); SC.startBattle();
    const started=Date.now(); let actions=0; let lastTurn=-1; let stagnant=0;
    while(SC.state.phase!=='done'&&Date.now()-started<60000){
      if(SC.state.phase==='intermission'){
        const run=SC.state.run;
        if(run.intermission.type==='formula')SC.chooseFormula(run.formulaOffers[0].id);
        else SC.chooseCampOption('recover');
      }
      if(SC.state.phase==='player'){
        const actor=SC.state.turnOrder[SC.state.curIdx];
        if(actor&&!actor.isSummon){
          const index=actor.energy>=actor.maxEnergy?actor.skills.findIndex(s=>s.ult):0;
          SC.playerSelectSkill(index<0?0:index);
          if(SC.state.target){const target=targetCandidates(SC.state.target.side)[0];if(target)SC.resolveTarget(target);}
          actions++;
        }
      }
      if(lastTurn===SC.state.turn)stagnant++;else{lastTurn=SC.state.turn;stagnant=0;}
      if(stagnant>500)break;
      await new Promise(r=>setTimeout(r,50));
    }
    return {phase:SC.state.phase,wave:SC.state.wave,turn:SC.state.turn,kills:SC.state.kills,actions,stagnant,negativeHp:[...SC.state.allies,...SC.state.enemies].some(u=>u.curHp<0)};
  })()`, returnByValue: true, awaitPromise: true });
  console.log('[' + channel + '-smoke] automated battle complete');
  result.longRun=longRun.result.result.value;
  if(result.longRun.phase!=='done'||result.longRun.negativeHp||result.longRun.stagnant>500)failures.push('automated full battle failed');
  const viewportChecks=[];
  for(const [width,height] of [[1366,768],[1024,768],[390,844],[360,640]]){
    await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<500});
    const layoutEval=await send('Runtime.evaluate',{expression:`(async () => {
      resetGame(); SC.setAutoBattle(false); SC.setTeam([1,2,8,10]); SC.startBattle();
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const canvas=document.querySelector('#battle-canvas').getBoundingClientRect();
      const ui=document.querySelector('#battle-ui').getBoundingClientRect();
      const auto=document.querySelector('#auto-battle-btn').getBoundingClientRect();
      const settings=document.querySelector('#battle-settings');
      const menu=settings.querySelector('summary').getBoundingClientRect();
      settings.open=true;
      const exit=settings.querySelector('.danger').getBoundingClientRect();
      settings.open=false;
      return {width:innerWidth,height:innerHeight,canvasHeight:canvas.height,uiBottom:ui.bottom,actionsInside:auto.left>=0&&auto.top>=0&&menu.right<=innerWidth&&exit.width>0&&exit.left>=0&&exit.right<=innerWidth&&exit.bottom<=innerHeight,actionsSeparate:auto.right<=menu.left,overflow:document.documentElement.scrollWidth>innerWidth};
    })()`,returnByValue:true,awaitPromise:true});
    viewportChecks.push(layoutEval.result.result.value);
  }
  console.log('[' + channel + '-smoke] viewport checks complete');
  result.viewports=viewportChecks;
  if(viewportChecks.some(v=>v.canvasHeight<150||v.uiBottom>v.height+1||!v.actionsInside||!v.actionsSeparate||v.overflow))failures.push('responsive battle layout failed');
  console.log(JSON.stringify(result, null, 2));
  if (failures.length) throw new Error(failures.join('; '));
}

async function cleanup() {
  if (server?.listening) {
    server.close();
    server.closeAllConnections();
  }
  if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
    const exited = once(browser, 'exit');
    browser.kill();
    const force = setTimeout(() => browser.kill('SIGKILL'), 3000);
    try { await exited; } finally { clearTimeout(force); }
  }
  if (profile && path.dirname(path.resolve(profile)) === path.resolve(os.tmpdir()) && path.basename(profile).startsWith('spirit-codex-edge-')) {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4 });
  }
}

main().finally(cleanup).catch(error => { console.error(error.message); process.exitCode = 1; });
