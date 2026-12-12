'use strict';
// An older cached page may load this script before the new HTML arrives.
if(!document.getElementById('output16')){
  document.getElementById('status').textContent='更新版を読み込んでいます。';
  const url=new URL(location.href);
  if(url.searchParams.get('v')!=='9'){url.searchParams.set('v','9');location.replace(url)}
  else document.getElementById('status').textContent='更新中です。少し待ってから再読み込みしてください。';
}else{
const $=id=>document.getElementById(id), controls=['limit','seconds','quality','audio','sensitivity','gps','stamp','night','eco','speedStamp','autoNight','sounds','autoCamera','matchView','portraitZoom','landscapeZoom'];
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
// The quota belongs to the whole origin. Treat it as advisory and keep a small reserve.
async function availableBytes(){
  try{
    const est=await navigator.storage?.estimate?.();
    if(Number.isFinite(est?.quota)&&est.quota>0&&Number.isFinite(est.usage))
      return Math.max(0,est.quota-est.usage-20e6);
  }catch{}
  return Infinity;
}
// Decide which clips may roll off and persist the replacement in ONE transaction.
// No async waits inside the cursor callback (transactions auto-close on Safari).
async function saveClip(c){
  if(!c?.blob?.size||c.size!==c.blob.size)throw Error('録画データが空または不完全です。');
  const free=await availableBytes(),max=cap();
  if(!Number.isFinite(max)||max<=0)throw Error('保存上限を確認してください。');
  return new Promise((resolve,reject)=>{
    const t=db.transaction('clips','readwrite'),store=t.objectStore('clips');
    const meta=[];
    let used=0,warning='',failure;
    t.oncomplete=()=>resolve(warning);
    t.onabort=()=>{
      const e=failure||t.error;
      reject(Error(e?.name==='QuotaExceededError'?'空き容量不足で保存できません。既存映像は残っています。':'録画を保存できません。既存映像は残っています。'));
    };
    t.onerror=e=>{if(!failure)failure=e.target.error};
    const r=store.openCursor();
    r.onsuccess=()=>{
      try{
        const cur=r.result;
        if(cur){
          const {id,size,locked,start,end}=cur.value;
          used+=size;
          meta.push({id,size,locked,start,end});
          cur.continue();
          return;
        }
        // Anchor the 30-second guard to the actual capture, even after a slow write.
        let reclaimed=0;
        const needed=Math.max(0,used+c.size-max,c.size-free);
        if(needed>0){
          for(const old of candidates(meta,Math.min(Date.now(),c.end))){
            store.delete(old.id);
            reclaimed+=old.size;
            if(reclaimed>=needed)break;
          }
        }
        if(reclaimed<needed)warning='直前の映像は保存しました。保存上限または空き容量を確認してください。';
        store.add(c);
      }catch(e){failure=e;t.abort()}
    };
  });
}
let statsVersion=0;
async function stats(){
  const version=++statsVersion;
  const [rows,free]=await Promise.all([all(),availableBytes()]);
  if(version!==statsVersion)return;
  const max=cap(),used=rows.reduce((n,c)=>n+c.size,0);
  const locked=rows.reduce((n,c)=>n+(c.locked?c.size:0),0);
  $('bar').value=Math.min(1,used/max);
  $('usage').textContent='使用 '+(used/1e9).toFixed(2)+' / '+max/1e9+'GB ・保護 '+(locked/1e9).toFixed(2)+'GB';
  const bps=($('eco').checked?1800000:Number($('quality').value)===1080?6000000:3000000)+($('audio').checked?128000:0);
  const time=bytes=>{
    if(bytes<=0)return '0分';
    const m=Math.floor(bytes*8/bps/60);
    return m<1?'1分未満':(m>=60?Math.floor(m/60)+'時間':'')+m%60+'分';
  };
  const total=Math.min(max,used+free);
  $('remaining').textContent='目安　上書きまで '+time(total-used)+' ・ 通常映像の保持 '+time(total-locked);
}

function ui(){updateBulk();
  $('camera').disabled=active||busy||!db;
  $('camera').textContent=opening?'カメラの起動を中止':idleStream?'カメラをオフ':'カメラをオン';
  $('start').disabled=active||busy||!db||!!opening;$('stop').disabled=!active;$('protect').disabled=!active;controls.forEach(x=>$(x).disabled=active||busy);$('rec').textContent=segment?.r.state==='recording'?'● REC':active?'切替中':'停止';}
function mime(){return ['video/mp4','video/webm;codecs=vp8,opus','video/webm'].find(t=>MediaRecorder.isTypeSupported(t))}
let audioCtx,wakeTimer;
function warn(text){
  $('alertLine').textContent=text;
  if(text)$('shade').hidden=true
}
function unlockSound(){
  if(!$('sounds').checked)return;
  try{audioCtx??=new (window.AudioContext||window.webkitAudioContext)();audioCtx.resume().catch(()=>{})}catch{}
}
function tone(kind){
  if(!$('sounds').checked||!audioCtx)return;
  try{
    (kind==='error'?[410,410,310]:kind==='start'?[620,930]:[780,520]).forEach((hz,i)=>{
      const at=audioCtx.currentTime+i*.17,o=audioCtx.createOscillator(),g=audioCtx.createGain();
      o.frequency.value=hz;g.gain.setValueAtTime(.075,at);g.gain.exponentialRampToValueAtTime(.001,at+.14);
      o.connect(g);g.connect(audioCtx.destination);o.start(at);o.stop(at+.15)
    })
  }catch{}
}
const wakeAlert='スリープ防止が無効です。画面をロックしないでください。';
async function lockWake(retry=false){
  const session=raw;
  try{
    const next=await navigator.wakeLock?.request('screen');
    if(!next)return false;
    if(!session||session!==raw||document.hidden||(retry&&!active)){next.release().catch(()=>{});return false}
    wake=next;
    next.addEventListener('release',()=>{
      if(wake!==next)return;
      wake=null;
      if(active&&!document.hidden){
        warn(wakeAlert);
        wakeTimer=setTimeout(async()=>{
          if(active&&raw===session&&!document.hidden&&!wake&&await lockWake(true)&&$('alertLine').textContent===wakeAlert)warn('')
        },3000)
      }
    },{once:true});
    return !next.released;
  }catch{return false}
}

// Only pixels available in both sensor orientations can be shared.
const output=$('output16');
let monitorTimer=null;
function cropWidth(vw,vh){
 if(!$('matchView').checked)return Math.min(vw,vh*16/9);
 const key=window.innerWidth>window.innerHeight?'landscapeZoom':'portraitZoom';
 return Math.min(vw,vh)*100/Math.min(200,Math.max(100,Number($(key).value)||100))
}
function drawCenter(ctx,video,w,h){
 const vw=video.videoWidth,vh=video.videoHeight;
 if(!vw||!vh||video.readyState<2)return;
 const sw=cropWidth(vw,vh),sh=sw*9/16;
 ctx.drawImage(video,(vw-sw)/2,(vh-sh)/2,sw,sh,0,0,w,h)
}
function alignPreview(){
 if(active||pipeline||!idleStream||document.hidden)return;
 const ctx=output.getContext('2d',{alpha:false});
 if(ctx)drawCenter(ctx,$('preview'),output.width,output.height)
}
function monitorIdle(){
 clearInterval(monitorTimer);monitorTimer=null;
 output.width=960;output.height=540;
 if(!idleStream)return;
 output.style.filter=isNightMode()?'brightness(1.25)':'none';
 alignPreview();monitorTimer=setInterval(alignPreview,80)
}
for(const name of ['loadedmetadata','resize','playing'])$('preview').addEventListener(name,alignPreview);
window.addEventListener('resize',alignPreview);
for(const key of ['landscapeZoom','portraitZoom']){
 $(key).oninput=()=>{$(key+'Value').textContent=($(key).value/100).toFixed(2)+'×';alignPreview()}
}









function createStamp(video, rawStream, fps, onFailure, night=false, burn=true) {
  const overlaySpeed=checked('gps')&&checked('speedStamp');
  const canvas=output;
  const h=cfg.quality,w=h===1080?1920:1280;
  if(!w||!h||typeof canvas.captureStream!=='function') throw Error('16:9映像処理に未対応');
  canvas.width=w;
  canvas.height=h;
  const ctx=canvas.getContext('2d',{alpha:false});
  if(!ctx) throw Error('16:9映像処理を開始できません');
  let filterSupported=false;
  if("filter" in ctx){
    try{ctx.filter="brightness(1.25)";filterSupported=ctx.filter!=="none";ctx.filter="none"}catch{}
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

    const nightApplied=night&&filterSupported;
    if(nightApplied)ctx.filter='brightness(1.25)';
    drawCenter(ctx,video,w,h);
    if(nightApplied)ctx.filter="none";
    const now=Date.now();
    const top=h-size-3*pad;
    if(overlaySpeed&&freshSpeed&&now>=freshSpeed.time&&now-freshSpeed.time<5000){
      const value=freshSpeed.text;
      const width=freshSpeed.width||(freshSpeed.width=Math.ceil(ctx.measureText(value).width)+2*pad);
      ctx.fillStyle='rgba(0,0,0,0.73)';
      ctx.fillRect(w-pad-width,top,width,size+2*pad);
      ctx.fillStyle='#fff';
      ctx.fillText(value,w-width,top+pad);
    }
    if(!burn)return true;
    if(Math.floor(now/1000)!==second){
      second=Math.floor(now/1000);
      const d=new Date(now);
      label=d.getFullYear()+'-'+two(d.getMonth()+1)+'-'+two(d.getDate())+' '+two(d.getHours())+':'+two(d.getMinutes())+':'+two(d.getSeconds());
    }
    const left=pad;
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
    onFailure(error instanceof Error?error:Error('16:9映像処理が中断しました'));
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
    if(!track||track.readyState!=='live'||!draw())throw Error('16:9映像処理の映像を取得できません');
    for(const audio of rawStream.getAudioTracks())stream.addTrack(audio);
    track.addEventListener('ended',fail);
    due=last+interval;
    schedule();
    timer=setInterval(()=>{
      if(!document.hidden&&(track.readyState!=='live'||video.paused||performance.now()-last>4000))fail();
    },1000);
    return {stream,stop,setNight(value){night=value},get nightApplied(){return night&&filterSupported}};
  }catch(e){stop();throw e}
}

let raw=null, pipeline=null, geoId=null, geoTimer=null, geoToken=0;
const checked=id=>$(id).checked;
let freshSpeed=null;
function stopGPS(){
  freshSpeed=null;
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
    clearTimeout(geoTimer);freshSpeed=null;
    $('speed').textContent='—';$('coords').textContent=label;
  }
  unavailable('測位中');
  try{
    geoId=navigator.geolocation.watchPosition(({coords:c,timestamp})=>{
      if(token!==geoToken||document.hidden)return;
      const age=Date.now()-timestamp;
      if(!Number.isFinite(age)||age<0||age>=5000)return unavailable('測位待ち');
      clearTimeout(geoTimer);
      $('speed').textContent=Number.isFinite(c.speed)&&c.speed>=0?String(Math.round(c.speed*3.6)):'—';
      freshSpeed=$('speed').textContent==='—'?null:{time:timestamp,text:$('speed').textContent+' km/h'};
      $('coords').textContent=c.latitude.toFixed(5)+', '+c.longitude.toFixed(5)+'  ±'+Math.round(c.accuracy)+'m';
      geoTimer=setTimeout(()=>unavailable('測位待ち'),5000-age);
    },e=>unavailable(e.code===1?'位置情報の許可なし':'測位できません'),
      {enableHighAccuracy:!checked('eco'),maximumAge:2000,timeout:12000});
  }catch{unavailable('GPS 利用不可')}
}
function isNightMode(){
  if(!checked('autoNight'))return checked('night');
  const hour=new Date().getHours();
  return hour>=18||hour<6;
}
let displayedNight=null;
function showModes(){
  $('adjust').hidden=!$('matchView').checked;alignPreview();
  const eco=checked('eco'),night=isNightMode();
  displayedNight=night;
  pipeline?.setNight(night);
  output.style.filter=!pipeline&&night?'brightness(1.25)':'none';
  $('battery').textContent=eco?'省電力 720p / 15fps':'標準';
  $('featureStatus').textContent=[
    checked('matchView')?'縦横共通画角':'広角優先',
    active?'横長 16:9 ・ '+cfg.quality+'p':'横長 16:9',
    checked('stamp')?(pipeline?'16:9映像処理中':active?'16:9映像処理不可':'日時オン'):'日時オフ',
    checked('speedStamp')?(checked('gps')?'速度記録オン':'速度記録にはGPSが必要'):'',
    night?(pipeline?.nightApplied?'夜間補正中':'夜間プレビュー'):checked('autoNight')?'夜間自動・昼間':''
  ].filter(Boolean).join(' ・ ');
  if(!active&&geoId===null)stopGPS();
}
function prepareVideo(){
  clearInterval(monitorTimer);monitorTimer=null;output.style.filter='none';
  pipeline=createStamp($('preview'),raw,checked('eco')?15:30,()=>{
    if(active&&pipeline)halt('16:9映像処理が中断しました。録画を確認してください。');
  },isNightMode(),checked('stamp'));
  stream=pipeline.stream;
}

// Use device-local time, including when a drive crosses either boundary.
setInterval(()=>{
  if(!document.hidden&&checked('autoNight')&&displayedNight!==isNightMode())showModes();
},1000);
function setCinema(enabled){
  document.body.classList.toggle('cinema',enabled);alignPreview();
  $('full').textContent=enabled?'元に戻す':'全画面';
  $('full').setAttribute('aria-pressed',String(enabled));
  if(enabled)window.scrollTo(0,0);
}
$('full').onclick=()=>{
  const enable=!document.body.classList.contains('cinema');
  setCinema(enable);
  if(enable){
    // CSS mode remains usable when the iPhone cannot fullscreen an HTML element.
    try{document.documentElement.requestFullscreen?.()?.catch(()=>{})}catch{}
  }else if(document.fullscreenElement){
    try{document.exitFullscreen?.()?.catch(()=>{})}catch{}
  }
};
document.addEventListener('fullscreenchange',()=>{
  if(!document.fullscreenElement)setCinema(false);
});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&!document.fullscreenElement&&document.body.classList.contains('cinema'))setCinema(false);
});

const watchedMedia=new WeakSet();
function watchMedia(media){
  if(watchedMedia.has(media))return;
  watchedMedia.add(media);
  for(const track of media.getTracks())track.addEventListener('ended',()=>{
    if(active&&raw===media)halt('カメラまたはマイクが中断されました');
    else if(idleStream===media){closeIdle();ui();say('カメラが停止しました。カメラをオンにしてください。')}
  })
}
let idleStream=null,opening=null,idleKey='',resumePreview=false,resumeGps=false;
function cameraOptions(quality,fps){
  const width=quality===1080?1920:1280;
  return {facingMode:{ideal:'environment'},width:{ideal:width},height:{ideal:width*3/4},resizeMode:{ideal:'none'},frameRate:{ideal:fps,max:fps}}
}
function closeIdle(){
  opening=null;
  const old=idleStream;idleStream=null;if(!pipeline)monitorIdle();
  if(old&&$('preview').srcObject===old)$('preview').srcObject=null;
  old?.getTracks().forEach(track=>track.stop());
  document.body.classList.remove('previewing');
}
async function openIdle(){
  if(!db||document.hidden||busy||active||idleStream||opening)return;
  const token=opening={};ui();say('カメラを起動中…');
  try{
    const eco=checked('eco'),quality=eco?720:Number($('quality').value),fps=eco?15:30;
    if(!navigator.mediaDevices?.getUserMedia)throw Error();
    const media=await navigator.mediaDevices.getUserMedia({video:cameraOptions(quality,fps),audio:false});
    if(token!==opening||document.hidden||busy||active){media.getTracks().forEach(t=>t.stop());return}
    idleStream=media;idleKey=quality+'-'+fps;
    const v=$('preview');v.srcObject=media;
    watchMedia(media);
    await v.play();monitorIdle();
    if(opening!==token)return;
    document.body.classList.add('previewing');
    say('プレビュー中。録画は始まっていません。')
  }catch{
    if(opening===token){closeIdle();say('カメラの許可を確認し「カメラをオン」で再試行してください。')}
  }finally{if(opening===token)opening=null;ui()}
}
$('camera').onclick=()=>{
  if(active||busy)return;
  if(opening||idleStream){closeIdle();ui();say('カメラを停止しました。')}
  else openIdle()
};
function resumeIdle(){
  if(document.hidden||!db||active||busy)return;
  if(resumeGps&&checked('gps'))startGPS();
  if(resumePreview)openIdle();
  resumePreview=resumeGps=false;
}
function suspendIdle(){
  if(active||segment)return;
  resumePreview=resumePreview||!!opening||!!idleStream;
  resumeGps=resumeGps||geoId!==null;
  closeIdle();stopGPS();ui()
}
async function begin(){
  if(active||busy)return;
  busy=true;ui();errorMessage='';warn('');lastCut=0;started=0;
  try{
    if(!isSecureContext||!navigator.mediaDevices||!window.MediaRecorder)throw Error('HTTPSのSafariで開いてください');
    const eco=checked('eco'),fps=eco?15:30;
    cfg={seconds:Number($('seconds').value),quality:eco?720:Number($('quality').value),audio:checked('audio')};
    closePlayer();
    await navigator.storage?.persist?.().catch(()=>false);
    if(!cfg.audio&&idleStream?.active&&idleKey===cfg.quality+'-'+fps){
      raw=idleStream;idleStream=null;document.body.classList.remove('previewing')
    }else{
      closeIdle();
      raw=await navigator.mediaDevices.getUserMedia({video:cameraOptions(cfg.quality,fps),audio:cfg.audio})
    }
    stream=null;
    const preview=$('preview');
    if(preview.srcObject!==raw)preview.srcObject=raw;
    watchMedia(raw);
    await preview.play();alignPreview();
    if(!preview.videoWidth||!preview.videoHeight)await new Promise(resolve=>{
      const done=()=>{preview.removeEventListener('resize',done);resolve()};
      preview.addEventListener('resize',done);setTimeout(done,900)
    });
    const awake=await lockWake();
    if(document.hidden||!raw.active)throw Error('カメラを確認し、画面を開いた状態で開始してください');
    prepareVideo();
    active=true;started=Date.now();protectUntil=0;
    newSegment();
    showModes();if(geoId===null)startGPS();tone('start');if(!awake)warn(wakeAlert);
    say(awake?'録画中。画面を開いたままにしてください。':'録画中。画面ロックに注意してください。');
  }catch(e){if(active)halt('開始できません：'+e.message);else{segment=null;releaseMedia();say('開始できません：'+e.message);warn('録画を開始できませんでした。');tone('error')}}
  finally{if(!segment&&!pending||active)busy=false;ui()}
}
let pending=0,finalizing=false,lastCut=0;
function newSegment(){
  if(!active)return;
  const type=mime();
  const r=new MediaRecorder(stream,{...(type?{mimeType:type}:{}),videoBitsPerSecond:cfg.quality===1080?6000000:checked('eco')?1800000:3000000});
  const s={r,start:Date.now(),parts:[],locked:Date.now()<=protectUntil,closing:false};
  segment=s;
  r.ondataavailable=e=>{if(e.data.size)s.parts.push(e.data)};
  r.onerror=()=>halt('録画エラー。直前の映像を確認してください。');
  r.onstart=()=>{if(segment===s)ui()};
  r.onstop=()=>finishSegment(s);
  try{r.start()}catch(e){segment=null;throw e}
  s.timer=setTimeout(()=>cut(s),cfg.seconds*1000);
  ui()
}
function cut(s){
  if(!s||s!==segment||s.closing)return;
  s.closing=true;clearTimeout(s.timer);clearTimeout(s.early);
  if(s.r.state!=='inactive'){
    try{s.r.stop()}catch{finishSegment(s)}
  }
}
async function finishSegment(s){
  if(segment!==s)return;
  clearTimeout(s.timer);clearTimeout(s.early);
  segment=null;pending++;
  const end=Date.now();
  if(!s.closing&&active)halt('カメラの録画が予期せず停止しました。');
  if(active&&pending>=3)halt('保存が追いつかないため停止しました。空き容量を確認してください。');
  // Start the next interval before any storage I/O.
  if(active){
    try{newSegment()}catch{halt('次の録画を開始できません。直前の映像を確認してください。')}
  }
  if(!active)releaseMedia(!errorMessage);
  try{
    const blob=new Blob(s.parts,{type:s.r.mimeType||s.parts[0]?.type||'video/mp4'});
    s.parts=[];
    if(!blob.size)throw Error('録画データが空です');
    const c={id:crypto.randomUUID(),start:s.start,end,size:blob.size,locked:s.locked||s.start<=protectUntil,blob,type:blob.type};
    const warning=await serial(()=>saveClip(c));
    if(warning)halt(warning);
    else if(c.locked&&active)say('保護映像を保存しました。録画を続けています。');
    if(active)stats().catch(()=>{})
  }catch(e){halt('保存失敗。未保存の区間があります。'+e.message)}
  finally{pending--;await settle()}
}
function releaseMedia(keep=false){
  stopGPS();pipeline?.stop();pipeline=null;
  if(keep&&checked('autoCamera')&&!document.hidden&&raw?.active&&!cfg.audio){
    idleStream=raw;idleKey=cfg.quality+'-'+(checked('eco')?15:30);
    document.body.classList.add('previewing')
  }else{
    raw?.getTracks().forEach(t=>t.stop());
    $('preview').srcObject=null
  }
  raw=null;stream=null;
  const old=wake;wake=null;old?.release().catch(()=>{});
  clearTimeout(wakeTimer);showModes();monitorIdle()
}
async function settle(){
  if(active||segment||pending||finalizing)return;
  finalizing=true;busy=true;ui();
  try{
    await queue;
    await Promise.all([render(),stats()]);
    if(!errorMessage)say(idleStream?'保存完了。カメラはオンです（未録画）。':'録画を保存しました。')
  }catch{warn('一覧を取得できません。保存状態を確認してください。')}
  finally{busy=false;finalizing=false;ui()}
}
function halt(message=''){
  const wasActive=active;
  active=false;busy=true;stopGPS();$('shade').hidden=true;
  if(message&&!errorMessage.startsWith('保存失敗')){
    errorMessage=message;warn(message);say(message);
  }else if(!errorMessage)say('録画停止。最終区間を保存します。');
  if(wasActive)tone(message?'error':'stop');
  ui();
  if(segment)cut(segment);
  else{releaseMedia();settle()}
}
function lockRecent(since){
  return new Promise((resolve,reject)=>{
    const t=db.transaction('clips','readwrite'),r=t.objectStore('clips').openCursor();
    t.oncomplete=resolve;t.onabort=()=>reject(t.error||Error('保護できませんでした'));
    r.onsuccess=()=>{
      const cursor=r.result;if(!cursor)return;
      const c=cursor.value;
      if(c.end>=since&&!c.locked){c.locked=true;cursor.update(c)}
      cursor.continue()
    }
  })
}
async function protect(source){
  if(!active||!segment)return;
  const now=Date.now(),s=segment;
  protectUntil=Math.max(protectUntil,now+30000);s.locked=true;
  say(source+'：直前の映像を保存中。以後30秒間も保護します。');
  const locking=serial(()=>lockRecent(now-30000));
  if(!s.closing&&!s.early){
    const delay=Math.max(0,s.start+1200-now,lastCut+2500-now);
    lastCut=now+delay;
    s.early=setTimeout(()=>cut(s),delay)
  }
  try{await locking}catch{halt('直前の映像を保護できませんでした。録画一覧を確認してください。')}
}

async function motion(){try{if(typeof DeviceMotionEvent==='undefined')throw Error('センサー非対応');if(typeof DeviceMotionEvent.requestPermission==='function'&&await DeviceMotionEvent.requestPermission()!=='granted')throw Error('許可されませんでした');if(!motionReady){motionReady=true;window.addEventListener('devicemotion',e=>{let a=e.acceleration;if(!a||![a.x,a.y,a.z].every(Number.isFinite))return;let g=Math.hypot(a.x,a.y,a.z)/9.80665;if(active&&g>=Number($('sensitivity').value)&&Date.now()-lastShock>2000){lastShock=Date.now();protect('衝撃検知')}})}$('motion').textContent='衝撃検知：許可済み';say('衝撃検知を許可しました。感度は停車中に確認してください。')}catch(e){$('motion').textContent='衝撃検知オフ・再試行';say('衝撃検知不可：'+e.message)}}
let playEpoch=0,playlist=[],choosing=false,chosen=new Set(),visible=[],renderVersion=0,deleting=false;
const batchButton=document.createElement('button'),continuous=document.createElement('button'),shelf=document.createElement('div');
$('bulk').append(batchButton);
continuous.textContent='連続再生（古い順）';
shelf.className='row';
$("player").before?.(continuous,shelf);
const tellGallery=text=>{$('notice').textContent=text};
function closePlayer(){
  playEpoch++;playlist=[];
  const p=$('player');p.onended=null;p.pause();p.removeAttribute('src');p.load();p.hidden=true;
  if(playUrl)URL.revokeObjectURL(playUrl);
  playUrl=null;playingId=null;continuous.textContent='連続再生（古い順）';
}
async function playClips(ids,chain=false){
  if(active||busy||!ids.length)return;
  closePlayer();
  const epoch=playEpoch,p=$('player');
  playlist=ids.slice();
  if(chain)continuous.textContent='連続再生を終了';
  async function next(){
    if(epoch!==playEpoch||busy||active)return;
    if(!playlist.length){closePlayer();tellGallery('連続再生が終了しました。');return}
    const id=playlist.shift();
    try{
      const c=await getClip(id);
      if(epoch!==playEpoch||busy||active)return;
      if(playUrl)URL.revokeObjectURL(playUrl);
      playingId=id;playUrl=URL.createObjectURL(c.blob);
      p.src=playUrl;p.hidden=false;p.onended=chain?next:null;
      tellGallery('再生：'+new Date(c.start).toLocaleString('ja-JP'));
      if(ids.length===playlist.length+1)p.scrollIntoView?.({block:'nearest'});
      try{await p.play()}catch{if(epoch===playEpoch)tellGallery('動画の再生ボタンを押してください。')}
    }catch(e){if(epoch===playEpoch){closePlayer();tellGallery(e.message)}}
  }
  await next()
}
const filteredClips=()=>visible.filter(c=>!$('only').checked||c.locked);
continuous.onclick=()=>{if($('player').onended){closePlayer();tellGallery('連続再生を終了しました。')}else playClips(filteredClips().reverse().map(c=>c.id),true)};
let exportEpoch=0,exportUrls=[];
function clearExport(){
  exportEpoch++;shelf.replaceChildren();
  exportUrls.forEach(u=>URL.revokeObjectURL(u));exportUrls=[];
}
async function exportClips(rows){
  if(active||busy||!rows.length)return;
  clearExport();
  if(rows.length>1&&rows.reduce((n,c)=>n+c.size,0)>200e6){
    tellGallery('一括書き出しは合計200 MBまでです。選択を減らしてください。');return
  }
  const epoch=exportEpoch;
  tellGallery('書き出しを準備中…');
  try{
    const files=[];
    for(const row of rows){
      const c=await getClip(row.id);
      if(epoch!==exportEpoch||active||busy)return;
      const type=(c.type||c.blob.type||'video/mp4').split(';')[0];
      const name='DriveGuard-'+new Date(c.start).toISOString().replaceAll(':','-')+'.'+(type.includes('webm')?'webm':'mp4');
      files.push(new File([c.blob],name,{type}))
    }
    function links(){
      shelf.replaceChildren();
      files.forEach((file,i)=>{
        const a=document.createElement('a');a.href=URL.createObjectURL(file);exportUrls.push(a.href);
        a.download=file.name;a.textContent=(i+1)+'件目を保存';a.style.cssText='padding:12px;color:#67e3c5';shelf.append(a)
      });
      tellGallery('保存リンクを順にタップしてください。')
    }
    const download=document.createElement('button');download.textContent='個別に保存';download.onclick=links;
    if(navigator.share&&navigator.canShare?.({files})){
      const share=document.createElement('button');share.textContent=files.length+'件を共有・保存';
      share.onclick=async()=>{
        if(active||busy||epoch!==exportEpoch)return;
        try{await navigator.share({files});if(epoch===exportEpoch){clearExport();tellGallery('共有画面を閉じました。')}}
        catch(e){if(epoch===exportEpoch&&e.name!=='AbortError')links()}
      };
      shelf.append(share,download);
      tellGallery('準備完了。共有・保存を押して保存先を選んでください。')
    }else links();
  }catch(e){if(epoch===exportEpoch)tellGallery('準備できませんでした。件数を減らすか一覧を更新してください。')}
}
batchButton.onclick=()=>exportClips(filteredClips().filter(c=>chosen.has(c.id)).reverse());
// Decode one visible thumbnail at a time, releasing each video and its URL.
const thumbQueue=new Map();
let thumbBusy=false,stopThumb=null;
const thumbObserver=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{
  for(const entry of entries){
    const node=entry.target.querySelector('.dgthumb');if(!node)continue;
    if(entry.isIntersecting&&node.isConnected)thumbQueue.set(node,node.dataset.id);
    else thumbQueue.delete(node);
  }
  pumpThumbs();
}):null;
async function pumpThumbs(){
  if(active||busy||thumbBusy||!thumbQueue.size||document.hidden)return;
  const [node,id]=thumbQueue.entries().next().value;thumbQueue.delete(node);
  thumbBusy=true;
  try{
    const c=await getClip(id);
    if(!node.isConnected||active||busy)return;
    const v=document.createElement('video'),url=URL.createObjectURL(c.blob);
    try{
      v.muted=true;v.playsInline=true;v.preload='auto';
      await new Promise(resolve=>{
        const finish=()=>{clearTimeout(timer);v.onloadeddata=v.onerror=null;resolve()};
        const timer=setTimeout(finish,4000);stopThumb=finish;
        v.onloadeddata=finish;v.onerror=finish;v.src=url+'#t=0.1';v.load();
      });
      if(!active&&!busy&&node.isConnected&&v.readyState>=2){
        const g=node.getContext('2d'),scale=Math.min(node.width/v.videoWidth,node.height/v.videoHeight);
        const w=scale*v.videoWidth,h=scale*v.videoHeight;
        g.drawImage(v,(node.width-w)/2,(node.height-h)/2,w,h);node.hidden=false;
      }
    }finally{stopThumb=null;v.removeAttribute('src');v.load();URL.revokeObjectURL(url)}
  }catch{}finally{if(node.parentElement)thumbObserver?.unobserve(node.parentElement);thumbBusy=false;setTimeout(pumpThumbs,30)}
}
function updateBulk(){
  const rows=filteredClips(),blocked=active||busy||!db;
  if(blocked){stopThumb?.();thumbQueue.clear();clearExport()}
  $('bulk').hidden=false;
  $('choose').disabled=blocked||!rows.length;
  $('choose').textContent=choosing?'選択を終了':'複数選択';
  $('pickAll').hidden=!choosing;
  $('pickAll').disabled=blocked;
  $('pickAll').textContent=chosen.size===rows.length?'選択解除':'すべて選択';
  const targets=rows.filter(c=>!c.locked&&(!choosing||chosen.has(c.id)));
  $('erase').hidden=$('only').checked;
  $('erase').disabled=blocked||!targets.length;
  $('erase').textContent=(choosing?'選択分を削除':'未保護を全削除')+'（'+targets.length+'件）';
  batchButton.hidden=!choosing;
  batchButton.disabled=blocked||!chosen.size;
  batchButton.textContent='書き出し（'+chosen.size+'件）';
  continuous.disabled=blocked||!rows.length;
  $('list').inert=blocked;
  $('refresh').disabled=$('only').disabled=blocked;
}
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
  choosing=!choosing;chosen.clear();tellGallery('');paint(visible)
};
$('pickAll').onclick=()=>{
  const rows=filteredClips();
  chosen=chosen.size===rows.length?new Set():new Set(rows.map(c=>c.id));
  paint(visible)
};
let lastOnly=false;
async function render(){
  const version=++renderVersion,rows=await all();
  if(version!==renderVersion)return;
  visible=rows.sort((a,b)=>b.start-a.start);
  if(lastOnly!==$('only').checked){exitSelection();closePlayer();lastOnly=$('only').checked}
  const filtered=filteredClips();
  chosen=new Set(filtered.filter(c=>chosen.has(c.id)).map(c=>c.id));
  if(!filtered.length)exitSelection();
  paint(visible)
}
function paint(rows){
  clearExport();thumbObserver?.disconnect();thumbQueue.clear();stopThumb?.();
  updateBulk();$('list').replaceChildren();
  for(const c of rows){
    if($('only').checked&&!c.locked)continue;
    const a=document.createElement('article'),p=document.createElement('p');
    p.textContent=(c.locked?'🔒 ':'')+new Date(c.start).toLocaleString('ja-JP')+' ・ '+(c.size/1e6).toFixed(1)+'MB';
    const head=document.createElement(choosing?'label':'div');head.className='row';
    if(choosing){
      const box=document.createElement('input');
      box.type='checkbox';box.checked=chosen.has(c.id);
      box.onchange=()=>{clearExport();if(box.checked)chosen.add(c.id);else chosen.delete(c.id);updateBulk()};
      head.append(box);
    }
    if(thumbObserver){
      const canvas=document.createElement('canvas');canvas.className='dgthumb';canvas.width=192;canvas.height=108;
      canvas.dataset.id=c.id;canvas.hidden=true;
      head.append(canvas);thumbObserver.observe(head);

    }
    head.append(p);a.append(head);$('list').append(a);
    if(choosing)continue;
    const row=document.createElement('div');row.className='row';
    function button(title,action){
      const b=document.createElement('button');b.textContent=title;
      b.onclick=()=>{if(!busy&&!active)Promise.resolve(action()).catch(e=>tellGallery(e.message))};
      row.append(b)
    }
    button('再生',()=>playClips([c.id]));
    button(c.locked?'保護解除':'保護',async()=>{
      await serial(()=>tx('readwrite',s=>{
        const q=s.get(c.id);
        q.onsuccess=()=>{const current=q.result;if(current&&current.locked===c.locked){current.locked=!current.locked;s.put(current)}};
      }));
      await render();await stats()
    });
    button('書き出し',()=>{exportClips([c]);$('notice').scrollIntoView?.({block:'nearest'})});
    button('削除',async()=>{
      if(!confirm('この映像を削除しますか？'))return;
      if(c.locked&&!confirm('保護済み映像です。本当に削除しますか？'))return;
      await serial(()=>tx('readwrite',s=>{
        const q=s.get(c.id);
        q.onsuccess=()=>{if(q.result&&q.result.locked===c.locked)s.delete(c.id)};
      }));
      if(playingId===c.id)closePlayer();
      await render();await stats()
    });
    a.append(row)
  }
  if(!$('list').children.length)$('list').textContent='録画映像はありません'
}

$('motion').textContent='衝撃検知：録画開始時に許可';
$('start').onclick=async()=>{
  if(active||busy||!db)return;
  unlockSound();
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
try{
  if(localStorage.getItem('dg-launch-v22')!=='done'){
    localStorage.setItem('dg-gps','true');localStorage.setItem('dg-launch-v22','done')
  }
}catch{}
for(const id of controls){try{let v=applyPreset && id in preset?preset[id]:localStorage.getItem('dg-'+id);if(v!==null){if($(id).type==='checkbox')$(id).checked=v==='true';else $(id).value=v}}catch{}$(id).onchange=()=>{try{localStorage.setItem('dg-'+id,$(id).type==='checkbox'?$(id).checked:$(id).value)}catch{}if(id==='gps'||id==='eco')startGPS();
if(id==='autoCamera'){if(checked(id))openIdle();else{closeIdle();ui();say('カメラの自動起動はオフです。')}}
showModes();stats().catch(()=>{})}}
document.addEventListener('visibilitychange',()=>{if(!document.hidden){resumeIdle();return}if(!active){suspendIdle();return}halt('画面切替で録画停止。最終区間の保存は保証されません。')});window.addEventListener('pageshow',resumeIdle);window.addEventListener('pagehide',()=>{if(active)halt('画面終了で録画停止');else suspendIdle()});setInterval(()=>{if(active){let n=Math.floor((Date.now()-started)/1000);if(started)$('clock').textContent=[Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(v=>String(v).padStart(2,'0')).join(':')}},1000);
$('portraitZoom').oninput();$('landscapeZoom').oninput();showModes();
let req=indexedDB.open('driveguard-web',1);req.onupgradeneeded=()=>req.result.createObjectStore('clips',{keyPath:'id'});req.onsuccess=async()=>{db=req.result;ui();say('録画開始を押してください。');resumeGps=checked('gps');resumePreview=checked('autoCamera');resumeIdle();try{await stats();await render()}catch{warn('保存領域を読み込めません。')}};req.onerror=()=>say('端末内保存を利用できません');if('serviceWorker'in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});

if(applyPreset){
  try{
    for(const [key,value] of Object.entries(preset))localStorage.setItem('dg-'+key,value);
    localStorage.setItem(presetKey,'done');
  }catch{}
}

}





