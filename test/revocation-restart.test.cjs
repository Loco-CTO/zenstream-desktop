const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { DesktopDownloads } = require('../src/downloads.cjs');

test('when all revocation writes fail, current access is revoked but a crash may restore the old offline profile', async t => {
 const directory = await mkdtemp(join(tmpdir(), 'zs-revocation-restart-'));
 const upstream = new URL('http://127.0.0.1:12999/');
 const opts = {directory,origin:upstream.origin,upstream,cookies:{get:async()=>[]},changed() {}};
 const client = new DesktopDownloads(opts);
 const old = {scope: JSON.stringify(['server','owner',upstream.href]), accountId:'owner',username:'Owner',serverId:'server'};
 client.profile = old;
 client.store.set(client.profileKey, old);
 const id='00000000-0000-4000-8000-000000000001';
 const media=Buffer.from('fixture');
 const folder=client.store.folder(id);
 await mkdir(folder,{recursive:true});
 await writeFile(join(folder,'media'),media);
 client.store.write(old.scope,{id,itemId:'fixture',status:'saved',total:media.length,mime:'video/mp4',files:{media:true,subtitles:[]}});
 client.store.set(client.modeKey,true);
 const original = client.store.set.bind(client.store);
 client.store.set = (key,value) => {if((key===client.profileKey && value===null) || (key===client.cleanupKey && value===true)) throw new Error('injected write failure'); return original(key,value)};
 assert.throws(()=>client.clearProfile(),/injected write failure/);
 assert.equal(client.profile,null);
 assert.equal((await client.local(new Request(`zenstream-local://downloads/${id}/media`))).status,404);
 client.stop(); client.store.db.close();
 const restored = new DesktopDownloads(opts);
 t.after(async()=>{restored.stop();restored.store.db.close();await rm(directory,{recursive:true,force:true})});
 const response=await restored.local(new Request(`zenstream-local://downloads/${id}/media`,{headers:{Range:'bytes=0-3'}}));
 // Accepted residual risk: no relevant durable write succeeded before the crash.
 assert.equal(response.status,206);
 assert.equal(restored.profile.accountId,'owner');
});
