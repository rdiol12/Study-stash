/**
 * Browser-native PlayReady EME adapter. The OS/browser CDM owns all keys.
 * This module only forwards standard EME license messages to an authorized server.
 */
const DEFAULT_VIDEO = [{contentType:'video/mp4; codecs="avc1.640028"',robustness:""},{contentType:'video/mp4; codecs="avc1.4d401f"',robustness:""}];
const DEFAULT_AUDIO = [{contentType:'audio/mp4; codecs="mp4a.40.2"',robustness:""}];
export const PLAYREADY_KEY_SYSTEM = "com.microsoft.playready";

function licenseEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError("A valid license server URL is required"); }
  const local = ["localhost","127.0.0.1","[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new TypeError("License server must use HTTPS (HTTP is allowed only on localhost)");
  if (url.username || url.password) throw new TypeError("Do not embed credentials in the license URL");
  return url.href;
}
function bytes(value) {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) return value.buffer.slice(value.byteOffset,value.byteOffset+value.byteLength);
  throw new TypeError("Invalid binary license message");
}
export function isPlayReadyEmeAvailable(env=globalThis) {
  return typeof env.navigator?.requestMediaKeySystemAccess==="function" && typeof env.MediaKeySession==="function";
}
export async function attachPlayReadyEme(video, options={}) {
  if (!video || typeof video.setMediaKeys!=="function") throw new TypeError("A video element with setMediaKeys() is required");
  const env=options.environment||globalThis;
  if (!isPlayReadyEmeAvailable(env)) throw new Error("This browser/OS does not expose a PlayReady EME CDM");
  const url=licenseEndpoint(options.licenseUrl);
  if (options.requestLicense!=null && typeof options.requestLicense!=="function") throw new TypeError("requestLicense must be a function");
  const persistent=!!options.persistentLicense;
  const config={initDataTypes:["cenc"],distinctiveIdentifier:"optional",persistentState:persistent?"required":"optional",sessionTypes:[persistent?"persistent-license":"temporary"],videoCapabilities:options.videoCapabilities||DEFAULT_VIDEO,audioCapabilities:options.audioCapabilities||DEFAULT_AUDIO};
  const access=await env.navigator.requestMediaKeySystemAccess(options.keySystem||PLAYREADY_KEY_SYSTEM,[config]);
  const mediaKeys=await access.createMediaKeys();
  await video.setMediaKeys(mediaKeys);
  const sessions=new Set(), pending=new Set(), requests=new Set();
  let closed=false, lastError=null, restoredSessionCount=0;
  const savedSessionIds = persistent && Array.isArray(options.persistentSessionIds)
    ? [...new Set(options.persistentSessionIds.filter(id => typeof id === "string" && id.length > 0 && id.length <= 512))]
    : [];
  const emit=(type,detail)=>{try{options.onEvent?.({type,detail});}catch{}};
  async function license(message,messageType,session) {
    const payload=bytes(message);
    if(options.requestLicense) return bytes(await options.requestLicense({url,message:payload,messageType,session}));
    const controller=new AbortController(); requests.add(controller);
    try {
      const response=await env.fetch(url,{method:"POST",headers:{"Content-Type":"application/octet-stream","Accept":"application/octet-stream"},body:payload,credentials:"omit",redirect:"error",cache:"no-store",signal:controller.signal});
      if(!response.ok) throw new Error("License server returned HTTP "+response.status);
      return await response.arrayBuffer();
    } finally { requests.delete(controller); }
  }
  async function persistSession(session) {
    if (!persistent || !session.sessionId) return;
    try { await options.onPersistentSession?.({ sessionId: session.sessionId, expiration: Number.isFinite(session.expiration) ? session.expiration : null }); }
    catch (error) { emit("session-persist-error", { message: error?.message || String(error) }); }
  }
  async function encrypted(event) {
    if(closed||!event.initData||!event.initDataType) return;
    // A restored persistent session is expected to contain the keys for this
    // asset. Do not create another license request for the same media load.
    if (persistent && restoredSessionCount > 0) { emit("persistent-session-reused", { count: restoredSessionCount }); return; }
    const id=event.initDataType+":"+Array.from(new Uint8Array(event.initData)).join(",");
    if(pending.has(id)) return;
    pending.add(id);
    let session;
    try {
      session=mediaKeys.createSession(persistent?"persistent-license":"temporary"); sessions.add(session);
      session.addEventListener("message",async e=>{
        try { const response=await license(e.message,e.messageType,session); if(closed)return; await session.update(response); await persistSession(session); emit("license-updated",{messageType:e.messageType,sessionId:session.sessionId||null}); }
        catch(error){lastError=error;emit("license-error",{message:error.message||String(error)});try{options.onError?.(error);}catch{}}
      });
      session.addEventListener("keystatuseschange",()=>{const statuses=[];session.keyStatuses.forEach(status=>statuses.push(status));emit("key-statuses-change",{statuses});});
      session.addEventListener("close",()=>sessions.delete(session));
      await session.generateRequest(event.initDataType,bytes(event.initData));
      emit("session-created",{sessionType:session.sessionType});
    } catch(error) {
      if(session){sessions.delete(session);try{await session.close();}catch{}}
      lastError=error;emit("session-error",{message:error.message||String(error)});try{options.onError?.(error);}catch{}
    } finally {pending.delete(id);}
  }
  // Restore CDM-persisted licenses before the caller reloads the media source.
  // The CDM, not extension storage, retains the actual license and keys.
  if (persistent) {
    for (const sessionId of savedSessionIds) {
      const session = mediaKeys.createSession("persistent-license");
      sessions.add(session);
      session.addEventListener("keystatuseschange",()=>{const statuses=[];session.keyStatuses.forEach(status=>statuses.push(status));emit("key-statuses-change",{statuses,sessionId});});
      session.addEventListener("close",()=>sessions.delete(session));
      try {
        const loaded = await session.load(sessionId);
        if (loaded) { restoredSessionCount += 1; emit("persistent-session-loaded",{sessionId,expiration:Number.isFinite(session.expiration)?session.expiration:null}); }
        else { sessions.delete(session); emit("persistent-session-missing",{sessionId}); }
      } catch (error) {
        sessions.delete(session);
        try { await session.close(); } catch {}
        emit("persistent-session-load-error",{sessionId,message:error?.message||String(error)});
      }
    }
  }
  video.addEventListener("encrypted",encrypted);
  return {
    keySystem:options.keySystem||PLAYREADY_KEY_SYSTEM,mediaKeys,
    persistentLicense:persistent,restoredSessionCount,
    get sessions(){return [...sessions];},get error(){return lastError;},
    async close(){
      if(closed)return;closed=true;video.removeEventListener("encrypted",encrypted);
      for(const controller of requests)controller.abort();requests.clear();
      await Promise.allSettled([...sessions].map(s=>s.close()));sessions.clear();
      await video.setMediaKeys(null);emit("closed",{});
    }
  };
}
