/* Checks for docGet()/restDoc() in public/index.html: a read that falls back
   to plain HTTPS when the Firestore SDK has not answered in 1.5 seconds.
   Run: node test/hedged-read/run.js   (the SDK and fetch are stubbed) */
const fs=require('fs'),assert=require('assert');
const h=fs.readFileSync(require('path').join(__dirname,'../../public/index.html'),'utf8');
const a=h.indexOf('async function restDoc(key){'), b=h.indexOf('async function attempt(fn,tries,ms){');
const src=h.slice(a,b);
const make=(sdk,fetchImpl)=>{ const calls={fetch:0,urls:[]};
  const firebase={auth:()=>({currentUser:{getIdToken:async()=>'TOKEN'}})};
  const fetch=async(u,o)=>{ calls.fetch++; calls.urls.push(u); calls.auth=o.headers.Authorization; return fetchImpl(u); };
  const db={collection:()=>({doc:k=>({get:()=>sdk(k)})})};
  const f=new Function('firebase','fetch','FIREBASE_CONFIG','COLL','console',src+'; return {docGet,restDoc,HEDGE_MS};')(firebase,fetch,{projectId:'test-6b2ab'},'jj_playbook',{warn(){}});
  return {f,db,calls}; };
const snap=v=>({exists:true,data:()=>({value:v})});
const later=(ms,v,fail)=>new Promise((res,rej)=>setTimeout(()=>fail?rej(v):res(v),ms));
const json=(status,body)=>({status,ok:status>=200&&status<300,json:async()=>body});
(async()=>{
  let t,x,r;
  // 1. the SDK answers quickly: no HTTPS read is made
  x=make(()=>later(50,snap('"sdk"')),()=>json(200,{}));
  r=await x.f.docGet(x.db,'org:A'); await later(1700); assert.strictEqual(r.data().value,'"sdk"'); assert.strictEqual(x.calls.fetch,0);
  // 2. the SDK hangs: the HTTPS read answers at about 1.5s, with the signed-in user's token and an encoded id
  x=make(()=>new Promise(()=>{}),()=>json(200,{fields:{value:{stringValue:'{"n":1}'}}}));
  t=Date.now(); r=await x.f.docGet(x.db,'resp:COMMUNITY26:a b'); const took=Date.now()-t;
  assert.ok(took>=1400&&took<2200,'took '+took); assert.strictEqual(r.data().value,'{"n":1}'); assert.strictEqual(x.calls.auth,'Bearer TOKEN');
  assert.ok(x.calls.urls[0].endsWith('/documents/jj_playbook/resp%3ACOMMUNITY26%3Aa%20b'),x.calls.urls[0]);
  // 3. the SDK hangs and the record does not exist: not-found, not an error
  x=make(()=>new Promise(()=>{}),()=>json(404,{}));
  r=await x.f.docGet(x.db,'rev:A:b'); assert.strictEqual(r.exists,false);
  // 4. the SDK refuses (permissions): that error stands, at once
  x=make(()=>later(30,Object.assign(new Error('denied'),{code:'permission-denied'}),true),()=>json(200,{}));
  await assert.rejects(x.f.docGet(x.db,'resp:A:b'),/denied/); assert.strictEqual(x.calls.fetch,0);
  // 5. the HTTPS read fails (403 here): ignored, the SDK's later answer is used
  x=make(()=>later(2200,snap('"late"')),()=>json(403,{}));
  r=await x.f.docGet(x.db,'org:A'); assert.strictEqual(r.data().value,'"late"');
  // 6. a record that is not a {value} record is left to the SDK
  x=make(()=>later(2200,snap('"sdk2"')),()=>json(200,{fields:{messages:{arrayValue:{}}}}));
  r=await x.f.docGet(x.db,'chat:A'); assert.strictEqual(r.data().value,'"sdk2"');
  console.log('hedged read: all checks passed (stalled read answered in '+took+' ms)');
})().catch(e=>{ console.error(e); process.exit(1); });
