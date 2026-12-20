import test from "node:test";
import assert from "node:assert/strict";
import {attachPlayReadyEme,isPlayReadyEmeAvailable,PLAYREADY_KEY_SYSTEM} from "./playready-eme.js";
function mock(){
 const sessions=[];
 const env={MediaKeySession:class{},fetch:async()=>({ok:true,arrayBuffer:async()=>new Uint8Array([9]).buffer}),navigator:{requestMediaKeySystemAccess:async(key,configs)=>{
  assert.equal(key,PLAYREADY_KEY_SYSTEM);assert.deepEqual(configs[0].initDataTypes,["cenc"]);
  return {createMediaKeys:async()=>({createSession:()=>{const ls={};const s={sessionType:"temporary",keyStatuses:new Map(),addEventListener:(n,f)=>ls[n]=f,generateRequest:async()=>{},update:async b=>s.updated=new Uint8Array(b),close:async()=>{s.closed=true;ls.close?.();},emit:(n,e)=>ls[n]?.(e)};sessions.push(s);return s;}})};
 }}};
 const listeners={};const video={attached:undefined,setMediaKeys:async function(k){this.attached=k;},addEventListener:(n,f)=>listeners[n]=f,removeEventListener:(n,f)=>{if(listeners[n]===f)delete listeners[n];},emit:(n,e)=>listeners[n]?.(e),has:(n)=>!!listeners[n]};
 return {env,sessions,video};
}
test("detects native EME",()=>{assert.equal(isPlayReadyEmeAvailable({navigator:{requestMediaKeySystemAccess(){}},MediaKeySession:class{}}),true);});
test("rejects insecure remote license URL",async()=>{const {env,video}=mock();await assert.rejects(()=>attachPlayReadyEme(video,{environment:env,licenseUrl:"http://license.example"}),/HTTPS/);});
test("attaches, exchanges license message and closes session",async()=>{
 const {env,sessions,video}=mock();let calls=0;
 const ctl=await attachPlayReadyEme(video,{environment:env,licenseUrl:"https://license.example/license",requestLicense:async({message})=>{calls++;assert.deepEqual([...new Uint8Array(message)],[1,2]);return new Uint8Array([3,4]).buffer;}});
 assert.ok(video.attached);video.emit("encrypted",{initDataType:"cenc",initData:new Uint8Array([7]).buffer});
 sessions[0].emit("message",{message:new Uint8Array([1,2]).buffer,messageType:"license-request"});
 await new Promise(r=>setImmediate(r));assert.equal(calls,1);assert.deepEqual([...sessions[0].updated],[3,4]);
 await ctl.close();assert.equal(sessions[0].closed,true);assert.equal(video.attached,null);assert.equal(video.has("encrypted"),false);
});
test("fails closed when PlayReady is unsupported",async()=>{const {video}=mock();await assert.rejects(()=>attachPlayReadyEme(video,{environment:{navigator:{},MediaKeySession:class{}},licenseUrl:"https://license.example"}),/does not expose/);});
