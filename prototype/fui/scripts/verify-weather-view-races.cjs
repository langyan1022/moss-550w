// Isolate the order of stale POST, SSE and profile-switch events in a real browser.
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require(require.resolve('playwright', {paths:[process.cwd(), path.join(process.env.APPDATA, 'npm/node_modules')]}));
const root = path.resolve(__dirname, '../..');
const origin = 'http://127.0.0.1:31801';
const snapshot = (owner, chat, revision, turns=[]) => ({owner_code:owner,chat_id:chat,revision,turns});
const job = (ticket, status='completed') => ({
  id:ticket.id, chat_id:ticket.chat_id, user:ticket.text, reply:status==='completed'?'天气回执。':'',
  status:status==='completed'?'replied':'delegated', source:'weather', weather_job:{status},
});
const wave = Buffer.alloc(44 + 64000);
wave.write('RIFF'); wave.writeUInt32LE(wave.length-8,4); wave.write('WAVEfmt ',8);
wave.writeUInt32LE(16,16); wave.writeUInt16LE(1,20); wave.writeUInt16LE(1,22); wave.writeUInt32LE(16000,24);
wave.writeUInt32LE(32000,28); wave.writeUInt16LE(2,32); wave.writeUInt16LE(16,34); wave.write('data',36);
wave.writeUInt32LE(wave.length-44,40);
for (let i=0; i<32000; i++) wave.writeInt16LE(Math.round(2000*Math.sin(i/12)),44+2*i);

(async () => {
  const browser = await chromium.launch({channel:'msedge',headless:true,args:['--mute-audio','--autoplay-policy=no-user-gesture-required']});
  try {
    const page = await browser.newPage({serviceWorkers:'block'});
    const requests = [], spoken = [], errors = [];
    let state = snapshot('A','chat-a',1);
    page.on('pageerror',err=>errors.push(err.message));
    await page.route('**/*', async route => {
      const {pathname:p, origin:host} = new URL(route.request().url());
      if (host !== origin) return route.abort();
      if (p === '/') return route.fulfill({body:'<!doctype html><textarea id="comms-input"></textarea><button id="comms-interrupt"></button>',contentType:'text/html'});
      if (p.startsWith('/conversation-assets/')) return route.fulfill({path:path.join(root,'static',p.slice(1)),contentType:'text/javascript'});
      if (p.startsWith('/fui-core/')) return route.fulfill({path:path.join(root,p.slice(1)),contentType:'text/javascript'});
      if (p.startsWith('/js/') || p.startsWith('/vendor/') || p.startsWith('/static/'))
        return route.fulfill({path:path.join(p.startsWith('/static/')?root:path.join(root,'fui/public'), p.slice(1)),contentType:'text/javascript'});
      if (p === '/api/health') return route.fulfill({json:{status:'ok',ok:true}});
      if (p === '/api/state') return route.fulfill({json:state});
      if (p === '/api/message') { requests.push(route); return; }
      if (p.startsWith('/api/speak')) {
        spoken.push(route.request().postDataJSON());
        return route.fulfill({headers:{'Content-Type':'audio/wav','X-MOSS-Voice':'OmniVoice'},body:wave});
      }
      return route.fulfill({json:{}});
    });
    await page.goto(origin);
    await page.evaluate(async () => {
      window.streams = [];
      window.EventSource = class extends EventTarget {
        constructor(url) { super(); if (url.startsWith('/api/events')) streams.push(this); }
        close() {}
      };
      const {createMossApi} = await import('/js/api.js');
      const {createVoiceEngine} = await import('/js/voice.js');
      const {createDuplexVoice} = await import('/js/duplex-voice.js');
      const {createWeatherSubmissions} = await import('/js/weather-submission.js');
      const delivery = createWeatherSubmissions();
      const getMode = () => window.api?.getMode() || 'connecting';
      const output = createVoiceEngine({getMode});
      const voice = createDuplexVoice(output, {getMode,getState:()=>window.api?.getState(),onMicState(){},onStatus(){},onMicFrame(){}});
      window.seen = []; window.speech = []; window.started = []; window.stopped = [];
      window.addEventListener('moss-speech-pending',e=>speech.push(e.detail.id));
      window.addEventListener('moss-speech-start',e=>started.push(e.detail.id));
      window.addEventListener('moss-speech-stop',e=>stopped.push(e.detail.id));
      window.api = createMossApi({onState(s,meta) {
        seen.push([s.owner_code,s.chat_id,s.revision]);
        delivery.observe(s); voice.observeState(s,meta);
      }});
      window.send = text => {
        const s = api.getState();
        const ticket = delivery.ticket(s,text);
        voice.userAction('message',{text,weatherRequestId:ticket.id},s,{deferOutput:true});
        window.operation = delivery.send(ticket,api,()=>api.postAction('message',{
          text,chat_id:ticket.chat_id,background_weather:true,weather_request_id:ticket.id,
        }));
        return ticket;
      };
      api.start();
    });
    await page.waitForFunction(()=>api.getState().chat_id === 'chat-a');
    const emit = (s, n=-1) => page.evaluate(([s,n])=>streams.at(n).dispatchEvent(new MessageEvent('state',{data:JSON.stringify(s)})),[s,n]);
    const held = async index => {
      for (let i=0; i<100 && !requests[index]; i++) await new Promise(resolve=>setTimeout(resolve,10));
      assert.ok(requests[index], 'missing POST '+index);
      return requests[index];
    };
    const start = text => page.evaluate(text=>send(text),text);
    const view = () => page.evaluate(()=>[api.getState().owner_code,api.getState().chat_id,api.getState().revision]);

    const chatA = await start('查东京的天气');
    const pendingA = await held(0);
    await emit(snapshot('A','chat-a',2,[job(chatA,'pending')]));
    assert.equal((await page.evaluate(()=>operation)).turns[0].id,chatA.id);
    await emit(snapshot('A','chat-b',3));
    await pendingA.fulfill({json:snapshot('A','chat-a',50,[job(chatA)])});
    await page.waitForTimeout(60);
    assert.deepEqual(await view(),['A','chat-b',3]);

    const chatB = await start('查北京的天气');
    const pendingB = await held(1);
    state = snapshot('B','chat-new',1);
    await page.evaluate(()=>api.reconnect({reset:true}));
    await page.waitForFunction(()=>api.getState().owner_code === 'B');
    assert.equal(await page.evaluate(()=>operation),null);
    const old = snapshot('A','chat-b',60,[job(chatB)]);
    await emit(old,0);
    await pendingB.fulfill({json:old});
    await page.waitForTimeout(60);
    assert.deepEqual(await view(),['B','chat-new',1]);
    assert.deepEqual(await page.evaluate(()=>speech),[]);

    const current = await start('查上海的天气');
    const currentPost = await held(2);
    await currentPost.fulfill({json:snapshot('B','chat-new',2,[job(current,'pending')])});
    await page.evaluate(()=>operation);
    await emit(snapshot('B','chat-new',3,[job(current)]));
    await page.waitForFunction(()=>speech.length>0);
    await emit(snapshot('B','chat-new',4,[job(current)]));
    assert.deepEqual(await page.evaluate(()=>speech),[current.id]);
    await page.waitForFunction(id=>started.includes(id),current.id);
    state = snapshot('C','chat-c',1);
    await page.evaluate(()=>api.reconnect({reset:true}));
    await page.waitForFunction(()=>api.getState().owner_code === 'C');
    assert.deepEqual(await page.evaluate(()=>stopped),[current.id]);
    assert.equal(spoken.length,1);
    const media = await start('暂停播放');
    const mediaPost = await held(3);
    const playerTurn = {id:'player-turn',chat_id:'chat-c',user:media.text,status:'player_requested',transport:{}};
    state = snapshot('C','chat-c',2,[playerTurn]);
    await emit(state);
    await page.evaluate(()=>api.reconnect());
    await page.waitForFunction(()=>api.getState().revision === 2 && api.getMode()==='live');
    await mediaPost.fulfill({json:snapshot('C','chat-c',2,[{...playerTurn,transport:{request_id:media.requestId}}])});
    assert.equal((await page.evaluate(()=>operation)).turns[0].transport.request_id,media.requestId);
    const privacy = await page.evaluate(async () => {
      const {createWeatherSubmissions} = await import('/js/weather-submission.js');
      const key = 'moss-fui.unconfirmed-submission';
      sessionStorage.setItem(key, JSON.stringify({owner_code:'old private account',text:'old private note'}));
      const manager = createWeatherSubmissions(), clean = sessionStorage.getItem(key) === null;
      const state = api.getState(), text = '普通私人消息，不应写入浏览器存储';
      const ticket = manager.ticket(state, text);
      try { await manager.send(ticket, api, () => Promise.reject(new TypeError('network disconnected'))); } catch {}
      const onlyId = sessionStorage.getItem(key) === ticket.id && /^[a-f0-9]{32}$/.test(ticket.id);
      const samePage = manager.ticket(state, text).requestId === ticket.requestId;
      const restored = createWeatherSubmissions();
      const confirmed = restored.ticket({...state,turns:[{id:ticket.id,user:text,weather_job:{status:'completed'}}]}, text) === null;
      return {clean,onlyId,samePage,confirmed};
    });
    assert.deepEqual(privacy,{clean:true,onlyId:true,samePage:true,confirmed:true});
    assert.deepEqual(errors,[]);
    console.log('PASS: Weather acknowledgement, chat/profile isolation, audio start/stop, media HTTP token, and ID-only retry storage.');
  } finally { await browser.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
