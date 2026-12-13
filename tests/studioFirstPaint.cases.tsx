import assert from "node:assert/strict";
import { dom, frames } from "./studioFirstPaint.dom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import VisualizerStudioPanel from "../src/components/composition/VisualizerStudioPanel";
import { useVisualizerStudioStore } from "../src/stores/visualizerStudioStore";
import { VisualizerDock } from "../src/components/composition/VisualizerDock";
import { useSidePanels } from "../src/lib/sidePanels";
import { DrawerHost } from "../src/components/drawer/Drawer";
import { VisualizerPopup } from "../src/components/player/VisualizerPopup";
import { useVisualizerPopup } from "../src/lib/visualizerPopup";

let resolveAnalysis!: (value: unknown) => void;
let resolveLyrics!: (value: unknown) => void;
const fixture = {
  analysis: new Promise(resolve => { resolveAnalysis = resolve; }),
  lyrics: new Promise(resolve => { resolveLyrics = resolve; }),
  draws: [] as { time: number; timeline: { values: Uint16Array } }[],
  clock: { trackId:42, ready:true, fresh:true, playing:false, currentTime:30 },
  listeners: new Set<() => void>(),
  panelReads: 0,
  prepares: 0, imageLoads: 0, analyses: 0,
  session: { trackId: 42 as number | null }, commands: [] as any[], plays: [] as any[],
  windows: [] as any[],
  cover: true,
  playing: null as any,
};
Object.assign(globalThis, { studioTest: fixture });
const root = createRoot(document.getElementById("root")!);
const wait = (ms:number) => new Promise(resolve=>setTimeout(resolve,ms));
let lastFrameTime = 0;
const step = (time:number) => { lastFrameTime=time; const pending=[...frames.values()]; frames.clear(); pending.forEach(f=>f(time)); };
const track = { id:42,title:"Test",artist:"",album:"",filename:"test.wav",path:"/test.wav",duration:180 } as any;
(async () => {
  try {
    await act(async()=> { root.render(<VisualizerStudioPanel inlineTrack={track} showDetails={false}/>); await wait(30); });
    await act(async()=> { await wait(30); });
    const firstCanvas = document.querySelector("canvas");
    assert.ok(firstCanvas, `artwork must appear while both lyrics and global analysis remain pending: ${document.body.innerHTML}`);
    assert.ok(fixture.draws.length > 0);
    assert.ok(fixture.draws.at(-1)!.timeline.values.every(v=>v===0),"the stand-in timeline is silent");
    await act(async()=> { await wait(270); });
    await act(async()=> { resolveAnalysis({ signature:"test",timeline:{version:2,sample_rate:22050,sample_count:180*22050,fps:60,bands:1,values:Uint16Array.of(32768,19661,13107,0)}}); await wait(0); });
    assert.equal(document.querySelector("canvas"),firstCanvas,"analysis arrival must retain the canvas node");
    step(performance.now()+300);
    const settled = fixture.draws.length;
    await act(async()=> { await wait(280); });
    assert.equal(fixture.draws.length,settled,"parked clock must not redraw on the 125ms session timer");
    await act(async()=> { resolveLyrics({lrc:"[00:00]line",translated_lrc:""}); await wait(0); });
    assert.equal(document.querySelector("canvas"),firstCanvas,"late metadata must not unmount the visible scene");
    step(performance.now()+300);
    await act(async()=> { fixture.clock.playing=true; fixture.listeners.forEach(f=>f()); });
    const before=fixture.draws.length, start=Math.max(performance.now(),lastFrameTime)+40;
    for(let i=1;i<=120;i++) { fixture.clock.currentTime=30+i/120; step(start+i*1000/120); }
    const drawn=fixture.draws.length-before;
    assert.ok(drawn>=28 && drawn<=31,`120Hz display should draw about 30 preview frames, got ${drawn}`);
    await act(async()=> { fixture.listeners.forEach(f=>f()); await wait(140); });
    const panelReads = fixture.panelReads;
    for (let i=0;i<3;i++) await act(async()=> { fixture.clock.currentTime+=.25; fixture.listeners.forEach(f=>f()); await wait(140); });
    assert.equal(fixture.panelReads,panelReads,"position ticks should only rerender transport controls, not the whole settings panel");
    const preparedCount=fixture.prepares, images=fixture.imageLoads, analyses=fixture.analyses;
    await act(async()=> { fixture.clock.ready=false; fixture.session.trackId=null; fixture.listeners.forEach(f=>f()); });
    assert.equal(document.querySelector('canvas'),firstCanvas,'a same-song deck gap must retain the visible canvas');
    const slider=document.querySelector('[role="slider"]')!;
    for (const key of ['End','Home','ArrowRight']) await act(async()=> {
      slider.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key,bubbles:true}));
    });
    assert.equal(fixture.plays.length,0,'seeking while the previous seek is landing must never reload the song');
    assert.equal(fixture.commands.filter(c=>c.type==='seek').length,3);
    await act(async()=> { fixture.session.trackId=42; fixture.clock.ready=true;fixture.clock.currentTime=100;fixture.listeners.forEach(f=>f());await wait(300); });
    step(Math.max(performance.now(),lastFrameTime)+500);
    assert.equal(document.querySelector('canvas'),firstCanvas);
    assert.equal(fixture.prepares,preparedCount,'same-song seek must not rebuild the scene');
    assert.equal(fixture.imageLoads,images,'same-song seek must not reload pictures');
    assert.equal(fixture.analyses,analyses,'same-song seek must not rerun audio analysis');
    Object.defineProperty(document,"hidden",{configurable:true,value:true});
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    assert.equal(frames.size,0,"background preview must cancel animation callbacks");
    // ---- The configuration is an app of the main window's right column, on the desktop too.
    const editor = () => useVisualizerStudioStore.getState();
    const dock = createRoot(document.getElementById("dock")!);
    const host = document.getElementById("dock")!;
    Object.assign(dom.window, { __TAURI_INTERNALS__: {}, kdj: { platform: "darwin" } });
    const raisedBefore = useSidePanels.getState().raised.token;
    await act(async()=> {
      root.render(null);
      dock.render(<VisualizerDock/>);
      editor().open(track);
      await wait(60);
    });
    await act(async()=> { await wait(30); });
    assert.equal(fixture.windows.length,0,'opening the configuration must not ask for a separate window');
    assert.equal(editor().track?.id,42);
    assert.equal(editor().inlineSettings,false);
    assert.deepEqual([useSidePanels.getState().raised.id,useSidePanels.getState().raised.token],['visualizer',raisedBefore+1],'opening brings the column app forward');
    assert.ok(host.querySelector('.kd-viz-dock .kd-aside-head-title')?.textContent?.includes('可视化配置'));
    assert.ok(host.querySelector('.kd-viz-preview canvas'),`the picture sits in the column app: ${host.innerHTML.slice(0,400)}`);
    assert.equal(document.querySelector('[role="dialog"][aria-label="可视化预览小窗"]'),null,'the picture must not pop out by itself');
    assert.equal(fixture.plays.length,0,'editing the playing song must preserve its transport');
    await act(async()=> { editor().open(track); });
    assert.equal(useSidePanels.getState().raised.token,raisedBefore+2,'asking again raises the app');
    // Every continuous parameter is a slider that shows its value and returns to its default.
    const sliders=[...host.querySelectorAll<HTMLInputElement>('.kd-viz-settings .kd-slider input[type="range"]')];
    assert.ok(sliders.length>=5,`sliders: ${sliders.length}`);
    assert.equal(host.querySelector('.kd-dj-arcknob'),null);
    const split=host.querySelector<HTMLInputElement>('.kd-slider input[type="range"]')!;
    const readout=()=>split.closest('.kd-slider')!.querySelector('.kd-slider-value')!;
    assert.equal(readout().textContent,'61.5%');
    assert.equal((readout() as HTMLButtonElement).disabled,true,'nothing to reset at the default');
    // react-dom is loaded before this file installs the DOM globals, so it does not listen for
    // `input` here; hand the change to the slider's own handler.
    const props=(split as any)[Object.keys(split).find(key=>key.startsWith('__reactProps$'))!];
    await act(async()=> { props.onChange({ currentTarget:{ value:'30' } }); });
    assert.equal(readout().textContent,'30%');
    await act(async()=> { await wait(340); split.dispatchEvent(new dom.window.MouseEvent('dblclick',{bubbles:true})); });
    assert.equal(readout().textContent,'61.5%','double-click returns to the default');
    await act(async()=> { host.querySelector<HTMLElement>('[aria-label="撤销"]')!.click(); });
    assert.equal(readout().textContent,'30%','slider edits join the undo history');
    // Closing goes through the editor's own guard; the app keeps its content while sliding out.
    // No IndexedDB here: the editor asks before discarding what it could not save.
    (dom.window as any).confirm = () => true;
    await act(async()=> { host.querySelector<HTMLElement>('[aria-label="关闭可视化配置"]')!.click(); await wait(60); });
    assert.equal(editor().track,null,'the close control closes the app');
    assert.ok(host.querySelector('.kd-viz-settings'),'a closed app keeps showing what it showed');
    // A song that is not playing: opening its configuration leaves the transport alone.
    await act(async()=> { editor().open({ ...track, id:43, title:'Other' }); await wait(60); });
    assert.equal(fixture.plays.length,0,'opening the configuration must not load another song');
    assert.equal(fixture.windows.length,0);
    await act(async()=> { editor().close(); await wait(10); });
    // The floating picture's gear: the picture stays the editor, its controls come up in the column.
    await act(async()=> {
      // As VisualizerPopup mounts it.
      root.render(<VisualizerStudioPanel inlineTrack={track} showDetails={false} popup onClose={() => { if (editor().inlineSettings) editor().close(); }}/>);
      await wait(60);
    });
    const floatingWindow = () => document.querySelector('[role="dialog"][aria-label="可视化预览小窗"]');
    assert.ok(floatingWindow()?.querySelector('canvas'),'the window comes up with the song\'s picture in it');
    await act(async()=> { editor().openInlineSettings(track); await wait(30); });
    assert.equal(fixture.windows.length,0,'the gear must not ask for a separate window');
    assert.equal(editor().inlineSettings,true);
    assert.equal(useSidePanels.getState().raised.id,'visualizer');
    assert.ok(host.querySelector('.kd-viz-settings-host [role="tablist"]'),'the controls are hosted by the column app');
    assert.equal(host.querySelector('canvas'),null,'the picture stays in its floating window');
    assert.equal(typeof editor().beforeClose,'function','the unsaved-change guard is registered');
    await act(async()=> { host.querySelector<HTMLElement>('[aria-label="关闭可视化配置"]')!.click(); await wait(60); });
    assert.equal(editor().track,null,'closing the column app ends the hosted controls');
    // A song with no cover and no picture of its own: mounted the same way, its window stays away.
    const reported: string[] = [];
    await act(async()=> {
      fixture.cover = false; fixture.session.trackId = 44;
      root.render(<VisualizerStudioPanel key={44} inlineTrack={{ ...track, id:44, title:'Bare' }} showDetails={false} popup onContentStateChange={state => reported.push(state)}/>);
      await wait(60);
    });
    assert.equal(floatingWindow(),null,'a song with nothing to show does not bring the window up');
    assert.deepEqual(reported,['loading','empty'],'and says so, without ever having been ready');
    // The next song with a cover brings it back.
    await act(async()=> {
      fixture.cover = true; fixture.session.trackId = 42;
      root.render(<VisualizerStudioPanel key={42} inlineTrack={track} showDetails={false} popup/>);
      await wait(60);
    });
    assert.ok(floatingWindow()?.querySelector('canvas'),'the next song with a cover brings the window back');
    // ---- The window's host, with the visualizer on and the drawer's controls following the song.
    const song = (id:number,title:string) => ({ ...track, id, title, format:"wav" });
    const play = (playing:ReturnType<typeof song>,cover:boolean) => act(async()=> {
      fixture.cover = cover; fixture.session.trackId = playing.id; fixture.playing = playing;
      fixture.listeners.forEach(f=>f()); await wait(80);
    });
    fixture.playing = song(42,'Test');
    await act(async()=> { root.render(<VisualizerPopup/>); useVisualizerPopup.getState().setOpen(true); await wait(80); });
    assert.ok(floatingWindow()?.querySelector('canvas'),'the playing song\'s window is up');
    await act(async()=> { editor().openInlineSettings(fixture.playing); await wait(30); });
    await play(song(45,'Next'),true);
    assert.equal(editor().track?.id,45,'the controls follow to the next song that has a picture');
    assert.equal(editor().inlineSettings,true);
    assert.ok(floatingWindow()?.querySelector('canvas'));
    await play(song(44,'Bare'),false);
    assert.equal(floatingWindow(),null,'a song without a cover passes with no window');
    assert.equal(editor().track,null,'and the window\'s controls leave with it');
    assert.equal(useVisualizerPopup.getState().open,true,'the visualizer itself stays on');
    await play(song(42,'Test'),true);
    assert.ok(floatingWindow()?.querySelector('canvas'),'the window is back with the next song that has one');
    assert.equal(editor().track,null,'the controls stay closed until asked for');
    await act(async()=> { useVisualizerPopup.getState().setOpen(false); await wait(20); });
    assert.equal(floatingWindow(),null,'switching the visualizer off takes the window down');
    // ---- A song asked for from the row's menu while another one plays is the player's window
    // all the same: it holds only until the player's song changes.
    const ask = (asked:ReturnType<typeof song>) => act(async()=> {
      useVisualizerPopup.getState().openTrack(asked);
      editor().openInlineSettings(asked,{ editorIfNoWindow:true });
      await wait(80);
    });
    await play(song(42,'Test'),true);
    await ask(song(46,'Asked'));
    assert.equal(useVisualizerPopup.getState().pin?.track.id,46,'the asked-for song is in the window');
    assert.equal(useVisualizerPopup.getState().pin?.over,42);
    assert.equal(editor().track?.id,46,'its controls are in the drawer');
    assert.ok(floatingWindow()?.querySelector('canvas'));
    // The next song in the queue (or the bar's keys) takes over: the window and its controls go
    // with the player instead of staying on a song nobody plays.
    await play(song(47,'Queued'),true);
    assert.equal(useVisualizerPopup.getState().pin,null,'the player moving on releases the window');
    assert.equal(editor().track?.id,47,'the controls follow the player, not wait for the asked-for song');
    assert.equal(editor().inlineSettings,true);
    assert.ok(floatingWindow()?.querySelector('canvas'));
    // Played from its own window, the asked-for song is the player's: the next one follows it.
    await ask(song(48,'Again'));
    await play(song(48,'Again'),true);
    assert.equal(useVisualizerPopup.getState().pin,null,'playing the asked-for song hands the window to the player');
    assert.equal(editor().track?.id,48);
    await play(song(45,'Next'),true);
    assert.equal(editor().track?.id,45,'and the window follows the player to the next song');
    await act(async()=> { editor().close(); useVisualizerPopup.getState().setOpen(false); await wait(20); });
    await act(async()=>dock.unmount());
    // ---- The drawer: entries that are always there, one floating panel at a time; the one that
    // is replaced or closed leaves as it was.
    const column = createRoot(host);
    const asked: string[] = [];
    const entries = [{ id:"lyrics", label:"歌词", icon:<i/>, open(){ asked.push("open lyrics"); } }];
    const spec = (id:string) => ({ id, title:id, extent:"two-thirds" as const, body:<input data-probe={id} defaultValue=""/>, close(){ asked.push(`close ${id}`); } });
    // A body is built one frame after its sheet.
    const show = async (id:string|null) => {
      await act(async()=> { column.render(<DrawerHost spec={id ? spec(id) : null} entries={entries}/>); });
      await act(async()=> { step(lastFrameTime+16); await wait(0); });
    };
    const sheet = (id:string) => host.querySelector<HTMLElement>(`.kd-drawer[data-app="${id}"]`);
    const entry = () => host.querySelectorAll<HTMLElement>('[data-drawer-entry="lyrics"]');
    const title = () => host.querySelector('.kd-drawer:not([data-leaving]) > .kd-title-tabs .kd-title-tabs-title')?.textContent;
    await show(null);
    assert.ok(host.querySelector('.kd-drawer-launcher'),'the entries are there with nothing open');
    assert.equal(host.querySelectorAll('.kd-drawer').length,0);
    assert.ok(entry().length===1 && entry()[0].closest('.kd-drawer-launcher'),'the apps opened by hand are listed beside the search');
    await show('visualizer');
    assert.equal(title(),'visualizer','the panel carries the open app\'s title row');
    assert.equal(sheet('visualizer')?.dataset.held,undefined,'a panel of a fixed extent comes in at once');
    assert.ok(entry().length===1 && entry()[0].closest('.kd-drawer-launcher'),'the entries stay where they are while a panel is out');
    await act(async()=> { entry()[0].click(); });
    assert.deepEqual(asked,['open lyrics'],'another app\'s entry asks for it');
    const probe = sheet('visualizer')!.querySelector('input')!;
    probe.value = 'typed';
    await show('lyrics');
    assert.equal(sheet('visualizer')?.dataset.leaving,'true','a replaced app leaves instead of vanishing');
    assert.ok(sheet('visualizer')!.querySelector('input')===probe,'and it is the same instance, not a fresh mount');
    assert.equal(sheet('lyrics'),null,'the next app waits until the one before it has left');
    assert.equal(entry()[0].getAttribute('aria-pressed'),'true','its entry is already marked');
    await act(async()=> { entry()[0].click(); });
    assert.equal(asked.at(-1),'close lyrics','the open app\'s entry puts it away');
    await act(async()=> { await wait(420); });
    await act(async()=> { step(lastFrameTime+16); await wait(0); });
    assert.equal(sheet('visualizer'),null,'nothing stays underneath to come back');
    assert.equal(sheet('lyrics')?.dataset.leaving,undefined,'then the new app comes in');
    assert.equal(title(),'lyrics');
    await act(async()=> { host.querySelector<HTMLElement>('.kd-drawer:not([data-leaving]) .kd-drawer-rollup')!.click(); });
    assert.equal(asked.filter(item => item==='close lyrics').length,2,'and so does the roll-up button');
    await show(null);
    assert.equal(sheet('lyrics')?.dataset.leaving,'true','a closed app rolls up');
    assert.equal(entry()[0].getAttribute('aria-pressed'),'false','and its entry is no longer marked');
    await show('lyrics');
    assert.equal(host.querySelectorAll('.kd-drawer[data-app="lyrics"]:not([data-leaving])').length,0,'asked for again while leaving: it waits for the one that is going');
    await act(async()=> { await wait(420); });
    await act(async()=> { step(lastFrameTime+16); await wait(0); });
    assert.equal(host.querySelectorAll('.kd-drawer[data-app="lyrics"]:not([data-leaving])').length,1,'and then comes in again');
    assert.equal(host.querySelectorAll('.kd-drawer').length,1);
    await act(async()=>column.unmount());
    // ---- A panel sized by what it holds waits beyond the edge for its first measure, a moment
    // at most; the title row holds the title alone.
    const fitted = createRoot(host);
    await act(async()=> { fitted.render(<DrawerHost spec={{ id:"fitted", title:"fitted", extent:"fit", body:<div className="kd-scroll"/>, close(){} }}/>); });
    assert.equal(sheet('fitted')?.dataset.held,'true','a fitted panel waits for its height');
    assert.equal(sheet('fitted')!.querySelector('.kd-title-tabs-text')?.children.length,1,'nothing stands beside the title');
    await act(async()=> { await wait(160); });
    assert.equal(sheet('fitted')?.dataset.held,undefined,'and comes in anyway when no measure arrives');
    await act(async()=>fitted.unmount());
    console.log("PASS: early artwork, retained canvas, paused redraw suppression, 120Hz→30fps pacing, isolated position updates, background suspension, drawer app, a window only with a picture, leaving apps, fitted panel");
  } finally {
    await act(async()=>root.unmount()); dom.window.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1});
