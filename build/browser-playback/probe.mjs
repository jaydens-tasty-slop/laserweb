import {createNativeVideoOutput} from '/app/native-video-output.js';
import {createBundledVideoOutput} from '/app/bundled-video-output.js';
import {encodePCM} from './audio-codec-probe.mjs';
const video=document.querySelector('#video'),canvas=document.querySelector('#canvas');
const result={userAgent:navigator.userAgent,crossOriginIsolated};
const parameters=new URLSearchParams(location.search);
const fullscreenRequested=parameters.get('fullscreen')==='1';
let fullscreenEntered=false;
const isVideoFullscreen=()=>document.fullscreenElement===video||video.webkitDisplayingFullscreen===true;
video.addEventListener('webkitbeginfullscreen',()=>{fullscreenEntered=true;});
document.addEventListener('fullscreenchange',()=>{if(isVideoFullscreen())fullscreenEntered=true;});
function fullscreenReady(){if(fullscreenRequested)globalThis.__playbackFullscreenReady=true;}
function fullscreenResult(){
 if(fullscreenRequested){
  result.fullscreen={entered:fullscreenEntered||isVideoFullscreen(),active:isVideoFullscreen(),element:fullscreenEntered||isVideoFullscreen()?'VIDEO':null,canvasMirror:false};
  if(!result.fullscreen.entered)throw Error('Native video fullscreen was not entered');
 }
}
async function capabilities(){
 const names=['MediaStreamTrackGenerator','VideoTrackGenerator','VideoFrame','VideoDecoder','AudioEncoder','AudioData','MediaSource','ManagedMediaSource'];
 result.window=Object.fromEntries(names.map(n=>[n,typeof globalThis[n]]));
 const workerURL=URL.createObjectURL(new Blob([`postMessage(Object.fromEntries(${JSON.stringify(names)}.map(n=>[n,typeof globalThis[n]])))`],{type:'text/javascript'}));
 const worker=new Worker(workerURL);
 result.worker=await new Promise((resolve,reject)=>{worker.onmessage=e=>resolve(e.data);worker.onerror=reject;setTimeout(()=>reject(Error('worker capability timeout')),3000);});
 worker.terminate();URL.revokeObjectURL(workerURL);
 const types=['video/mp4; codecs="avc1.640028, mp4a.40.2"','video/mp4; codecs="hvc1.2.4.L153.B0, mp4a.40.2"','video/mp4; codecs="avc1.640028, opus"','video/mp4; codecs="hvc1.2.4.L153.B0, opus"','video/mp4; codecs="hev1.2.4.L153.B0, ac-3"','video/mp4; codecs="hvc1.2.4.H153.90, fpcm"','video/mp4; codecs="hvc1.2.4.H153.90, ipcm"','video/webm; codecs="vp9, opus"','audio/mp4; codecs="mp4a.40.2"'];
 const Source=globalThis.ManagedMediaSource??globalThis.MediaSource;
 result.mediaSource=Object.fromEntries(types.map(t=>[t,Source?.isTypeSupported(t)??false]));
 result.mediaSourceAPI=Source?.name??'unavailable';
 result.audioEncoder={};
 for(const codec of ['mp4a.40.2','opus']){
  try{result.audioEncoder[codec]=typeof AudioEncoder==='function'&&(await AudioEncoder.isConfigSupported({codec,sampleRate:48000,numberOfChannels:2,bitrate:128000})).supported;}catch(e){result.audioEncoder[codec]=e.name;}
 }
}
async function native(){
 canvas.width=3840;canvas.height=2160;
 const ctx=canvas.getContext('2d',{alpha:false});
 const diagnostics=[];
 const source=parameters.get('source')==='static-frame'?'static-frame':'canvas';
 const stages={waiting:[],raster:[],frameCreation:[],write:[]};
 let presented=0;
 const output=createNativeVideoOutput({video,canvas,onPresented:n=>presented+=n,onDiagnostic:(stage,data)=>diagnostics.push({stage,...data})});
 result.available=output.available();
 if(!result.available){result.outcome='canvas-fallback';return;}
 let submitted=0,late=0,peakPending=0;
 const rate=Number(new URLSearchParams(location.search).get('rate')??24);
 // Establish the generated track before measuring pacing or changing display size.
 ctx.fillStyle='black';ctx.fillRect(0,0,3840,2160);
 // Reuse an already created surface to separate window timer throttling from
 // canvas raster/readback cost during Safari's native fullscreen.
 const staticFrame=source==='static-frame'?new VideoFrame(canvas,{timestamp:0,duration:Math.round(1e6/rate)}):null;
 try {
 const priming=new VideoFrame(canvas,{timestamp:0,duration:Math.round(1e6/rate)});
 let primed;
 try{primed=await output.present(priming,0);}finally{priming.close();}
 if(!primed){result.available=false;result.outcome='canvas-fallback';output.stop();return;}
 for(let i=0;i<100&&presented===0;i++)await new Promise(resolve=>setTimeout(resolve,10));
 if(presented===0)throw Error('Generated video did not present its priming frame');
 fullscreenReady();
 if(fullscreenRequested){
  for(let i=0;i<200&&!isVideoFullscreen();i++)await new Promise(resolve=>setTimeout(resolve,50));
  fullscreenResult();
 }
 presented=0;
 const initialQuality=video.getVideoPlaybackQuality();
 const started=performance.now();
 for(let i=0;i<rate*8;i++){
  const target=started+i*1000/rate;
  let stage=performance.now();
  await new Promise(r=>setTimeout(r,Math.max(0,target-performance.now())));
  stages.waiting.push(performance.now()-stage);
  if(performance.now()-target>1000/rate)late++;
  stage=performance.now();
  if(source==='canvas'){
   ctx.fillStyle=i%2?'#225591':'#bb431b';ctx.fillRect(0,0,3840,2160);
   ctx.fillStyle='white';ctx.font='180px sans-serif';ctx.fillText(String(i),80,240);
  }
  stages.raster.push(performance.now()-stage);stage=performance.now();
  const frame=new VideoFrame(staticFrame??canvas,{timestamp:Math.round((i+1)*1e6/rate),duration:Math.round(1e6/rate)});
  stages.frameCreation.push(performance.now()-stage);stage=performance.now();
  try{const writing=output.present(frame,(i+1)/rate);peakPending=Math.max(peakPending,output.pending);await writing;submitted++;}finally{frame.close();}
  stages.write.push(performance.now()-stage);
 }
 await new Promise(r=>setTimeout(r,150));
 const elapsed=(performance.now()-started)/1000;
 const quality=video.getVideoPlaybackQuality();
 const timing=Object.fromEntries(Object.entries(stages).map(([name,values])=>{
  const ordered=values.slice().sort((a,b)=>a-b);
  return [name,{totalMilliseconds:values.reduce((a,b)=>a+b,0),medianMilliseconds:ordered[Math.floor(ordered.length/2)],p95Milliseconds:ordered[Math.floor(ordered.length*.95)],maximumMilliseconds:ordered.at(-1)}];
 }));
 result.native={source,timing,submitted,presented,elapsed,displayFPS:presented/elapsed,late,peakPending,quality:{total:quality.totalVideoFrames-initialQuality.totalVideoFrames,dropped:quality.droppedVideoFrames-initialQuality.droppedVideoFrames,corrupted:quality.corruptedVideoFrames-initialQuality.corruptedVideoFrames},width:video.videoWidth,height:video.videoHeight,diagnostics};
 fullscreenResult();
 }finally{
  staticFrame?.close();output.stop();result.closed={srcObject:video.srcObject,videoHidden:video.hidden,canvasHidden:canvas.hidden,pending:output.pending};
 }
}
async function audioEncode(){
 const codec=parameters.get('audioCodec')??'opus';
 if(!['opus','mp4a.40.2'].includes(codec))throw Error('Unsupported encoder probe codec');
 const roundTrip=parameters.get('roundTrip')==='1';
 const workerURL=URL.createObjectURL(new Blob([`(${encodePCM.toString()})(${JSON.stringify(codec)},${roundTrip})`],{type:'text/javascript'}));
 const worker=new Worker(workerURL);
 let timeout;
 try{
  result.audioEncoding=await new Promise((resolve,reject)=>{
   timeout=setTimeout(()=>reject(Error('PCM audio encoder timeout')),30000);
   worker.onmessage=event=>event.data.error?reject(Error(event.data.error)):resolve(event.data);
   worker.onerror=event=>reject(Error(event.message));
  });
  if(!result.audioEncoding.available)result.outcome='unsupported';
  else if(!result.audioEncoding.monotonic||result.audioEncoding.peakQueue>8||result.audioEncoding.outputPackets<1)throw Error('PCM encoder violated its timestamp or queue contract');
 }finally{clearTimeout(timeout);worker.terminate();URL.revokeObjectURL(workerURL);}
}
function fragmentedMP4(bytes){
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 const starts=[];
 for(let offset=0;offset<bytes.byteLength;){
  let size=view.getUint32(offset);
  const kind=String.fromCharCode(...bytes.subarray(offset+4,offset+8));
  if(size===1){const n=view.getBigUint64(offset+8);if(n>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Oversized MP4 box');size=Number(n);}
  if(size<8||offset+size>bytes.byteLength)throw Error('Malformed MP4 box');
  if(kind==='moof')starts.push(offset);
  offset+=size;
 }
 if(starts.length===0)throw Error('Fixture has no media fragments');
 return {initialization:bytes.subarray(0,starts[0]),fragments:starts.map((start,index)=>bytes.subarray(start,starts[index+1]??bytes.byteLength))};
}
async function bundled(){
 globalThis.__playbackProgress='fetching-fixture';
 const fixtureName=new URLSearchParams(location.search).get('fixture')??'hevc-24-aac';
 const manifest=await(await fetch('/fixtures/manifest.json')).json();
 const fixture=manifest[fixtureName];if(!fixture)throw Error('Unknown fixture '+fixtureName);
 result.fixture=fixture;
 const bytes=new Uint8Array(await(await fetch('/fixtures/'+fixture.file)).arrayBuffer());
 const segments=fragmentedMP4(bytes);
 const diagnostics=[],videoPulses=[],audioPulses=[];
 let previousDisplay=null,presented=0,previousWhite=false,phase='startup';
 let countedFrames=0,countedMilliseconds=0;
 const measureSync=parameters.get('sync')==='1';
 const pixel=measureSync?new OffscreenCanvas(1,1):null,pixelContext=pixel?.getContext('2d',{willReadFrequently:true});
 let audioContext=null,sourceNode=null,observer=null,audioHeartbeat=null;
 video.volume=0.15;
 const output=createBundledVideoOutput({video,canvas,maximumAheadSeconds:3,onDiagnostic:(stage,data)=>diagnostics.push({stage,...data}),onPresented:(count,metadata)=>{
  presented+=count;
  if(previousDisplay!==null&&previousDisplay.phase===phase&&['playing','resumed','seeked'].includes(phase)){
   const interval=metadata.expectedDisplayTime-previousDisplay.time;
   if(interval>0){countedFrames+=count;countedMilliseconds+=interval;}
  }
  previousDisplay={time:metadata.expectedDisplayTime,phase};
  if(measureSync){
   pixelContext.drawImage(video,0,0,1,1);
   const rgba=pixelContext.getImageData(0,0,1,1).data;
   const white=(rgba[0]+rgba[1]+rgba[2])/3>230;
   if(white&&!previousWhite)videoPulses.push({mediaTime:metadata.mediaTime,expectedDisplayTime:metadata.expectedDisplayTime});
   previousWhite=white;
  }
 }});
 result.available=output.available(fixture.mimeType);
 if(!result.available){result.outcome='unsupported';return;}
 let endedResolve,endedReject;
 const ended=new Promise((resolve,reject)=>{endedResolve=resolve;endedReject=reject;});
 ended.catch(()=>{});
 const onEnded=()=>endedResolve();
 const onError=()=>endedReject(Error('Media element error '+video.error?.code));
 video.addEventListener('ended',onEnded,{once:true});video.addEventListener('error',onError,{once:true});
 let timeout;
 try{
  if(measureSync){
  audioContext=new AudioContext({latencyHint:'interactive'});
  await audioContext.audioWorklet.addModule('audio-probe-worklet.js');
  observer=new AudioWorkletNode(audioContext,'pulse-observer');
  sourceNode=audioContext.createMediaElementSource(video);
  sourceNode.connect(observer);observer.connect(audioContext.destination);
  observer.port.onmessage=event=>{
   if(event.data.kind==='heartbeat'){audioHeartbeat=event.data;return;}
   const at=performance.now(),time=event.data.audioTime;
   const timestamp=audioContext.getOutputTimestamp?.();
   const valid=Number.isFinite(timestamp?.contextTime)&&Number.isFinite(timestamp?.performanceTime)&&timestamp.performanceTime>0&&at-timestamp.performanceTime<1000;
   const deadline=valid?timestamp.performanceTime+(time-timestamp.contextTime)*1000:at+(time-audioContext.currentTime+(audioContext.outputLatency??0))*1000;
   audioPulses.push({mediaTime:video.currentTime,expectedOutputTime:deadline,clock:valid?'output-timestamp':'processing-clock'});
  };
  globalThis.__playbackProgress='opening-audio-context';
  globalThis.__playbackResumeAudio=()=>audioContext.resume();
  await audioContext.resume();
  }
  globalThis.__playbackProgress='opening-media-source';
  await output.start({mimeType:fixture.mimeType,durationSeconds:fixture.seconds});
  globalThis.__playbackProgress='appending-initialization';
  await output.append(segments.initialization);
  globalThis.__playbackProgress='playing';
  const producer=(async()=>{for(const fragment of segments.fragments)await output.append(fragment);await output.finish();})();
  producer.catch(endedReject);
  const wait=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
  fullscreenReady();
  if(fullscreenRequested){
   for(let i=0;i<200&&!isVideoFullscreen();i++)await wait(50);
   fullscreenResult();
  }
  phase='playing';
  for(let i=0;i<100&&video.currentTime<1.5;i++)await wait(50);
  if(video.currentTime<1.5)throw Error('Native media clock did not advance');
  phase='paused';video.pause();const pausedAt=video.currentTime;const pausedFrames=presented;await wait(300);
  result.pause={timeDelta:video.currentTime-pausedAt,extraFrames:presented-pausedFrames};
  if(Math.abs(result.pause.timeDelta)>0.05||result.pause.extraFrames>2)throw Error('Native playback did not pause');
  await video.play();phase='resumed';
  for(let i=0;i<100&&video.buffered.end(video.buffered.length-1)<6;i++)await wait(50);
  const seeking=new Promise(resolve=>video.addEventListener('seeked',resolve,{once:true}));
  phase='seeking';video.currentTime=5;await seeking;phase='seeked';result.seek={currentTime:video.currentTime};
  if(Math.abs(result.seek.currentTime-5)>0.1)throw Error('Native playback did not seek to the requested time');
  timeout=setTimeout(()=>endedReject(Error('Native playback did not reach EOF')),(fixture.seconds+5)*1000);
  await ended;await producer;
  const expectedVideo=fixture.streams.find(stream=>stream.codec_type==='video');
  if(presented===0||video.videoWidth!==expectedVideo.width||video.videoHeight!==expectedVideo.height)throw Error('Encoded playback reached EOF without the expected video');
  const quality=video.getVideoPlaybackQuality();
  const fps=countedMilliseconds>0?countedFrames*1000/countedMilliseconds:null;
  const offsets=[],pairs=[];
  for(const audio of audioPulses){
   const nearby=videoPulses.filter(p=>Math.abs(p.mediaTime-audio.mediaTime)<0.2);
   const match=nearby.sort((a,b)=>Math.abs(a.mediaTime-audio.mediaTime)-Math.abs(b.mediaTime-audio.mediaTime))[0];
   if(match&&match.mediaTime>=0.9){
    const offset=match.expectedDisplayTime-audio.expectedOutputTime;
    offsets.push(offset);pairs.push({mediaTime:match.mediaTime,milliseconds:offset});
   }
  }
  const sorted=offsets.slice().sort((a,b)=>a-b);
  result.bundled={presented,displayFPS:fps,quality:{total:quality.totalVideoFrames,dropped:quality.droppedVideoFrames,corrupted:quality.corruptedVideoFrames},currentTime:video.currentTime,ended:video.ended,width:video.videoWidth,height:video.videoHeight,audioTracks:video.audioTracks?Array.from(video.audioTracks,t=>({enabled:t.enabled,kind:t.kind})):null,audioDecodedBytes:video.webkitAudioDecodedByteCount??null,segments:segments.fragments.length,output:output.snapshot(),diagnostics};
  fullscreenResult();
  result.sync=measureSync?{method:'flash rVFC expectedDisplayTime minus audio pulse output deadline; positive means video later',physicalOutputMeasured:false,audioRoutedThroughWebAudio:true,audioContextState:audioContext.state,audioContextTime:audioContext.currentTime,audioHeartbeat,audioBaseLatency:audioContext.baseLatency,audioOutputLatency:audioContext.outputLatency,videoPulses,audioPulses,pairs,offsetsMilliseconds:offsets,medianMilliseconds:sorted.length?sorted[Math.floor(sorted.length/2)]:null,rangeMilliseconds:sorted.length?[sorted[0],sorted.at(-1)]:null}:{instrumented:false,audioOutput:'native-media-element'};
  if(measureSync&&pairs.length<2)throw Error('Sync probe did not observe both video flashes and audio pulses');
 }finally{
  if(timeout!==undefined)clearTimeout(timeout);
  video.removeEventListener('ended',onEnded);video.removeEventListener('error',onError);
  output.stop();observer?.disconnect();sourceNode?.disconnect();await audioContext?.close();
  delete globalThis.__playbackResumeAudio;
  result.closed={src:video.getAttribute('src'),srcObject:video.srcObject,videoHidden:video.hidden,canvasHidden:canvas.hidden,pending:output.snapshot().pending};
 }
}
try{
 await capabilities();
 const mode=new URLSearchParams(location.search).get('mode');
 if(mode==='native')await native();
 if(mode==='bundled')await bundled();
 if(mode==='audio-encode')await audioEncode();
 result.outcome??='success';
}catch(e){result.outcome='error';result.error={name:e.name,message:e.message,stack:e.stack};}
document.querySelector('#result').textContent=JSON.stringify(result,null,2);
globalThis.__playbackReport=result;
await fetch('/report',{method:'POST',body:JSON.stringify(result)});
