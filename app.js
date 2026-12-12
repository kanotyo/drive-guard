'use strict';
// An older cached page may load this script before the new HTML arrives.
if(!document.getElementById('bulk')){
  document.getElementById('status').textContent='更新版を読み込んでいます。';
  const url=new URL(location.href);
  if(url.searchParams.get('v')!=='4'){url.searchParams.set('v','4');location.replace(url)}
  else document.getElementById('status').textContent='更新中です。少し待ってから再読み込みしてください。';
}else{
const $=id=>document.getElementById(id), controls=['limit','seconds','quality','audio','sensitivity','gps','stamp','night','eco'];
let db,stream,segment,active=false,busy=false,wake=null,started=0,protectUntil=0,lastShock=0,motionReady=false,playUrl=null,playingId=null,queue=Promise.resolve(),errorMessage='',cfg;
const say=t=>{$('status').textContent=t;$('darkStatus').textContent=t};
const serial=f=>{const p=queue.then(f);queue=p.catch(()=>{});return p};
function tx(mode,fn){return new Promise((resolve,reject)=>{const t=db.transaction('clips',mode),s=t.objectStore('clips');let r;try{r=fn(s)}catch(e){t.abort();reject(e);return}t.oncomplete=()=>resolve(r?.result);t.onerror=t.onabort=()=>reject(t.error||new Error('保存処理失敗'))})}
// Keep video blobs out of DOM closures and the in-memory clip list.
function all(){
  return new Promise((resolve,reject)=>{
    const t=db.transaction('clips','readonly'),rows=[];
    const r=t.objectStore('clips').openCursor();
    r.onsuccess=()=>{
      const cursor=r.result;
      if(!cursor)return;
      const {id,start,end,size,locked,type}=cursor.value;
      rows.push({id,start,end,size,locked,type});cursor.continue();
    };
    t.oncomplete=()=>resolve(rows);t.onabort=t.onerror=()=>reject(t.error||Error('一覧取得失敗'));
  });
}
async function getClip(id){
  const c=await tx('readonly',s=>s.get(id));
  if(!c)throw Error('録画が見つかりません。一覧を更新してください。');
  return c;
}
const put=c=>tx('readwrite',s=>s.put(c));
const remove=id=>tx('readwrite',s=>s.delete(id));
const cap=()=>Number($('limit').value)*1e9;
function candidates(rows,now){return rows.filter(c=>!c.locked&&c.end<now-30000&&c.id!==playingId).sort((a,b)=>a.start-b.start)}
async function space(extra=0){let rows=await all(),used=rows.reduce((a,c)=>a+c.size,0),max=cap();let est=await navigator.storage?.estimate?.().catch(()=>null);let free=est?.quota!=null&&est?.usage!=null?est.quota-est.usage:Infinity;for(const c of candidates(rows,Date.now())){if(used+extra<=max&&free>=extra+20e6)break;await remove(c.id);used-=c.size;free+=c.size}if(used+extra>max||free<extra+20e6)throw new Error('保存容量不足。保護済み・直近映像は削除しません。');}
async function stats(){let rows=await all(),used=rows.reduce((a,c)=>a+c.size,0),locked=rows.filter(c=>c.locked).reduce((a,c)=>a+c.size,0);$('bar').value=Math.min(1,used/cap());$('usage').textContent=`使用 ${(used/1e9).toFixed(2)} / ${cap()/1e9}GB ・保護 ${(locked/1e9).toFixed(2)}GB`;}
function ui(){updateBulk(); $('start').disabled=active||busy||!db;$('stop').disabled=!active;$('protect').disabled=!active;controls.forEach(x=>$(x).disabled=active||busy);$('rec').textContent=segment?.r.state==='recording'?'● REC':active?'切替中':'停止';}
function mime(){return ['video/mp4','video/webm;codecs=vp8,opus','video/webm'].find(t=>MediaRecorder.isTypeSupported(t))}
async function lockWake(){try{wake=await navigator.wakeLock?.request('screen');return !!wake}catch{return false}}
function createStamp(video, rawStream, fps, onFailure, night=false, burn=true) {
  const canvas=document.createElement('canvas');
  const w=video.videoWidth,h=video.videoHeight;
  if(!w||!h||typeof canvas.captureStream!=='function') throw Error('日時合成に未対応');
  canvas.width=w;
  canvas.height=h;
  const ctx=canvas.getContext('2d',{alpha:false});
  if(!ctx) throw Error('日時合成を開始できません');
  let nightApplied=false;
  if(night&&"filter" in ctx){
    try{ctx.filter="brightness(1.25)";nightApplied=ctx.filter!=="none";ctx.filter="none"}catch{}
  }
  const rate=Math.max(1,Math.min(30,Number(fps)||30)), interval=1000/rate;
  const size=Math.max(10,Math.round(Math.min(w,h)*0.038)), pad=Math.ceil(size*0.38);
  ctx.font='bold '+size+'px monospace';
  ctx.textBaseline='top';
  const labelWidth=Math.ceil(ctx.measureText('0000-00-00 00:00:00').width)+2*pad;
  const two=n=>String(n).padStart(2,'0');
  let second=-1,label='',dead=false,track,handle,timer,last=performance.now(),due=last;
  const frameMode=typeof video.requestVideoFrameCallback==='function'&&typeof video.cancelVideoFrameCallback==='function';
  function draw(){
    const vw=video.videoWidth,vh=video.videoHeight;
    if(!vw||!vh||video.readyState<2)return false;
    const scale=Math.min(w/vw,h/vh);
    const dw=vw*scale,dh=vh*scale,x=(w-dw)/2,y=(h-dh)/2;
    if(x>0.1||y>0.1){ctx.fillStyle='#000';ctx.fillRect(0,0,w,h)}
    if(nightApplied)ctx.filter="brightness(1.25)";
    ctx.drawImage(video,x,y,dw,dh);
    if(nightApplied)ctx.filter="none";
    if(!burn)return true;
    const now=Date.now();
    if(Math.floor(now/1000)!==second){
      second=Math.floor(now/1000);
      const d=new Date(now);
      label=d.getFullYear()+'-'+two(d.getMonth()+1)+'-'+two(d.getDate())+' '+two(d.getHours())+':'+two(d.getMinutes())+':'+two(d.getSeconds());
    }
    const left=Math.round(x)+pad,top=Math.round(y+dh)-size-3*pad;
    ctx.fillStyle='rgba(0,0,0,0.73)';
    ctx.fillRect(left,top,labelWidth,size+2*pad);
    ctx.fillStyle='#fff';
    ctx.fillText(label,left+pad,top+pad);
    return true;
  }
  function stop(){
    if(dead)return;
    dead=true;
    clearInterval(timer);
    if(handle!=null){
      if(frameMode)video.cancelVideoFrameCallback(handle);
      else cancelAnimationFrame(handle);
    }
    if(track){
      track.removeEventListener('ended',fail);
      track.stop();
    }
    canvas.width=canvas.height=1;
  }
  function fail(error){
    if(dead)return;
    stop();
    onFailure(error instanceof Error?error:Error('日時合成が中断しました'));
  }
  function schedule(){
    handle=frameMode?video.requestVideoFrameCallback(frame):requestAnimationFrame(frame);
  }
  function frame(now){
    if(dead)return;
    try{
      if(now+2>=due&&draw()){
        last=now;
        due=now-due>=interval?now+interval:due+interval;
      }
      schedule();
    }catch(e){fail(e)}
  }
  try{
    const stream=canvas.captureStream(rate);
    track=stream.getVideoTracks()[0];
    if(!track||track.readyState!=='live'||!draw())throw Error('日時合成の映像を取得できません');
    for(const audio of rawStream.getAudioTracks())stream.addTrack(audio);
    track.addEventListener('ended',fail);
    due=last+interval;
    schedule();
    timer=setInterval(()=>{
      if(!document.hidden&&(track.readyState!=='live'||video.paused||performance.now()-last>4000))fail();
    },1000);
    return {stream,stop,nightApplied};
  }catch(e){stop();throw e}
}

let raw=null, pipeline=null, geoId=null, geoTimer=null, geoToken=0;
const checked=id=>$(id).checked;
function stopGPS(){
  geoToken++;
  if(geoId!==null)navigator.geolocation.clearWatch(geoId);
  geoId=null;clearTimeout(geoTimer);
  $('speed').textContent='—';
  $('coords').textContent=checked('gps')?'GPS 待機中':'GPS オフ';
}
function startGPS(){
  stopGPS();
  if(!checked('gps'))return;
  const token=geoToken;
  function unavailable(label){
    if(token!==geoToken)return;
    clearTimeout(geoTimer);
    $('speed').textContent='—';$('coords').textContent=label;
  }
  unavailable('測位中');
  try{
    geoId=navigator.geolocation.watchPosition(({coords:c,timestamp})=>{
      if(token!==geoToken||!active)return;
      const age=Math.max(0,Date.now()-timestamp);
      if(!Number.isFinite(age)||age>=10000)return unavailable('測位待ち');
      clearTimeout(geoTimer);
      $('speed').textContent=Number.isFinite(c.speed)&&c.speed>=0?String(Math.round(c.speed*3.6)):'—';
      $('coords').textContent=c.latitude.toFixed(5)+', '+c.longitude.toFixed(5)+'  ±'+Math.round(c.accuracy)+'m';
      geoTimer=setTimeout(()=>unavailable('測位待ち'),10000-age);
    },e=>unavailable(e.code===1?'位置情報の許可なし':'測位できません'),
      {enableHighAccuracy:!checked('eco'),maximumAge:2000,timeout:12000});
  }catch{unavailable('GPS 利用不可')}
}
function showModes(){
  const eco=checked('eco'),night=checked('night');
  $('preview').style.filter=night?'brightness(1.25)':'none';
  $('battery').textContent=eco?'省電力 720p / 15fps':'標準';
  $('featureStatus').textContent=[
    active&&recordedShape?recordedShape+'向き録画':'',
    active&&shape()&&((shape()==='横')!==(window.innerWidth>window.innerHeight))?'画面の回転ロックを確認':'',
    checked('stamp')?(pipeline?'日時合成中':active?'日時合成不可':'日時オン'):'日時オフ',
    night?(pipeline?.nightApplied?'夜間補正中':'夜間プレビュー'):''
  ].filter(Boolean).join(' ・ ');
  if(!active)stopGPS();
}
function rawFallback(){
  pipeline?.stop();pipeline=null;stream=raw;showModes();
}
let turnTimer,recordedShape;
function shape(){
  const v=$('preview');
  return v.videoWidth&&v.videoHeight?(v.videoWidth>v.videoHeight?'横':'縦'):'';
}
function prepareVideo(){
  recordedShape=shape();
  rawFallback();
  if(checked('stamp')||checked('night')){
    try{
      pipeline=createStamp($('preview'),raw,checked('eco')?15:30,()=>{
        if(active&&pipeline)halt('映像処理が中断しました。日時と夜間補正をオフにして再開してください。')
      },checked('night'),checked('stamp'));
      stream=pipeline.stream;
      if(!checked('stamp')&&!pipeline.nightApplied)rawFallback();
    }catch{rawFallback()}
  }
  showModes();
}
function checkTurn(){
  clearTimeout(turnTimer);
  if(!active)return;
  turnTimer=setTimeout(()=>{
    if(!active||document.hidden)return;
    const next=shape();
    showModes();
    if(next&&next!==recordedShape&&segment?.r.state==='recording'){
      clearTimeout(segment.timer);
      segment.r.stop();
    }
  },350);
}
$('preview').addEventListener('resize',checkTurn);
window.addEventListener('orientationchange',checkTurn);
window.addEventListener('resize',checkTurn);
async function begin(){
  if(active||busy)return;
  busy=true;ui();
  try{
    if(!isSecureContext||!navigator.mediaDevices||!window.MediaRecorder)throw Error('HTTPSのSafariで開いてください');
    const eco=checked('eco'),fps=eco?15:30;
    cfg={seconds:Number($('seconds').value),quality:eco?720:Number($('quality').value),audio:checked('audio')};
    closePlayer();
    await navigator.storage?.persist?.().catch(()=>false);
    const short=cfg.quality,long=Math.round(short*16/9);
    const landscape=window.innerWidth>window.innerHeight;
    raw=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},
      width:{ideal:landscape?long:short},height:{ideal:landscape?short:long},
      frameRate:{ideal:fps,max:fps}},audio:cfg.audio});
    stream=raw;
    const preview=$('preview');
    preview.srcObject=raw;
    for(const t of raw.getTracks())t.addEventListener('ended',()=>{if(raw?.getTracks().includes(t))halt('カメラまたはマイクが中断されました')});
    await preview.play();
    if(!shape())await new Promise(resolve=>{
      const done=()=>{preview.removeEventListener('resize',done);resolve()};
      preview.addEventListener('resize',done);setTimeout(done,900)
    });
    const awake=await lockWake();
    if(document.hidden||!raw.active)throw Error('カメラを確認し、画面を開いた状態で開始してください');
    prepareVideo();
    active=true;started=Date.now();protectUntil=0;
    try{newSegment()}catch(e){
      if(!pipeline)throw e;
      segment=null;rawFallback();newSegment()
    }
    showModes();startGPS();
    say(awake?'録画中。画面を開いたままにしてください。':'録画中。画面ロックに注意してください。');
  }catch(e){active=false;segment=null;cleanup();say('開始できません：'+e.message)}
  finally{busy=false;ui()}
}
function newSegment(){if(!active)return;
if(shape()&&shape()!==recordedShape)prepareVideo();
let type=mime(),r;try{r=new MediaRecorder(stream,{...(type?{mimeType:type}:{}),videoBitsPerSecond:cfg.quality===1080?6000000:checked('eco')?1800000:3000000})}catch(e){if(!pipeline)throw e;rawFallback();return newSegment()}let s={r,start:Date.now(),parts:[],locked:Date.now()<=protectUntil,timer:null,failed:false};segment=s;r.ondataavailable=e=>{if(e.data.size)s.parts.push(e.data)};r.onerror=()=>{s.failed=true;halt('録画エラー。直前区間の保存を試みます。')};r.onstart=ui;r.onstop=async()=>{clearTimeout(s.timer);let end=Date.now(),blob=new Blob(s.parts,{type:r.mimeType||s.parts[0]?.type||'video/mp4'});let c={id:crypto.randomUUID(),start:s.start,end,size:blob.size,locked:s.locked||s.start<=protectUntil,blob,type:blob.type};segment=null;busy=true;ui();try{if(!blob.size)throw Error('録画データが空です');await serial(async()=>{ // 先に確保し、保存失敗を明示する。保護区間は上限超過でも保存を試みる。
try{await space(c.size)}catch(e){await put(c);throw e}await put(c)});await stats();if(s.failed)halt('録画エラー。保存した映像を確認してください。');if(active){busy=false;newSegment()}else{cleanup();if(errorMessage==='録画停止。最終区間を保存します。')say('録画を保存しました。');await render()}}catch(e){busy=false;halt('録画停止：'+e.message+'。直前区間が保存されているか確認してください。');await stats().catch(()=>{});await render().catch(()=>{})}};try{r.start()}catch(e){segment=null;if(!pipeline)throw e;rawFallback();return newSegment()}s.timer=setTimeout(()=>{if(r.state==='recording')r.stop()},cfg.seconds*1000);ui()}
function cleanup(){clearTimeout(turnTimer);recordedShape=null;
  stopGPS();pipeline?.stop();pipeline=null;
  raw?.getTracks().forEach(t=>t.stop());raw=null;stream=null;
  showModes();$('preview').srcObject=null;wake?.release().catch(()=>{});wake=null;busy=false;ui()}
function halt(message='録画停止。最終区間を保存します。'){active=false;stopGPS();$('shade').hidden=true;errorMessage=message;say(message);if(segment&&segment.r.state!=='inactive'){busy=true;clearTimeout(segment.timer);try{segment.r.stop()}catch{cleanup()}}else if(!segment&&!busy){cleanup()}ui()}
async function protect(source){if(!active)return;let now=Date.now();protectUntil=Math.max(protectUntil,now+30000);if(segment)segment.locked=true;try{await serial(async()=>{for(const c of await all())if(c.end>=now-30000&&!c.locked){const full=await getClip(c.id);full.locked=true;await put(full)}});say(source+'：前後30秒を含む区間を保護します');await stats()}catch(e){halt('保護処理失敗：'+e.message)}}
async function motion(){try{if(typeof DeviceMotionEvent==='undefined')throw Error('センサー非対応');if(typeof DeviceMotionEvent.requestPermission==='function'&&await DeviceMotionEvent.requestPermission()!=='granted')throw Error('許可されませんでした');if(!motionReady){motionReady=true;window.addEventListener('devicemotion',e=>{let a=e.acceleration;if(!a||![a.x,a.y,a.z].every(Number.isFinite))return;let g=Math.hypot(a.x,a.y,a.z)/9.80665;if(active&&g>=Number($('sensitivity').value)&&Date.now()-lastShock>2000){lastShock=Date.now();protect('衝撃検知')}})}$('motion').textContent='衝撃検知：許可済み';say('衝撃検知を許可しました。感度は停車中に確認してください。')}catch(e){$('motion').textContent='衝撃検知オフ・再試行';say('衝撃検知不可：'+e.message)}}
function closePlayer(){let p=$('player');p.pause();p.removeAttribute('src');p.load();p.hidden=true;if(playUrl)URL.revokeObjectURL(playUrl);playUrl=null;playingId=null}
let choosing=false, chosen=new Set(), visible=[], renderVersion=0;
function updateBulk(){
  const available=visible.filter(c=>!c.locked);
  const blocked=active||busy||!db||$('only').checked;
  $('bulk').hidden=$('only').checked;
  $('choose').disabled=blocked||!available.length;
  $('choose').textContent=choosing?'選択を終了':'選んで削除';
  $('pickAll').hidden=!choosing;
  $('pickAll').disabled=blocked;
  $('pickAll').textContent=chosen.size===available.length?'選択解除':'すべて選択';
  const targets=choosing?available.filter(c=>chosen.has(c.id)):available;
  $('erase').disabled=blocked||!targets.length;
  $('erase').textContent=(choosing?'選択分を削除':'未保護を全削除')+'（'+targets.length+'件）';
  $('list').inert=busy&&deleting;
  $('refresh').disabled=$('only').disabled=deleting;
}
let deleting=false;
function exitSelection(){choosing=false;chosen.clear()}
function eraseTransaction(ids){
  return new Promise((resolve,reject)=>{
    const t=db.transaction('clips','readwrite'),store=t.objectStore('clips');
    const removed=new Set();
    t.oncomplete=()=>resolve(removed);
    t.onabort=()=>reject(t.error||Error('削除を中止しました'));
    const req=store.openCursor();
    req.onsuccess=()=>{
      const cur=req.result;
      if(!cur)return;
      if(ids.has(cur.primaryKey)&&!cur.value.locked){
        cur.delete();removed.add(cur.primaryKey);
      }
      cur.continue();
    };
  });
}
async function eraseBatch(){
  if(active||busy||!db||$('only').checked||deleting)return;
  const targets=visible.filter(c=>!c.locked&&(!choosing||chosen.has(c.id)));
  if(!targets.length)return;
  const ids=new Set(targets.map(c=>c.id));
  const mb=targets.reduce((n,c)=>n+c.size,0)/1e6;
  if(!confirm('未保護の映像 '+ids.size+'件（'+mb.toFixed(1)+' MB）を削除しますか？\n保護済みの映像は残ります。削除は取り消せません。'))return;
  deleting=busy=true;ui();
  const notice=$('notice');
  notice.textContent='削除中…';
  try{
    const removed=await serial(()=>eraseTransaction(ids));
    if(removed.has(playingId))closePlayer();
    exitSelection();
    notice.textContent=removed.size+'件を削除しました。'+(removed.size<ids.size?'保護済み・削除済みの映像は除外しました。':'');
  }catch{notice.textContent='削除できませんでした。もう一度お試しください。'}
  finally{
    try{await render();await stats()}catch{notice.textContent+=' 一覧を更新してください。'}
    deleting=busy=false;ui()
  }
}
$('erase').onclick=eraseBatch;
$('choose').onclick=()=>{
  choosing=!choosing;chosen.clear();$('notice').textContent='';paint(visible)
};
$('pickAll').onclick=()=>{
  const unlocked=visible.filter(c=>!c.locked);
  chosen=chosen.size===unlocked.length?new Set():new Set(unlocked.map(c=>c.id));
  paint(visible)
};
async function render(){
  const version=++renderVersion,rows=await all();
  if(version!==renderVersion)return;
  visible=rows;
  chosen=new Set(rows.filter(c=>!c.locked&&chosen.has(c.id)).map(c=>c.id));
  if($('only').checked||!rows.some(c=>!c.locked))exitSelection();
  paint(rows)
}
function paint(rows){
  updateBulk();
rows.sort((a,b)=>b.start-a.start);$('list').replaceChildren();for(let c of rows){if($('only').checked&&!c.locked)continue;let a=document.createElement('article'),p=document.createElement('p');p.textContent=(c.locked?'🔒 ':'')+new Date(c.start).toLocaleString('ja-JP')+' ・ '+(c.size/1e6).toFixed(1)+'MB';if(choosing&&!c.locked){
 const label=document.createElement('label'),box=document.createElement('input');
 box.type='checkbox';box.checked=chosen.has(c.id);
 box.onchange=()=>{if(box.checked)chosen.add(c.id);else chosen.delete(c.id);updateBulk()};
 label.append(box,p);a.append(label);
}else a.append(p);
if(choosing){$('list').append(a);continue}
let row=document.createElement('div');row.className='row';let btn=(t,f)=>{let b=document.createElement('button');b.textContent=t;b.onclick=()=>Promise.resolve(f()).catch(e=>say(e.message));row.append(b)};btn('再生',async()=>{const full=await getClip(c.id);closePlayer();playingId=c.id;playUrl=URL.createObjectURL(full.blob);$('player').src=playUrl;$('player').hidden=false;$('player').play().catch(()=>{})});btn(c.locked?'保護解除':'保護',async()=>{await serial(async()=>{let fresh=await tx('readonly',s=>s.get(c.id));if(!fresh)return;fresh.locked=!fresh.locked;await put(fresh)});await render();await stats()});btn('書き出し',async()=>{const full=await getClip(c.id);let f=new File([full.blob],`DriveGuard-${new Date(c.start).toISOString().replaceAll(':','-')}.${c.type.includes('mp4')?'mp4':'webm'}`,{type:c.type});if(navigator.canShare?.({files:[f]})){await navigator.share({files:[f]})}else{let u=URL.createObjectURL(f),a=document.createElement('a');a.href=u;a.download=f.name;a.click();setTimeout(()=>URL.revokeObjectURL(u),60000)}});btn('削除',async()=>{if(!confirm('この映像を削除しますか？'))return;await serial(async()=>{let fresh=await tx('readonly',s=>s.get(c.id));if(fresh?.locked&&!confirm('保護済み映像です。本当に削除しますか？'))return;if(playingId===c.id)closePlayer();await remove(c.id)});await render();await stats()});a.append(row);$('list').append(a)}if(!$('list').children.length)$('list').textContent='録画映像はありません'}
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
for(const id of controls){try{let v=applyPreset && id in preset?preset[id]:localStorage.getItem('dg-'+id);if(v!==null){if($(id).type==='checkbox')$(id).checked=v==='true';else $(id).value=v}}catch{}$(id).onchange=()=>{try{localStorage.setItem('dg-'+id,$(id).type==='checkbox'?$(id).checked:$(id).value)}catch{}showModes();stats().catch(()=>{})}}
document.addEventListener('visibilitychange',()=>{if(document.hidden&&active)halt('画面切替で録画停止。最終区間の保存は保証されません。')});window.addEventListener('pagehide',()=>{if(active)halt('画面終了で録画停止')});setInterval(()=>{if(active||busy){let n=Math.floor((Date.now()-started)/1000);if(started)$('clock').textContent=[Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(v=>String(v).padStart(2,'0')).join(':')}},1000);
showModes();
let req=indexedDB.open('driveguard-web',1);req.onupgradeneeded=()=>req.result.createObjectStore('clips',{keyPath:'id'});req.onsuccess=async()=>{db=req.result;ui();say('録画開始を押してください。');await stats();await render()};req.onerror=()=>say('端末内保存を利用できません');if('serviceWorker'in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});

if(applyPreset){
  try{
    for(const [key,value] of Object.entries(preset))localStorage.setItem('dg-'+key,value);
    localStorage.setItem(presetKey,'done');
  }catch{}
}

}
