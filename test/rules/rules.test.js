/* Checks firestore.rules in the local Firestore emulator.
 *
 *   npm --prefix test/rules install && npm --prefix test/rules test
 *
 * Runs against project demo-jj, which the emulator keeps entirely local: no
 * real Firebase project is read or written. Needs Java (the emulator).
 * Each case says whether a signed-in person may do one thing; any case that
 * comes out the other way fails the run.
 */
const fs=require('fs');
const {initializeTestEnvironment,assertSucceeds,assertFails}=require('@firebase/rules-unit-testing');
const {doc,getDoc,setDoc,deleteDoc,collection,getDocs,query,where,documentId}=require('firebase/firestore');
const V=o=>({value:JSON.stringify(o)});
(async()=>{
  if(!process.argv[2]) throw new Error('usage: node rules.test.js <path to firestore.rules>');
  const env=await initializeTestEnvironment({projectId:'demo-jj',firestore:{rules:fs.readFileSync(process.argv[2],'utf8'),host:'127.0.0.1',port:8089}});
  await env.withSecurityRulesDisabled(async c=>{ const d=c.firestore(); const J=id=>doc(d,'jj_playbook',id);
    await setDoc(doc(d,'members','ann@a.com'),{orgs:['T1']}); await setDoc(doc(d,'members','bob@a.com'),{orgs:['T1']});
    await setDoc(doc(d,'members','mm@a.com'),{orgs:['T1']});
    await setDoc(doc(d,'msVerified','uid-mm2'),{email:'mm@a.com'});
    await setDoc(J('org:T1'),V({name:'T',leads:['ann@a.com']}));
    await setDoc(J('challenges:T1'),V({items:[{id:'ch1',title:'T',prompt:'P'}]}));
    await setDoc(J('challenges:T2'),V({items:[{id:'ch2',title:'T',prompt:'P'}]}));
    await setDoc(J('resp:T1:ann-a-com'),Object.assign(V({email:'ann@a.com'}),{ownerEmail:'ann@a.com'}));
    await setDoc(J('resp:T1:bob-a-com'),Object.assign(V({email:'bob@a.com'}),{ownerEmail:'bob@a.com'}));
    await setDoc(J('push:T1:ann-a-com'),Object.assign(V({token:'t'}),{ownerEmail:'ann@a.com'}));
    await setDoc(J('rev:T1:bob-a-com'),V({email:'bob@a.com'}));
    await setDoc(J('peer:T1:P1'),Object.assign(V({mode:'peer'}),{ownerEmail:'ann@a.com',peerToken:'P1',peerMode:'peer'}));
    await setDoc(J('peer:T1:TM'),Object.assign(V({mode:'team'}),{ownerEmail:'ann@a.com',peerToken:'TM',peerMode:'team'}));
    await setDoc(J('peer:T1:OLD'),Object.assign(V({mode:'team'}),{ownerEmail:'ann@a.com',peerToken:'OLD'}));
    await setDoc(J('chat:T1'),{messages:[]});
    await setDoc(doc(d,'tt_data','x'),{a:1});
    await setDoc(J('knowledge:master'),V({items:[]}));
    await setDoc(J('knowledge:misses'),V({items:[{q:'a member question'}]}));
    await setDoc(J('coachmiss:SEEDSEEDSEEDSEED1'),V({id:'SEEDSEEDSEEDSEED1',q:'a member question',ts:1}));
    await setDoc(J('demo:ann-a-com:1'),V({token:'t'}));
    await setDoc(doc(d,'rateLimits','x'),{count:1});
    await setDoc(J('program:master'),V({modules:[{id:'m1',items:[{id:'i1',mediaUrl:'https://x/1.mp4'}]}]}));
    // Twin Thieves: tia and zed are students in TT36 only; ann is a Playbook member only.
    await setDoc(doc(d,'ttmembers','tia@s.org'),{orgs:['TT36']}); await setDoc(doc(d,'ttmembers','zed@s.org'),{orgs:['TT36']});
    await setDoc(J('ttlib:master'),V({lessons:[]}));
    await setDoc(J('ttinv:TT36:abc'),Object.assign(V({email:'tia@s.org',program:'TT36',status:'invited'}),{tokenHash:'h'}));
    // Playbook invites (/api/invite): admins only, whatever the key looks like.
    await setDoc(J('inv:T1:0123456789abcdef0123456789abcdef'),Object.assign(V({email:'ann@a.com',code:'T1',status:'invited'}),{tokenHash:'h'}));
    await setDoc(J('inv:T1:sample-x'),Object.assign(V({email:'ann@a.com',code:'T1',status:'invited'}),{tokenHash:'h'}));
    await setDoc(J('org:TT36'),V({product:'tt',ttVersion:36,joinCode:'TWIN36'}));
    await setDoc(J('org:TT10'),V({product:'tt',ttVersion:10,joinCode:'TWIN10'}));
    await setDoc(J('ttm:TT36:tia-s-org'),Object.assign(V({name:'Tia',progress:{}}),{ownerEmail:'tia@s.org'}));
    await setDoc(J('ttm:TT36:zed-s-org'),Object.assign(V({name:'Zed',progress:{}}),{ownerEmail:'zed@s.org'}));
    await setDoc(J('rev:TT36:gone-s-org'),V({email:'gone@s.org'}));
    await setDoc(doc(d,'ttmembers','gone@s.org'),{orgs:['TT36']});
    await setDoc(J('ttallow:TT36'),V({emails:['tia@s.org','amy@s.org']}));
    // dual@a.com is in the Playbook's T1 and Twin Thieves' TT36.
    await setDoc(doc(d,'members','dual@a.com'),{orgs:['T1']}); await setDoc(doc(d,'ttmembers','dual@a.com'),{orgs:['TT36']});
    await setDoc(J('ttm:TT36:dual-a-com'),Object.assign(V({name:'Dual',progress:{}}),{ownerEmail:'dual@a.com'}));
    // Direct messages: ann and dual talk in T1; bob is not part of it.
    await setDoc(doc(d,'dms','T1__ann-a-com__dual-a-com'),{code:'T1',idkeys:['ann-a-com','dual-a-com'],participants:['ann@a.com','dual@a.com'],messages:[{id:'aa11bb',from:'ann-a-com',body:'hi'}],lastAt:1});
    await setDoc(doc(d,'dmprefs','bob@a.com'),{off:true,updatedAt:1});
  });
  const who=(uid,email,prov)=>env.authenticatedContext(uid,{email,email_verified:true,firebase:{sign_in_provider:prov||'google.com'}}).firestore();
  const ann=who('uid-ann','ann@a.com'), bob=who('uid-bob','bob@a.com'), adm=who('uid-c','charlie@jadin-jones.com'),
        admMs=who('uid-cms','charlie@jadin-jones.com','microsoft.com'), mm1=who('uid-mm1','mm@a.com','microsoft.com'), mm2=who('uid-mm2','mm@a.com','microsoft.com');
  const J=(db,id)=>doc(db,'jj_playbook',id);
  const tia=who('uid-tia','tia@s.org'), gone=who('uid-gone','gone@s.org');
  const dual=who('uid-dual','dual@a.com');
  const TT=[
   ['TT: student files a coach miss',false,()=>setDoc(J(tia,'coachmiss:AbCdEfGh1234567F'),V({q:'x'}))],
   ['TT: student reads the lesson library',true,()=>getDoc(J(tia,'ttlib:master'))],
   ['TT: Playbook member reads the lesson library',false,()=>getDoc(J(ann,'ttlib:master'))],
   ['TT: student reads own program',true,()=>getDoc(J(tia,'org:TT36'))],
   ['TT: student reads the other version',false,()=>getDoc(J(tia,'org:TT10'))],
   ['TT: student reads own progress',true,()=>getDoc(J(tia,'ttm:TT36:tia-s-org'))],
   ['TT: student reads another student',false,()=>getDoc(J(tia,'ttm:TT36:zed-s-org'))],
   ['TT: student lists the program\'s progress',false,()=>getDocs(query(collection(tia,'jj_playbook'),where(documentId(),'>=','ttm:TT36:'),where(documentId(),'<','ttm:TT36:\uf8ff')))],
   ['TT: student saves own progress',true,()=>setDoc(J(tia,'ttm:TT36:tia-s-org'),Object.assign(V({name:'Tia',progress:{tt01:{doneAt:1}}}),{ownerEmail:'tia@s.org'}),{merge:true})],
   ['TT: student changes own ownerEmail',false,()=>setDoc(J(tia,'ttm:TT36:tia-s-org'),{ownerEmail:'zed@s.org'},{merge:true})],
   ['TT: student writes another student',false,()=>setDoc(J(tia,'ttm:TT36:zed-s-org'),Object.assign(V({}),{ownerEmail:'tia@s.org'}),{merge:true})],
   ['TT: student deletes own progress',false,()=>deleteDoc(J(tia,'ttm:TT36:tia-s-org'))],
   ['TT: student edits the lesson library',false,()=>setDoc(J(tia,'ttlib:master'),V({lessons:[]}),{merge:true})],
   ['TT: admin edits the lesson library',true,()=>setDoc(J(adm,'ttlib:master'),V({lessons:[]}),{merge:true})],
   ['TT: admin reads a student\'s progress',true,()=>getDoc(J(adm,'ttm:TT36:zed-s-org'))],
   ['TT: student reads own ttmembers',true,()=>getDoc(doc(tia,'ttmembers','tia@s.org'))],
   ['TT: student adds a program to own ttmembers',false,()=>setDoc(doc(tia,'ttmembers','tia@s.org'),{orgs:['TT36','TT10']})],
   ['TT: student reads own missing tombstone',true,()=>getDoc(J(tia,'rev:TT36:tia-s-org'))],
   ['TT: revoked student reads own tombstone',false,()=>getDoc(J(gone,'rev:TT36:gone-s-org'))],
   ['TT: Playbook member reads a student\'s progress',false,()=>getDoc(J(ann,'ttm:TT36:tia-s-org'))],
   ['TT isolation: student creates chat:TT36',false,()=>setDoc(J(tia,'chat:TT36'),{messages:[{t:1}]})],
   ['TT isolation: student creates push:TT36',false,()=>setDoc(J(tia,'push:TT36:tia-s-org'),Object.assign(V({token:'t'}),{ownerEmail:'tia@s.org'}))],
   ['TT isolation: student creates a peer round in TT36',false,()=>setDoc(J(tia,'peer:TT36:ZZZ'),Object.assign(V({}),{ownerEmail:'tia@s.org',peerToken:'ZZZ',peerMode:'team'}))],
   ['TT isolation: student reads Playbook program content',false,()=>getDoc(J(tia,'program:master'))],
   ['TT isolation: student reads a Playbook org',false,()=>getDoc(J(tia,'org:T1'))],
   ['TT isolation: student reads a Playbook org\'s challenges',false,()=>getDoc(J(tia,'challenges:T1'))],
   ['TT isolation: student reads a Playbook member',false,()=>getDoc(J(tia,'resp:T1:ann-a-com'))],
   ['TT isolation: student reads knowledge:master',false,()=>getDoc(J(tia,'knowledge:master'))],
   ['TT invites: student reads an invite (even their own)',false,()=>getDoc(J(tia,'ttinv:TT36:abc'))],
   ['TT invites: Playbook member reads an invite',false,()=>getDoc(J(ann,'ttinv:TT36:abc'))],
   ['TT invites: student writes an invite',false,()=>setDoc(J(tia,'ttinv:TT36:abc'),V({status:'joined'}),{merge:true})],
   ['TT invites: admin reads an invite',true,()=>getDoc(J(adm,'ttinv:TT36:abc'))],
   ['Playbook invites: member reads an invite to their org (even their own)',false,()=>getDoc(J(ann,'inv:T1:0123456789abcdef0123456789abcdef'))],
   ['Playbook invites: member reads an inv: key that looks like a sample',false,()=>getDoc(J(ann,'inv:T1:sample-x'))],
   ['Playbook invites: member writes an invite',false,()=>setDoc(J(ann,'inv:T1:0123456789abcdef0123456789abcdef'),V({status:'joined'}),{merge:true})],
   ['Playbook invites: member creates an invite',false,()=>setDoc(J(ann,'inv:T1:ffff'),V({email:'ann@a.com'}))],
   ['Playbook invites: admin reads an invite',true,()=>getDoc(J(adm,'inv:T1:0123456789abcdef0123456789abcdef'))],
   ['TT approved list: student reads it (even listed)',false,()=>getDoc(J(tia,'ttallow:TT36'))],
   ['TT approved list: Playbook member reads it',false,()=>getDoc(J(ann,'ttallow:TT36'))],
   ['TT approved list: student writes it',false,()=>setDoc(J(tia,'ttallow:TT36'),V({emails:[]}))],
   ['TT approved list: admin reads it',true,()=>getDoc(J(adm,'ttallow:TT36'))],
   ['TT approved list: admin writes it',true,()=>setDoc(J(adm,'ttallow:TT10'),V({emails:['a@b.org']}))],
   ['TT approved list: Microsoft admin writes it',false,()=>setDoc(J(admMs,'ttallow:TT10'),V({emails:[]}))],
   ['TT both products: reads own ttm: record',true,()=>getDoc(J(dual,'ttm:TT36:dual-a-com'))],
   ['TT both products: reads own missing TT36 tombstone',true,()=>getDoc(J(dual,'rev:TT36:dual-a-com'))],
   ['TT both products: reads org:TT36',true,()=>getDoc(J(dual,'org:TT36'))],
   ['TT both products: a resp:TT36 read is refused (why My groups reads ttm: instead)',false,()=>getDoc(J(dual,'resp:TT36:dual-a-com'))],
  ];
  const tests=[
   ['member reads own resp',true,()=>getDoc(J(ann,'resp:T1:ann-a-com'))],
   ['member reads colleague resp',false,()=>getDoc(J(ann,'resp:T1:bob-a-com'))],
   ['member lists resp:T1:',false,()=>getDocs(query(collection(ann,'jj_playbook'),where(documentId(),'>=','resp:T1:'),where(documentId(),'<','resp:T1:')))],
   ['member updates own push',true,()=>setDoc(J(ann,'push:T1:ann-a-com'),Object.assign(V({token:'u'}),{ownerEmail:'ann@a.com'}),{merge:true})],
   ['member changes push ownerEmail',false,()=>setDoc(J(ann,'push:T1:ann-a-com'),{ownerEmail:'bob@a.com'},{merge:true})],
   ['member creates push in other program',false,()=>setDoc(J(ann,'push:T2:ann-a-com'),Object.assign(V({}),{ownerEmail:'ann@a.com'}))],
   ['member reads missing push:T1',true,()=>getDoc(J(ann,'push:T1:nobody'))],
   ['member reads legacy push:idkey',false,()=>getDoc(J(ann,'push:ann-a-com'))],
   ['member reads own missing rev',true,()=>getDoc(J(ann,'rev:T1:ann-a-com'))],
   ['member reads existing rev',false,()=>getDoc(J(bob,'rev:T1:bob-a-com'))],
   ['member writes rev',false,()=>setDoc(J(ann,'rev:T1:x'),V({}))],
   ['owner reads individual round',true,()=>getDoc(J(ann,'peer:T1:P1'))],
   ['colleague reads individual round',false,()=>getDoc(J(bob,'peer:T1:P1'))],
   ['colleague reads team round',true,()=>getDoc(J(bob,'peer:T1:TM'))],
   ['colleague reads team round without peerMode',false,()=>getDoc(J(bob,'peer:T1:OLD'))],
   ['colleague updates team round',false,()=>setDoc(J(bob,'peer:T1:TM'),Object.assign(V({}),{ownerEmail:'bob@a.com',peerToken:'TM',peerMode:'team'}),{merge:true})],
   ['owner closes round (full save)',true,()=>setDoc(J(ann,'peer:T1:P1'),Object.assign(V({mode:'peer',closed:true}),{ownerEmail:'ann@a.com',peerToken:'P1',peerMode:'peer'}),{merge:true})],
   ['owner flips round to team',false,()=>setDoc(J(ann,'peer:T1:P1'),{peerMode:'team'},{merge:true})],
   ['owner creates round',true,()=>setDoc(J(ann,'peer:T1:NEW'),Object.assign(V({}),{ownerEmail:'ann@a.com',peerToken:'NEW',peerMode:'peer'}))],
   ['create with wrong peerToken',false,()=>setDoc(J(ann,'peer:T1:NEW2'),Object.assign(V({}),{ownerEmail:'ann@a.com',peerToken:'X',peerMode:'peer'}))],
   ['owner stamps peerMode on old round (app save)',true,()=>setDoc(J(ann,'peer:T1:OLD'),Object.assign(V({mode:'team'}),{ownerEmail:'ann@a.com',peerToken:'OLD',peerMode:'team'}),{merge:true})],
   ['owner deletes round',true,()=>deleteDoc(J(ann,'peer:T1:NEW'))],
   ['colleague deletes round',false,()=>deleteDoc(J(bob,'peer:T1:P1'))],
   ['member reads org (with leads)',true,()=>getDoc(J(ann,'org:T1'))],
   ['member writes org',false,()=>setDoc(J(ann,'org:T1'),V({name:'x'}),{merge:true})],
   ['member reads own org\'s challenges',true,()=>getDoc(J(ann,'challenges:T1'))],
   ['member reads another org\'s challenges',false,()=>getDoc(J(ann,'challenges:T2'))],
   ['member writes own org\'s challenges',false,()=>setDoc(J(ann,'challenges:T1'),V({items:[]}),{merge:true})],
   ['member deletes own org\'s challenges',false,()=>deleteDoc(J(ann,'challenges:T1'))],
   ['someone in no org reads challenges',false,()=>getDoc(J(env.authenticatedContext('uid-x',{email:'x@a.com',email_verified:true,firebase:{sign_in_provider:'google.com'}}).firestore(),'challenges:T1'))],
   ['Microsoft member, unconfirmed, reads challenges',false,()=>getDoc(J(mm1,'challenges:T1'))],
   ['Microsoft member, confirmed, reads challenges',true,()=>getDoc(J(mm2,'challenges:T1'))],
   ['admin posts challenges to an org',true,()=>setDoc(J(adm,'challenges:T2'),V({items:[{id:'ch3',title:'x',prompt:'y'}]}),{merge:true})],
   ['Microsoft admin posts challenges',false,()=>setDoc(J(admMs,'challenges:T1'),V({items:[]}),{merge:true})],
   ['signed out, reads challenges',false,()=>getDoc(J(env.unauthenticatedContext().firestore(),'challenges:T1'))],
   ['admin writes org leads',true,()=>setDoc(J(adm,'org:T1'),V({name:'T',leads:['bob@a.com']}),{merge:true})],
   ['Microsoft admin writes org',false,()=>setDoc(J(admMs,'org:T1'),V({}),{merge:true})],
   ['admin reads colleague resp',true,()=>getDoc(J(adm,'resp:T1:bob-a-com'))],
   ['admin saves a session with more videos',true,()=>setDoc(J(adm,'program:master'),V({modules:[{id:'m1',items:[{id:'i1',mediaUrl:'https://x/1.mp4',mediaTitle:'Part 1',moreVideos:[{id:'v-a',title:'Part 2',url:'https://x/2.mp4'},{id:'v-b',title:'Part 3',url:'https://x/3.mp4'}]}]}]}),{merge:true})],
   ['admin saves more videos for one organization',true,()=>setDoc(J(adm,'program:override:T1'),V({m1:{items:{i1:{moreVideos:[{id:'v-a',title:'Part 2',url:'https://x/2.mp4'},{id:'v-b',title:'Part 3',url:'https://x/3.mp4'}]}}}}),{merge:true})],
   ['member reads a session with more videos',true,()=>getDoc(J(ann,'program:master'))],
   ['member saves more videos',false,()=>setDoc(J(ann,'program:master'),V({modules:[{id:'m1',items:[{id:'i1',moreVideos:[{id:'v-a',title:'Part 2',url:'https://x/2.mp4'},{id:'v-b',title:'Part 3',url:'https://x/3.mp4'}]}]}]}),{merge:true})],
   ['member writes chat',true,()=>setDoc(J(ann,'chat:T1'),{messages:[{t:1}]},{merge:true})],
   ['Microsoft member, unconfirmed, reads own members doc',false,()=>getDoc(doc(mm1,'members','mm@a.com'))],
   ['Microsoft member, unconfirmed, reads org',false,()=>getDoc(J(mm1,'org:T1'))],
   ['Microsoft member, confirmed, reads org',true,()=>getDoc(J(mm2,'org:T1'))],
   ['member reads own members doc',true,()=>getDoc(doc(ann,'members','ann@a.com'))],
   ['admin reads msVerified',false,()=>getDoc(doc(adm,'msVerified','uid-mm2'))],
   ['member reads tt_data',false,()=>getDoc(doc(ann,'tt_data','x'))],
   ['admin reads tt_data',true,()=>getDoc(doc(adm,'tt_data','x'))],
   ['member reads knowledge:master',true,()=>getDoc(J(ann,'knowledge:master'))],
   ['member reads knowledge:misses',false,()=>getDoc(J(ann,'knowledge:misses'))],
   ['admin reads knowledge:misses',true,()=>getDoc(J(adm,'knowledge:misses'))],
   ['member reads demo:',false,()=>getDoc(J(ann,'demo:ann-a-com:1'))],
   ['member writes knowledge:misses',false,()=>setDoc(J(ann,'knowledge:misses'),V({items:[]}),{merge:true})],
   // The coach's unanswered questions: one coachmiss:ID each, create-only for members.
   ['member files a coach miss (app save)',true,()=>setDoc(J(ann,'coachmiss:AbCdEfGh12345678'),V({id:'AbCdEfGh12345678',q:'how do I x',ts:1}),{merge:true})],
   ['member files the largest coach miss the app sends (300 characters, all escaped)',true,()=>setDoc(J(ann,'coachmiss:AbCdEfGh1234567G'),V({id:'AbCdEfGh1234567G',q:'"'.repeat(300),ts:Date.now()}),{merge:true})],
   ['member files a coach miss with another field',false,()=>setDoc(J(ann,'coachmiss:AbCdEfGh12345679'),Object.assign(V({q:'x'}),{ownerEmail:'ann@a.com'}))],
   ['member files a coach miss over 800 characters',false,()=>setDoc(J(ann,'coachmiss:AbCdEfGh1234567A'),{value:'x'.repeat(801)})],
   ['member files a coach miss with a non-string value',false,()=>setDoc(J(ann,'coachmiss:AbCdEfGh1234567B'),{value:{q:'x'}})],
   ['member files a coach miss with a short id',false,()=>setDoc(J(ann,'coachmiss:short'),V({q:'x'}))],
   ['member files a coach miss with a sample- id',false,()=>setDoc(J(ann,'coachmiss:sample-AbCdEfGh1234'),V({q:'x'}))],
   ['member reads a coach miss',false,()=>getDoc(J(ann,'coachmiss:SEEDSEEDSEEDSEED1'))],
   ['member lists coach misses',false,()=>getDocs(query(collection(ann,'jj_playbook'),where(documentId(),'>=','coachmiss:'),where(documentId(),'<','coachmiss:\uf8ff')))],
   ['member overwrites a coach miss',false,()=>setDoc(J(ann,'coachmiss:SEEDSEEDSEEDSEED1'),V({q:'changed'}),{merge:true})],
   ['member deletes a coach miss',false,()=>deleteDoc(J(ann,'coachmiss:SEEDSEEDSEEDSEED1'))],
   ['Microsoft member, unconfirmed, files a coach miss',false,()=>setDoc(J(mm1,'coachmiss:AbCdEfGh1234567C'),V({q:'x'}))],
   ['Microsoft member, confirmed, files a coach miss',true,()=>setDoc(J(mm2,'coachmiss:AbCdEfGh1234567D'),V({q:'x'}))],
   ['signed out, files a coach miss',false,()=>setDoc(J(env.unauthenticatedContext().firestore(),'coachmiss:AbCdEfGh1234567E'),V({q:'x'}))],
   ['admin lists coach misses',true,()=>getDocs(query(collection(adm,'jj_playbook'),where(documentId(),'>=','coachmiss:'),where(documentId(),'<','coachmiss:\uf8ff')))],
   ['admin deletes a coach miss',true,()=>deleteDoc(J(adm,'coachmiss:AbCdEfGh12345678'))],
   ['member creates demo:',false,()=>setDoc(J(ann,'demo:ann-a-com:2'),V({token:'t'}))],
   ['member reads rateLimits',false,()=>getDoc(doc(ann,'rateLimits','x'))],
   ['admin writes rateLimits',false,()=>setDoc(doc(adm,'rateLimits','y'),{count:0})],
   ['member writes members doc',false,()=>setDoc(doc(ann,'members','ann@a.com'),{orgs:['T1','T2']})],
   ['member reads another members doc',false,()=>getDoc(doc(ann,'members','bob@a.com'))],
  ];
  const DMQ=(db,email)=>getDocs(query(collection(db,'dms'),where('participants','array-contains',email)));
  const DM=[
   ['DM: participant reads the conversation',true,()=>getDoc(doc(ann,'dms','T1__ann-a-com__dual-a-com'))],
   ['DM: the other participant reads it',true,()=>getDoc(doc(dual,'dms','T1__ann-a-com__dual-a-com'))],
   ['DM: someone else in the group reads it',false,()=>getDoc(doc(bob,'dms','T1__ann-a-com__dual-a-com'))],
   ['DM: Twin Thieves student reads it',false,()=>getDoc(doc(tia,'dms','T1__ann-a-com__dual-a-com'))],
   ['DM: signed out reads it',false,()=>getDoc(doc(env.unauthenticatedContext().firestore(),'dms','T1__ann-a-com__dual-a-com'))],
   ['DM: member lists own conversations (the inbox query)',true,()=>DMQ(ann,'ann@a.com')],
   ['DM: member lists someone else\'s conversations',false,()=>DMQ(bob,'ann@a.com')],
   ['DM: member lists every conversation',false,()=>getDocs(collection(ann,'dms'))],
   ['DM: admin lists every conversation (Studio report)',true,()=>getDocs(query(collection(adm,'dms'),where('code','==','T1')))],
   ['DM: admin through Microsoft lists every conversation',false,()=>getDocs(collection(admMs,'dms'))],
   ['DM: participant writes the conversation directly',false,()=>setDoc(doc(ann,'dms','T1__ann-a-com__dual-a-com'),{messages:[]},{merge:true})],
   ['DM: member starts a conversation directly',false,()=>setDoc(doc(ann,'dms','T1__ann-a-com__bob-a-com'),{code:'T1',participants:['ann@a.com','bob@a.com'],messages:[]})],
   ['DM: participant deletes the conversation',false,()=>deleteDoc(doc(ann,'dms','T1__ann-a-com__dual-a-com'))],
   ['DM: admin writes a conversation from the app',false,()=>setDoc(doc(adm,'dms','T1__x__y'),{code:'T1'})],
   ['DM switch: member turns own off',true,()=>setDoc(doc(ann,'dmprefs','ann@a.com'),{off:true,updatedAt:Date.now()})],
   ['DM switch: member turns own back on',true,()=>setDoc(doc(ann,'dmprefs','ann@a.com'),{off:false,updatedAt:Date.now()})],
   ['DM switch: member reads own',true,()=>getDoc(doc(ann,'dmprefs','ann@a.com'))],
   ['DM switch: member reads someone else\'s',false,()=>getDoc(doc(ann,'dmprefs','bob@a.com'))],
   ['DM switch: member turns someone else\'s on',false,()=>setDoc(doc(ann,'dmprefs','bob@a.com'),{off:false,updatedAt:1})],
   ['DM switch: extra field',false,()=>setDoc(doc(ann,'dmprefs','ann@a.com'),{off:true,updatedAt:1,admin:true})],
   ['DM switch: off is not true/false',false,()=>setDoc(doc(ann,'dmprefs','ann@a.com'),{off:'no'})],
   ['DM switch: member deletes own',false,()=>deleteDoc(doc(ann,'dmprefs','ann@a.com'))],
   ['DM switch: Microsoft member, unconfirmed, sets own',false,()=>setDoc(doc(mm1,'dmprefs','mm@a.com'),{off:true})],
   ['DM switch: admin reads a member\'s',true,()=>getDoc(doc(adm,'dmprefs','bob@a.com'))],
  ];
  let bad=0;
  const ALL=tests.concat(TT,DM);
  for(const [name,ok,fn] of ALL){ try{ await (ok?assertSucceeds:assertFails)(fn()); console.log('PASS',name); }catch(e){ bad++; console.log('FAIL',name,'expected',ok?'allowed':'refused', String(e.message).slice(0,150)); } }
  console.log(bad?bad+' FAILED':'ALL '+ALL.length+' PASSED ('+tests.length+' Playbook + '+TT.length+' Twin Thieves + '+DM.length+' direct messages)');
  await env.cleanup(); process.exit(bad?1:0);
})().catch(e=>{console.error(e);process.exit(2);});
