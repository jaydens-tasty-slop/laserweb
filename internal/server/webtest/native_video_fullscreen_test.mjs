import assert from 'node:assert/strict';
import test from 'node:test';
import {createNativeVideoFullscreen} from '../web/native-video-fullscreen.js';

function fixture(){
  const video=new EventTarget(),changes=[];
  let sourceActive=true;
  Object.assign(video,{readyState:2,videoWidth:3840,videoHeight:2160,webkitSupportsFullscreen:true,paused:false,
    enters:0,webkitEnterFullscreen(){this.enters++;this.dispatchEvent(new Event('webkitbeginfullscreen'));},
    webkitExitFullscreen(){this.dispatchEvent(new Event('webkitendfullscreen'));},
    play(){this.paused=false;this.dispatchEvent(new Event('play'));return Promise.resolve();},
    pause(){this.paused=true;this.dispatchEvent(new Event('pause'));},
  });
  const fullscreen=createNativeVideoFullscreen({video,isActive:()=>sourceActive,onPlaybackChange:value=>changes.push(value)});
  return {video,fullscreen,changes,stop:()=>{sourceActive=false;}};
}
test('native generated video enters iPhone fullscreen without preparing a mirror',()=>{
  const f=fixture();assert.equal(f.fullscreen.ready(),true);assert.equal(f.fullscreen.enter(),true);
  assert.equal(f.video.enters,1);assert.equal(f.fullscreen.active,true);assert.equal(f.fullscreen.snapshot().captureMode,'none');
  f.fullscreen.exit();assert.equal(f.fullscreen.active,false);
});
test('native fullscreen waits for a video player with a live output',()=>{
  const f=fixture();f.video.readyState=0;assert.equal(f.fullscreen.enter(),false);f.video.readyState=2;f.stop();
  assert.equal(f.fullscreen.enter(),false);assert.equal(f.video.enters,0);
});
test('repeated paused state updates leave the native video paused',()=>{
  const f=fixture();f.fullscreen.enter();
  f.fullscreen.syncPaused(true);f.fullscreen.syncPaused(true);
  assert.equal(f.video.paused,true);assert.deepEqual(f.changes,[]);
  f.fullscreen.syncPaused(false);
  assert.equal(f.video.paused,false);assert.deepEqual(f.changes,[]);
});
test('native playback controls reach the app while its own commands do not echo',()=>{
  const f=fixture();f.fullscreen.enter();f.video.pause();f.video.play();assert.deepEqual(f.changes,[true,false]);
  f.fullscreen.syncPaused(true);f.fullscreen.syncPaused(false);assert.deepEqual(f.changes,[true,false]);
  f.stop();f.video.pause();assert.deepEqual(f.changes,[true,false]);
});
test('clearing playback exits native fullscreen',()=>{
  const f=fixture();f.fullscreen.enter();f.fullscreen.stop();
  assert.equal(f.fullscreen.active,false);
});

function standardFixture() {
  const f = fixture(), document = new EventTarget();
  document.fullscreenEnabled = true; document.fullscreenElement = null;
  delete f.video.webkitEnterFullscreen; delete f.video.webkitExitFullscreen;
  f.video.controls = false;
  f.video.requestFullscreen = async () => {
    document.fullscreenElement = f.video; document.dispatchEvent(new Event('fullscreenchange'));
  };
  document.exitFullscreen = async () => {
    document.fullscreenElement = null; document.dispatchEvent(new Event('fullscreenchange'));
  };
  const fullscreen = createNativeVideoFullscreen({video: f.video, document,
    isActive: () => true, onPlaybackChange: paused => f.changes.push(paused)});
  return {...f, fullscreen, document};
}
test('standard fullscreen uses the video element, native controls, and the same clock', async () => {
  const f = standardFixture();
  assert.equal(await f.fullscreen.enter(), true);
  assert.equal(f.document.fullscreenElement, f.video); assert.equal(f.video.controls, true);
  assert.equal(f.fullscreen.active, true);
  f.video.pause(); f.video.play(); assert.deepEqual(f.changes, [true, false]);
  await f.fullscreen.exit();
  assert.equal(f.fullscreen.active, false); assert.equal(f.video.controls, false);
});
test('a rejected standard fullscreen request restores inline controls', async () => {
  const f = standardFixture(); f.video.requestFullscreen = async () => {throw Error('denied');};
  await assert.rejects(f.fullscreen.enter(), /denied/);
  assert.equal(f.video.controls, false); assert.equal(f.fullscreen.active, false);
});
test('document fullscreen events do not end a UIKit native fullscreen session', () => {
  const f = fixture(), document = new EventTarget(); document.fullscreenElement = null;
  const fullscreen = createNativeVideoFullscreen({video: f.video, document, isActive: () => true});
  fullscreen.enter(); document.dispatchEvent(new Event('fullscreenchange'));
  assert.equal(fullscreen.active, true);
  fullscreen.exit(); assert.equal(fullscreen.active, false);
});
