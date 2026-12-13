import { app, BrowserWindow, protocol } from 'electron';
import { readFile } from 'node:fs/promises';
import { extname, isAbsolute, join } from 'node:path';
import { LocalRuntimeProcess } from '../../apps/desktop/src/api-process.ts';
import { resolveBundledAsset } from '../../apps/desktop/src/security.ts';

const root = process.env.AI_NOTES_FIXTURE_ROOT, node = process.env.AI_NOTES_FIXTURE_NODE;
if (!root || !node || !isAbsolute(root) || !isAbsolute(node)) throw new Error('Explicit source root and Node executable required');
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
let runtime: LocalRuntimeProcess | undefined, closing = false;
const mime: Record<string,string> = { '.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2' };
app.whenReady().then(async () => {
  runtime = await LocalRuntimeProcess.start(node, join(root,'tests/fixtures/desktop-stream-worker.ts'), join(app.getPath('userData'),'workspace'), {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_OPTIONS: '--import=tsx', AI_NOTES_ENABLE_MODEL:'0', LANGCHAIN_TRACING:'', LANGSMITH_TRACING:'false', LANGCHAIN_TRACING_V2:'false',
  });
  (globalThis as typeof globalThis & { __notesStreamFixture?: { configure(): Promise<void> } }).__notesStreamFixture = { configure: () => runtime!.configure(null) };
  protocol.handle('app', async request => {
    const url = new URL(request.url);
    if (url.host !== 'notes' || url.username || url.password) return new Response('Not found',{status:404});
    if (url.pathname.startsWith('/api/')) return runtime!.request(request);
    try {
      const asset = resolveBundledAsset(join(root,'apps/web/dist'),url.pathname);
      return new Response(await readFile(asset),{headers:{'Content-Type':mime[extname(asset)]??'application/octet-stream','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-src 'none'; form-action 'none'"}});
    } catch { return new Response('Not found',{status:404}); }
  });
  const window = new BrowserWindow({width:1200,height:900,show:true,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
  await window.loadURL('app://notes/');
}).catch(error => { console.error(error); app.exit(1); });
app.on('window-all-closed',()=>app.quit());
app.on('before-quit',event=>{
  if (closing || !runtime) return;
  event.preventDefault(); closing=true;
  void runtime.close().then(()=>app.exit(0),()=>app.exit(1));
});
