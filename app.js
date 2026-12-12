'use strict';
const $=id=>document.getElementById(id), controls=['limit','seconds','quality','audio','sensitivity'];
let db,stream,segment,active=false,busy=false,wake=null,started=0,protectUntil=0,lastShock=0,motionReady=false,playUrl=null,playingId=null,queue=Promise.resolve(),errorMessage='',cfg;
const say=t=>{$('status').textContent=t;$('darkStatus').textContent=t};
const serial=f=>{const p=queue.then(f);queue=p.catch(()=>{});return p};
function tx(mode,fn){return new Promise((resolve,reject)=>{const t=db.transaction('clips',mode),s=t.objectStore('clips');let r;try{r=fn(s)}catch(e){t.abort();reject(e);return}t.oncomplete=()=>resolve(r?.result);t.onerror=t.onabort=()=>reject(t.error||new Error('保存処理失敗'))})}
const all=()=>tx('readonly',s=>s.getAll());
const put=c=>tx('readwrite',s=>s.put(c));
const remove=id=>tx('readwrite',s=>s.delete(id));
const cap=()=>Number($('limit').value)*1e9;
function candidates(rows,now){return rows.filter(c=>!c.locked&&c.end<now-30000&&c.id!==playingId).sort((a,b)=>a.start-b.start)}
async function space(extra=0){let rows=await all(),used=rows.reduce((a,c)=>a+c.size,0),max=cap();let est=await navigator.storage?.estimate?.().catch(()=>null);let free=est?.quota!=null&&est?.usage!=null?est.quota-est.usage:Infinity;for(const c of candidates(rows,Date.now())){if(used+extra<=max&&free>=extra+20e6)break;await remove(c.id);used-=c.size;free+=c.size}if(used+extra>max||free<extra+20e6)throw new Error('保存容量不足。保護済み・直近映像は削除しません。');}
async function stats(){let rows=await all(),used=rows.reduce((a,c)=>a+c.size,0),locked=rows.filter(c=>c.locked).reduce((a,c)=>a+c.size,0);$('bar').value=Math.min(1,used/cap());$('usage').textContent=`使用 ${(used/1e9).toFixed(2)} / ${cap()/1e9}GB ・保護 ${(locked/1e9).toFixed(2)}GB`;}
function ui(){ $('start').disabled=active||busy||!db;$('stop').disabled=!active;$('protect').disabled=!active;controls.forEach(x=>$(x).disabled=active||busy);$('rec').textContent=segment?.r.state==='recording'?'● REC':active?'切替中':'停止';}
function mime(){return ['video/mp4','video/webm;codecs=vp8,opus','video/webm'].find(t=>MediaRecorder.isTypeSupported(t))}
async function lockWake(){try{wake=await navigator.wakeLock?.request('screen');return !!wake}catch{return false}}
async function begin(){if(active||busy)return;busy=true;errorMessage='';ui();try{if(!isSecureContext||!navigator.mediaDevices||!window.MediaRecorder)throw Error('HTTPSのSafariで開いてください');cfg={seconds:Number($('seconds').value),quality:Number($('quality').value),audio:$('audio').checked};await navigator.storage?.persist?.().catch(()=>false);await serial(()=>space(20e6));stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},width:{ideal:cfg.quality},height:{ideal:Math.round(cfg.quality*16/9)},frameRate:{ideal:30,max:30}},audio:cfg.audio});$('preview').srcObject=stream;stream.getTracks().forEach(t=>t.addEventListener('ended',()=>halt('カメラまたはマイクが中断されました')));await $('preview').play();let awake=await lockWake();if(document.hidden)throw Error('画面を開いた状態で開始してください');active=true;started=Date.now();protectUntil=0;newSegment();say(awake?'録画中。画面を開いたまま使用してください。':'録画中。スリープ防止が使えません。画面をロックしないでください。')}catch(e){active=false;cleanup();say(e.message)}finally{busy=false;ui()}}
function newSegment(){if(!active)return;let type=mime(),r=new MediaRecorder(stream,{...(type?{mimeType:type}:{}),videoBitsPerSecond:cfg.quality===1080?6000000:3000000});let s={r,start:Date.now(),parts:[],locked:Date.now()<=protectUntil,timer:null,failed:false};segment=s;r.ondataavailable=e=>{if(e.data.size)s.parts.push(e.data)};r.onerror=()=>{s.failed=true;halt('録画エラー。直前区間の保存を試みます。')};r.onstart=ui;r.onstop=async()=>{clearTimeout(s.timer);let end=Date.now(),blob=new Blob(s.parts,{type:r.mimeType||s.parts[0]?.type||'video/mp4'});let c={id:crypto.randomUUID(),start:s.start,end,size:blob.size,locked:s.locked||s.start<=protectUntil,blob,type:blob.type};segment=null;busy=true;ui();try{if(!blob.size)throw Error('録画データが空です');await serial(async()=>{ // 先に確保し、保存失敗を明示する。保護区間は上限超過でも保存を試みる。
try{await space(c.size)}catch(e){if(!c.locked) {await put(c);throw e} await put(c);throw e}await put(c)});await stats();if(s.failed)halt('録画エラー。保存した映像を確認してください。');if(active){busy=false;newSegment()}else{cleanup();await render()}}catch(e){busy=false;halt('録画停止：'+e.message+'。直前区間が保存されているか確認してください。');await stats().catch(()=>{});await render().catch(()=>{})}};r.start();s.timer=setTimeout(()=>{if(r.state==='recording')r.stop()},cfg.seconds*1000);ui()}
function cleanup(){stream?.getTracks().forEach(t=>t.stop());stream=null;$('preview').srcObject=null;wake?.release().catch(()=>{});wake=null;busy=false;ui()}
function halt(message='録画停止。最終区間を保存します。'){active=false;errorMessage=message;say(message);if(segment&&segment.r.state!=='inactive'){busy=true;clearTimeout(segment.timer);try{segment.r.stop()}catch{cleanup()}}else if(!segment&&!busy){cleanup()}ui()}
async function protect(source){if(!active)return;let now=Date.now();protectUntil=Math.max(protectUntil,now+30000);if(segment)segment.locked=true;try{await serial(async()=>{for(const c of await all())if(c.end>=now-30000&&!c.locked){c.locked=true;await put(c)}});say(source+'：前後30秒を含む区間を保護します');await stats()}catch(e){halt('保護処理失敗：'+e.message)}}
async function motion(){try{if(typeof DeviceMotionEvent==='undefined')throw Error('センサー非対応');if(typeof DeviceMotionEvent.requestPermission==='function'&&await DeviceMotionEvent.requestPermission()!=='granted')throw Error('許可されませんでした');if(!motionReady){motionReady=true;window.addEventListener('devicemotion',e=>{let a=e.acceleration;if(!a||![a.x,a.y,a.z].every(Number.isFinite))return;let g=Math.hypot(a.x,a.y,a.z)/9.80665;if(active&&g>=Number($('sensitivity').value)&&Date.now()-lastShock>2000){lastShock=Date.now();protect('衝撃検知')}})}$('motion').textContent='衝撃検知：許可済み';say('衝撃検知を許可しました。感度は停車中に確認してください。')}catch(e){$('motion').textContent='衝撃検知オフ・再試行';say('衝撃検知不可：'+e.message)}}
function closePlayer(){let p=$('player');p.pause();p.removeAttribute('src');p.load();p.hidden=true;if(playUrl)URL.revokeObjectURL(playUrl);playUrl=null;playingId=null}
async function render(){let rows=await all();rows.sort((a,b)=>b.start-a.start);$('list').replaceChildren();for(let c of rows){if($('only').checked&&!c.locked)continue;let a=document.createElement('article'),p=document.createElement('p');p.textContent=(c.locked?'🔒 ':'')+new Date(c.start).toLocaleString('ja-JP')+' ・ '+(c.size/1e6).toFixed(1)+'MB';a.append(p);let row=document.createElement('div');row.className='row';let btn=(t,f)=>{let b=document.createElement('button');b.textContent=t;b.onclick=()=>Promise.resolve(f()).catch(e=>say(e.message));row.append(b)};btn('再生',()=>{closePlayer();playingId=c.id;playUrl=URL.createObjectURL(c.blob);$('player').src=playUrl;$('player').hidden=false;$('player').play().catch(()=>{})});btn(c.locked?'保護解除':'保護',async()=>{await serial(async()=>{let fresh=await tx('readonly',s=>s.get(c.id));if(!fresh)return;fresh.locked=!fresh.locked;await put(fresh)});await render();await stats()});btn('書き出し',async()=>{let f=new File([c.blob],`DriveGuard-${new Date(c.start).toISOString().replaceAll(':','-')}.${c.type.includes('mp4')?'mp4':'webm'}`,{type:c.type});if(navigator.canShare?.({files:[f]})){await navigator.share({files:[f]})}else{let u=URL.createObjectURL(f),a=document.createElement('a');a.href=u;a.download=f.name;a.click();setTimeout(()=>URL.revokeObjectURL(u),60000)}});btn('削除',async()=>{if(!confirm('この映像を削除しますか？'))return;await serial(async()=>{let fresh=await tx('readonly',s=>s.get(c.id));if(fresh?.locked&&!confirm('保護済み映像です。本当に削除しますか？'))return;if(playingId===c.id)closePlayer();await remove(c.id)});await render();await stats()});a.append(row);$('list').append(a)}if(!$('list').children.length)$('list').textContent='録画映像はありません'}
$('motion').textContent='衝撃検知：録画開始時に許可';
$('start').onclick=async()=>{
  if(active||busy||!db)return;
  if(!motionReady){
    busy=true;ui();
    try{await motion()}finally{busy=false;ui()}
    if(document.hidden)return;
  }
  await begin();
};$('stop').onclick=()=>halt();$('protect').onclick=()=>protect('手動保護');$('motion').onclick=motion;$('dim').onclick=()=>{$('shade').hidden=false};$('undim').onclick=()=>{$('shade').hidden=true};$('refresh').onclick=()=>render().catch(e=>say(e.message));$('only').onchange=$('refresh').onclick;
// Apply the requested preset once, then respect subsequent manual changes.
const preset={limit:'10',quality:'1080',seconds:'60',audio:'false'};
const presetKey='dg-preset-10gb-1080-v1';
let applyPreset=true;
try{applyPreset=localStorage.getItem(presetKey)!=='done'}catch{}
for(const id of controls){try{let v=applyPreset && id in preset?preset[id]:localStorage.getItem('dg-'+id);if(v!==null){if(id==='audio')$(id).checked=v==='true';else $(id).value=v}}catch{}$(id).onchange=()=>{try{localStorage.setItem('dg-'+id,id==='audio'?$(id).checked:$(id).value)}catch{}stats().catch(()=>{})}}
document.addEventListener('visibilitychange',()=>{if(document.hidden&&active)halt('画面切替で録画停止。最終区間の保存は保証されません。')});window.addEventListener('pagehide',()=>{if(active)halt('画面終了で録画停止')});setInterval(()=>{if(active||busy){let n=Math.floor((Date.now()-started)/1000);if(started)$('clock').textContent=[Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(v=>String(v).padStart(2,'0')).join(':')}},1000);
let req=indexedDB.open('driveguard-web',1);req.onupgradeneeded=()=>req.result.createObjectStore('clips',{keyPath:'id'});req.onsuccess=async()=>{db=req.result;ui();say('録画開始を押してください。');await stats();await render()};req.onerror=()=>say('端末内保存を利用できません');if('serviceWorker'in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});

if(applyPreset){
  try{
    for(const [key,value] of Object.entries(preset))localStorage.setItem('dg-'+key,value);
    localStorage.setItem(presetKey,'done');
  }catch{}
}
