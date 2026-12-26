/** Installed inside the opaque iframe before user scripts. No credentials or wire operation names. */
export const artifactRuntime = String.raw`(call, capabilities, hotState, localUrl) => {
  const frozen = Object.freeze;
  const enabled = new Set(capabilities);
  const abort = new AbortController();
  const copy = value => JSON.parse(JSON.stringify(value));
  const data = request => call({capability:"db", request});
  const asset = request => call({capability:"assets", request});
  const last = path => path.split("/").pop();
  function docSnap(path, row) {
    return frozen({id:last(path), path, ref:doc(path), exists:!!row,
      data:()=>row ? copy(row.data) : undefined,
      get:field=>row ? copy(row.data)[field] : undefined});
  }
  function snapshot(request,result) {
    const rows=result.documents;
    if(request.action==="get") return docSnap(request.path,rows[0]);
    const docs=frozen(rows.map(row=>docSnap(row.path,row)));
    return frozen({docs, size:docs.length, empty:!docs.length, forEach:fn=>docs.forEach(fn)});
  }

  // A committed revision invalidates all subscriptions. Only changed result sets notify.
  const listeners = new Set();
  let watching = false;
  function subscribe(request,next,error) {
    if(typeof next!=="function")throw new TypeError("onSnapshot expects a callback");
    const entry={request,next,error};
    listeners.add(entry);
    void refresh(entry);
    return ()=>listeners.delete(entry);
  }
  async function refresh(entry) {
    try {
      const result=await data(entry.request);
      if(abort.signal.aborted || !listeners.has(entry))return;
      entry.revision=result.revision;
      const key=JSON.stringify(result.documents.map(row=>[row.path,row.revision]));
      if(key!==entry.key) {
        entry.key=key;
        entry.next(snapshot(entry.request,result));
      }
    } catch(e) {
      if(listeners.delete(entry))entry.error?.(e);
    }
    if(!watching)void watch();
  }
  async function watch() {
    watching=true;
    try {
      while(!abort.signal.aborted && listeners.size) {
        const revision=Math.min(...Array.from(listeners,entry=>entry.revision??Infinity));
        if(!Number.isFinite(revision))return;
        const result=await data({action:"watch",revision});
        if(abort.signal.aborted)return;
        const stale=Array.from(listeners).filter(entry=>entry.revision<result.revision);
        await Promise.all(stale.map(refresh));
      }
    } catch(error) {
      const entries=Array.from(listeners);
      listeners.clear();
      for(const entry of entries)entry.error?.(error);
    } finally { watching=false; }
  }
  function reader(request) {
    return {get:async()=>snapshot(request,await data(request)),
      onSnapshot:(next,error)=>subscribe(request,next,error)};
  }
  function doc(path) {
    return frozen({...reader({action:"get",path}), path,id:last(path),
      collection:name=>collection(path+"/"+name),
      set:(value,options)=>data({action:"set",path,data:value,merge:options?.merge}),
      update:value=>data({action:"update",path,data:value}),
      delete:()=>data({action:"delete",path})});
  }
  function query(request) {
    return frozen({...reader(request),
      where:(field,op,value)=>query({...request,where:[...request.where,{field,op,value}]}),
      orderBy:(field,direction)=>query({...request,orderBy:[...request.orderBy,{field,direction}]}),
      limit:limit=>query({...request,limit}),
      offset:offset=>query({...request,offset}),
      count:async()=>(await data({...request,limit:1})).count});
  }
  function newId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,"0")).join("");
  }
  function collection(path) {
    return frozen({...query({action:"query",path,where:[],orderBy:[]}),
      path,id:last(path), doc:(id=newId())=>doc(path+"/"+id),
      add:async value=>{const ref=doc(path+"/"+newId()); await ref.set(value); return ref;}
    });
  }
  function batch(expectedRevision) {
    const writes=[];
    let done=false;
    function push(action,ref,value,options) {
      if(done)throw new Error("Batch already committed");
      writes.push(copy({action,path:ref.path,data:value,merge:options?.merge}));
      return api;
    }
    const api=frozen({set:(ref,value,options)=>push("set",ref,value,options),
      update:(ref,value)=>push("update",ref,value),delete:ref=>push("delete",ref),
      async commit(){
        if(done)throw new Error("Batch already committed");
        done=true;
        return data({action:"batch",writes,expectedRevision});
      }});
    return api;
  }
  async function runTransaction(fn,options) {
    const attempts=Math.max(1,Math.min(10,Number(options?.maxAttempts)||5));
    for(let i=1;;i++) {
      const {revision}=await data({action:"stats"});
      const pending=batch(revision);
      const tx=frozen({get:ref=>ref.get(),
        set(...args){pending.set(...args);return tx;},
        update(...args){pending.update(...args);return tx;},
        delete(ref){pending.delete(ref);return tx;}});
      const result=await fn(tx);
      try {
        await pending.commit();
        return result;
      } catch(e) {
        if(i>=attempts || !/conflict/i.test(e.code||e.message))throw e;
      }
    }
  }
  const db=frozen({doc,collection,writeBatch:()=>batch(),runTransaction});

  async function encoded(blob) {
    if(blob.size>2*1024*1024)throw new RangeError("Page uploads are limited to 2 MiB. For larger files ask the agent to use workspace source_path.");
    const bytes=new Uint8Array(await blob.arrayBuffer());
    let binary="";
    for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return btoa(binary);
  }
  function describe(item) {
    return frozen({...item,sizeBytes:item.size,url:"/_blob/"+item.id});
  }
  const assetId=ref=>last(typeof ref==="string"?ref:ref.id);
  const assets=frozen({
    async upload(blob,options) {
      if(!(blob instanceof Blob)||!blob.size)throw new TypeError("Expected a nonempty Blob");
      const result=await asset({action:"put",filename:options?.filename||blob.name||"asset",
        contentType:options?.type||blob.type,contentBase64:await encoded(blob)});
      return describe(result.asset);
    },
    async list(){return frozen({assets:frozen((await asset({action:"list"})).assets.map(describe))});},
    delete:ref=>asset({action:"delete",id:assetId(ref)}),
    url:ref=>localUrl("/_blob/"+assetId(ref)),
  });
  // Resolve newly attached /_blob references without putting a Blob URL in persisted page data.
  if(typeof MutationObserver!=="undefined" && enabled.has("assets")) {
    const names=["src","poster","href"];
    function resolve(el) {
      for(const name of names) {
        const src=el.getAttribute(name);
        if(!/^\/_blob\/[a-f0-9]{32}$/.test(src))continue;
        localUrl(src).then(url=>{if(url!==src && el.getAttribute(name)===src)el.setAttribute(name,url);}).catch(()=>{});
      }
    }
    const observer=new MutationObserver(records=>{
      for(const record of records) {
        if(record.type==="attributes") resolve(record.target);
        else for(const node of record.addedNodes) if(node.nodeType===1){
          resolve(node);
          for(const el of node.querySelectorAll("[src^='/_blob/'],[poster^='/_blob/'],[href^='/_blob/']"))resolve(el);
        }
      }
    });
    observer.observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:names});
    abort.signal.addEventListener("abort",()=>observer.disconnect(),{once:true});
  }

  async function publish(input,options) {
    const request={summary:options?.summary};
    if(typeof input==="string") request.content=input;
    else {
      if(!input || typeof input!=="object" || Array.isArray(input))throw new TypeError("Expected HTML or a file map");
      request.files=[];
      for(const [path,value] of Object.entries(input)){
        if(value===null || value?.delete===true)request.files.push({path,delete:true});
        else if(value instanceof Blob)request.files.push({path,contentBase64:await encoded(value)});
        else if(typeof value==="string" || typeof value?.content==="string")
          request.files.push({path,content:typeof value==="string"?value:value.content});
        else throw new TypeError("Invalid file change");
      }
    }
    return call({capability:"artifact",request});
  }
  const artifact=frozen({publish, async sync(fn) {
    const content=typeof fn==="function"?await fn():fn;
    if(content!==undefined) return publish(content);
  }});
  const me=frozen({id:"local",name:"",email:null,avatarUrl:null,isOwner:true,isMe:true,canEdit:true});
  const user=frozen({me:async()=>me,id:async()=>me.id,name:async()=>me.name,
    isOwner:async()=>true,canEdit:async()=>true,
    can:async name=>name==="data.write"?enabled.has("db"):name==="assets.write"?enabled.has("assets"):false,
    profiles:async ids=>frozen([ids].flat().includes(me.id)?{local:me}:{})});
  const comments=frozen({list:async()=>frozen((await call({capability:"comments"})).comments)});
  const services=frozen({db,user,artifact,self:artifact,assets,comments});
  const use=async name=>{
    if(name==="self")name="artifact";
    if(!enabled.has(name) && !(name==="artifact" && enabled.has("self")))return null;
    return Object.hasOwn(services,name)?services[name]:null;
  };

  // Automatic handoff carries positions and focus only, never input values.
  function safe(el) {
    if(!el || !/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(el.tagName))return false;
    if(/^(password|hidden|file)$/i.test(el.type) || el.hidden || el.closest?.("[hidden]"))return false;
    const ac=el.getAttribute("autocomplete")||el.autocomplete||el.form?.getAttribute("autocomplete");
    if(ac && ac.toLowerCase()!=="off")return false;
    for(const selector of [":autofill",":-webkit-autofill"]) {
      try {if(el.matches(selector))return false;} catch {}
    }
    return true;
  }
  const fields=()=>Array.from(document.querySelectorAll("input,textarea,select,button"));
  let snapshotFn,readyFn,restored=false;
  const hot=frozen({data:hotState?.data??{},gen:hotState?.gen??0,from:hotState?.from??null,
    signal:abort.signal,snapshot:fn=>{snapshotFn=fn;},
    ready:fn=>{readyFn=fn;if(restored)fn(hot.data);}});
  const claude={use};
  Object.defineProperty(claude,"hot",{value:hot});
  Object.defineProperty(window,"claude",{value:frozen(claude)});
  async function capture() {
    abort.abort();
    listeners.clear();
    const state={gen:hot.gen+1,scroll:[window.scrollX,window.scrollY],data:{}};
    const el=document.activeElement;
    if(safe(el)) state.focus={index:fields().indexOf(el),id:el.id,tag:el.tagName,type:el.type,
      start:el.selectionStart,end:el.selectionEnd};
    if(snapshotFn) {
      let timer;
      try {
        const value=await Promise.race([snapshotFn(),new Promise(resolve=>{timer=setTimeout(()=>resolve({}),500);})]);
        const json=JSON.stringify(value);
        if(json && new TextEncoder().encode(json).length<250000)state.data=JSON.parse(json);
      } catch {} finally {clearTimeout(timer);}
    }
    return state;
  }
  function restore() {
    if(restored)return;
    restored=true;
    readyFn?.(hot.data);
    if(!hotState)return;
    requestAnimationFrame(()=>{
      if(hotState.scroll)window.scrollTo(...hotState.scroll);
      const focus=hotState.focus;
      if(!focus)return;
      const el=focus.id?document.getElementById(focus.id):fields()[focus.index];
      if(!safe(el)||el.tagName!==focus.tag||el.type!==focus.type)return;
      el.focus({preventScroll:true});
      if(typeof focus.start==="number")el.setSelectionRange?.(focus.start,focus.end);
    });
  }
  return frozen({capture,restore});
}`;
