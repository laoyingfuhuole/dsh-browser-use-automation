// Short-lived Windows CI diagnostics, always minimized, local in-memory document only.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'

const { PlaywrightClient } = await import(pathToFileURL(resolve(process.argv[2], 'src/playwright-client.js')))
const occlusion = '--disable-features=CalculateNativeWinOcclusion,ApplyNativeOcclusionToCompositor'
const surface = '--enable-features=CDPScreenshotNewSurface'
const fresh = '--disable-features=CDPScreenshotNewSurface'
const probe = async (name, args) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-probe-'))
  const client = new PlaywrightClient({ windowMode: 'native' }, { DSH_HOME: home, BROWSER_USE_CHANNEL: process.env.BROWSER_USE_CHANNEL })
  client.settings.options.args = args
  client.configureComponents(['basic'])
  const call = (op, args) => client.call(op, { conversationId:'A', component:'basic', ...args }, AbortSignal.timeout(15000))
  const result = {}
  try {
    await call('navigate', { url: 'data:text/html,<style>body{background:blue}</style><p>Windows</p>' })
    const owner = client.conversations.get('A')
    const page = owner.active.page
    const cdp = await page.context().newCDPSession(page)
    const send = (op,p) => cdp.send(op,p)
    const check = async (label, task, ms=1300) => {
      result[label] = await Promise.race([task, wait(ms, 'timeout')]).catch(e => e.message.slice(0,125))
    }
    const capture = (params={}) => send('Page.captureScreenshot', {format:'jpeg', quality:80, fromSurface:true, ...params}).then(r=>r.data.length)
    result.metrics = await page.evaluate(()=>[innerWidth, innerHeight, outerWidth, outerHeight, document.visibilityState])
    result.raf = await page.evaluate(()=>Promise.race([new Promise(r=>requestAnimationFrame(()=>r(true))),new Promise(r=>setTimeout(()=>r(false),250))]))
    if (name==='visibleSize') await send('Emulation.setVisibleSize',{width:1400,height:900})
    if (name==='cast') {
      const frame = new Promise(r=>cdp.once('Page.screencastFrame', ({data})=>r(data.length)))
      await send('Page.startScreencast',{format:'jpeg',quality:80,maxWidth:1400,maxHeight:900})
      await check('cast', frame)
    }
    if (name==='clip') {
      await check('clip', capture({captureBeyondViewport:true,clip:{x:0,y:0,width:1400,height:900,scale:1}}))
    }
    if (name==='alternateTab') {
      await call('tabs',{action:'new'})
    }
    if (name==='lifecycle') {
      await send('Page.setWebLifecycleState',{state:'active'})
      await send('Emulation.setFocusEmulationEnabled',{enabled:true})
    }
    if (name==='layers') {
      let layers=[]
      cdp.on('LayerTree.layerTreeDidChange', ev=>layers=ev.layers||[])
      await send('LayerTree.enable')
      await page.evaluate(()=>document.body.style.background='green')
      await wait(300)
      result.layers = layers.map(l=>[l.width,l.height,l.drawsContent])
      for (const l of layers.filter(l=>l.drawsContent && l.width>0)) {
        await check('layer-'+l.layerId,send('LayerTree.makeSnapshot',{layerId:l.layerId}).then(p=>send('LayerTree.replaySnapshot',p)).then(r=>r.dataURL.length))
      }
    }
    await check('cdp',capture())
    if (name==='cast') await send('Page.stopScreencast')
    result.state = (await owner.browserSession.send('Browser.getWindowBounds',{windowId:owner.windowId})).bounds.windowState
  } catch(e) {result.error=e.message.slice(0,180)}
  finally {
    console.log('Probe',name,JSON.stringify(result))
    await client.dispose()
    rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:200})
  }
}
for (const [name,args] of Object.entries({
  occlusion: [occlusion], newSurface:[surface,occlusion], software:['--disable-gpu',occlusion],
  size:['--window-size=1400,900'], visibleSize:[], clip:[], cast:[], alternateTab:[], lifecycle:[],
  legacy:[fresh], layers:[], stages:['--run-all-compositor-stages-before-draw','--disable-gpu',surface,occlusion],
})) await probe(name,args)
