import { randomUUID } from "node:crypto";
import { defaultTreeAdapter, serialize, type DefaultTreeAdapterTypes } from "parse5";
import { PAGE_RENDER_OVERHEAD_MAX_BYTES, PAGE_RESPONSE_MAX_BYTES } from "../../shared/protocol/pages.js";
import { PAGE_MEASUREMENT_INSTALL_SOURCE, stabilizePageHeight } from "../../shared/page-sizing.js";

/** The trusted wrapper policy is inherited by its local srcdoc child.
 * frame-src blocks child self-navigation as well as new network frames. */
export const PAGE_CONTENT_SECURITY_POLICY = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  "img-src data: blob:", "font-src data:", "connect-src 'none'", "frame-src 'none'",
  "worker-src 'none'", "object-src 'none'", "media-src 'none'", "base-uri 'none'",
  "form-action 'none'", "sandbox allow-scripts",
].join("; ");

/** Install before authored code. Only this closure keeps the sending end of
 * the Escape port. Capture native key readers before a page can replace them. */
const ESCAPE_BOOTSTRAP = `if(channel && typeof host.MessageChannel==="function"){
const {port1,port2}=new host.MessageChannel();
const requestExit=port1.postMessage.bind(port1),close=port1.close.bind(port1);
send({type:"sedes:page-escape-port",channel},"*",[port2]);
const later=host.setTimeout.bind(host),focused=document.hasFocus.bind(document),query=document.querySelector.bind(document);
const read=(prototype,name)=>host.Function.prototype.call.bind(host.Object.getOwnPropertyDescriptor(prototype,name).get);
const key=read(host.KeyboardEvent.prototype,"key"),prevented=read(host.Event.prototype,"defaultPrevented");
const excluded=["altKey","ctrlKey","metaKey","shiftKey","repeat","isComposing"].map(name=>read(host.KeyboardEvent.prototype,name));
const overlays="dialog[open],[aria-haspopup][aria-expanded=true],[role=combobox][aria-expanded=true]"+
  (host.CSS?.supports("selector(:popover-open)")?",:popover-open":"")+
  (host.CSS?.supports("selector(:open)")?",select:open,input:open":"");
const pageOwnsEscape=()=>{
  const active=document.activeElement;
  for(const modal of document.querySelectorAll("[role=dialog],[role=alertdialog],[aria-modal=true]")){
    if(!modal.closest('[hidden],[inert],[aria-hidden=true]')&&
        (modal.checkVisibility?.({visibilityProperty:true})??modal.getClientRects().length>0))return true;
  }
  return query(overlays)||active?.closest("[role=menu],[role=listbox]")||
    (active?.matches("input[type=search]")&&active.value);
};
let candidate,disposed=false;
addEventListener("pagehide",()=>{disposed=true;close();},{once:true});
addEventListener("keydown",event=>{
  candidate=undefined;
  if(!event.isTrusted||key(event)!=="Escape"||event.keyCode===229||disposed||!focused())return;
  for(let i=0;i<excluded.length;i++)if(excluded[i](event))return;
  if(!pageOwnsEscape())candidate=event;
},true);
addEventListener("keydown",event=>{
  if(event!==candidate||!event.isTrusted)return;
  candidate=undefined;
  // Wait for later window handlers too. A microtask can run between listeners.
  later(()=>{if(!disposed&&!prevented(event)&&focused()&&!pageOwnsEscape())requestExit(null);},0);
});
}`;

/** Host code is composed at delivery, so security updates apply to saved revisions. */
function pageBootstrap(responses: boolean) {
  return `<script>(function(host){
"use strict";
const document=host.document,Math=host.Math,Number=host.Number,Element=host.Element;
const define=host.Object.defineProperty,ResizeObserver=host.ResizeObserver,MutationObserver=host.MutationObserver;
const send=host.parent.postMessage.bind(host.parent),requestAnimationFrame=host.requestAnimationFrame.bind(host),addEventListener=host.addEventListener.bind(host);
const channel=host.name;
${ESCAPE_BOOTSTRAP}
${responses ? `const parent=host.parent,freeze=host.Object.freeze,TypeError=host.TypeError;
const trim=host.Function.prototype.call.bind(host.String.prototype.trim),encoder=new host.TextEncoder(),encode=encoder.encode.bind(encoder);
const validId=host.RegExp.prototype.test.bind(/^[a-zA-Z0-9_-]{16,128}$/);
let producer,lastRequestId,disposed=false;
define(host,"sedes",{value:freeze({onSubmit(callback){if(typeof callback!=="function")throw new TypeError("onSubmit requires a synchronous text producer");if(disposed)return;producer=callback;send({type:"sedes:page-submit-ready",channel},"*");}}),writable:false,configurable:false});
addEventListener("message",event=>{
if(disposed||!event.isTrusted||event.source!==parent)return;
const data=event.data;if(!data||typeof data!=="object"||data.type!=="sedes:page-submit-request"||data.channel!==channel||typeof data.requestId!=="string"||!validId(data.requestId)||data.requestId===lastRequestId)return;
lastRequestId=data.requestId;
const reply={type:"sedes:page-submit-response",channel,requestId:data.requestId};
if(!producer)reply.error="not_registered";
else {try{const text=producer();if(typeof text!=="string"||!trim(text))reply.error="invalid_response";else if(text.length>${PAGE_RESPONSE_MAX_BYTES}||encode(text).byteLength>${PAGE_RESPONSE_MAX_BYTES})reply.error="response_too_large";else reply.text=text;}catch{reply.error="producer_failed";}}
send(reply,"*");
});
addEventListener("pagehide",()=>{disposed=true;producer=undefined;send({type:"sedes:page-submit-unavailable",channel},"*");},{once:true});
` : `addEventListener("pagehide",()=>send({type:"sedes:page-submit-unavailable",channel},"*"),{once:true});`}
for(const name of ["RTCPeerConnection","webkitRTCPeerConnection","WebTransport"]){try{define(host,name,{value:undefined,writable:false,configurable:false});}catch{}}
${PAGE_MEASUREMENT_INSTALL_SOURCE}(host);
const measurePage=host.__sedesMeasurePage,stabilize=${stabilizePageHeight.toString()};
let scheduled=false,state;
const measure=()=>{
  scheduled=false;
  const sample=measurePage();
  // Resizing the viewer starts a new layout. Only applying our last
  // requested height can be part of an auto-height feedback loop.
  if(state&&!state.frozen&&Math.abs(sample.viewportHeight-state.viewportHeight)>1&&Math.abs(sample.viewportHeight-state.acceptedHeight)>1)state=undefined;
  state=stabilize(state,sample);
  // A page growing with every resize (e.g. 100vh plus body margins)
  // needs the viewer's height, including on subsequent panel resizes.
  send({type:"sedes:page-size",viewportHeight:state.viewportHeight,height:state.frozen?"viewport":state.acceptedHeight},"*");
};
const schedule=()=>{if(!scheduled){scheduled=true;requestAnimationFrame(measure);}};
addEventListener("DOMContentLoaded",()=>{const observer=new ResizeObserver(schedule);observer.observe(document.documentElement);if(document.body)observer.observe(document.body);new MutationObserver(schedule).observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});schedule();},{once:true});
addEventListener("load",schedule,{once:true});addEventListener("resize",schedule);
addEventListener("click",event=>{if(event.target instanceof Element&&event.target.closest("a[href],area[href]"))event.preventDefault();},{capture:true});
addEventListener("submit",event=>event.preventDefault(),{capture:true});
})(this);</script>`;
}

export interface CapturedPageDocument {
  /** Escaped JSON string contents, without the enclosing quote delimiters. */
  readonly escapedHtml: string;
  /** UTF-16 offset at the start of the normalized document's head contents. */
  readonly bootstrapOffset: number;
}

const escapePayload = (value: string): string => JSON.stringify(value).slice(1, -1).replaceAll("<", "\\u003c");
const ESCAPED_BOOTSTRAP = escapePayload(pageBootstrap(true));
const ESCAPED_FILE_BOOTSTRAP = escapePayload(pageBootstrap(false));
const WRAPPER_PREFIX = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%;background:transparent}</style></head><body><script type="application/json" id="sedes-page-document">"`;
function wrapperSuffix(responses: boolean) {
  return `"</script><script>(()=>{
"use strict";
const channel=new URLSearchParams(location.hash.slice(1)).get("channel");
const valid=typeof channel==="string"&&/^[a-zA-Z0-9_-]{16,128}$/.test(channel);
const frame=document.createElement("iframe");frame.setAttribute("data-page-document","");frame.setAttribute("sandbox","allow-scripts");frame.title="Page content";frame.referrerPolicy="no-referrer";
if(valid)frame.name=channel;
let loaded=false,failed=false,escapePort;
${responses ? `let submitReady=false,pendingRequestId,lastRequestId;
const encoder=new TextEncoder();` : ""}
const dispose=()=>{failed=true;escapePort?.close();escapePort=undefined;};
addEventListener("pagehide",dispose,{once:true});
const fail=()=>{if(failed)return;dispose();frame.remove();if(valid)parent.postMessage({type:"sedes:page-error",channel},"*");};
const requestExit=()=>{
  if(valid&&!failed&&loaded&&!document.hidden&&document.hasFocus())parent.postMessage({type:"sedes:page-escape",channel},"*");
};
// Keyboard activation can leave focus in this wrapper. Keys in the child
// document never bubble here and must go through its private port instead.
addEventListener("keydown",event=>{
  if(event.isTrusted&&event.key==="Escape"&&!event.defaultPrevented&&!event.repeat&&!event.isComposing&&
      event.keyCode!==229&&!event.altKey&&!event.ctrlKey&&!event.shiftKey&&!event.metaKey)requestExit();
});
frame.addEventListener("load",()=>{if(loaded)fail();else loaded=true;});frame.addEventListener("error",fail);
addEventListener("message",event=>{
if(failed||!valid)return;
const data=event.data;if(!data||typeof data!=="object")return;
${responses ? `if(event.source===parent){
if(!submitReady||data.type!=="sedes:page-submit-request"||data.channel!==channel||typeof data.requestId!=="string"||!/^[a-zA-Z0-9_-]{16,128}$/.test(data.requestId)||data.requestId===lastRequestId)return;
pendingRequestId=lastRequestId=data.requestId;frame.contentWindow.postMessage({type:"sedes:page-submit-request",channel,requestId:pendingRequestId},"*");return;
}` : ""}
if(event.source!==frame.contentWindow)return;
if(data.type==="sedes:page-size"){
  const {height,viewportHeight}=data;
  if((height==="viewport"||Number.isInteger(height)&&height>=1&&height<=8192)&&Number.isInteger(viewportHeight)&&viewportHeight>=1&&viewportHeight<=8192)
    parent.postMessage({type:"sedes:page-size",channel,height,viewportHeight},"*");
  return;
}
if(data.channel!==channel)return;
if(data.type==="sedes:page-escape-port"){
  if(escapePort||!event.isTrusted||event.ports.length!==1)return;
  escapePort=event.ports[0];
  escapePort.onmessage=signal=>{
    if(signal.data===null&&document.activeElement===frame)requestExit();
  };
  return;
}
if(data.type==="sedes:page-submit-unavailable"){fail();return;}
${responses ? `if(data.type==="sedes:page-submit-ready"){submitReady=true;parent.postMessage({type:"sedes:page-submit-ready",channel},"*");return;}
if(data.type!=="sedes:page-submit-response"||!pendingRequestId||data.requestId!==pendingRequestId)return;
const reply={type:"sedes:page-submit-response",channel,requestId:pendingRequestId};pendingRequestId=undefined;
if(data.error==="not_registered"||data.error==="producer_failed"||data.error==="invalid_response"||data.error==="response_too_large")reply.error=data.error;
else if(typeof data.text!=="string"||!data.text.trim())reply.error="invalid_response";
else if(data.text.length>${PAGE_RESPONSE_MAX_BYTES}||encoder.encode(data.text).byteLength>${PAGE_RESPONSE_MAX_BYTES})reply.error="response_too_large";
else reply.text=data.text;
parent.postMessage(reply,"*");` : ""}
});
const source=document.getElementById("sedes-page-document");frame.srcdoc=JSON.parse(source.textContent);source.remove();
if(valid)parent.postMessage({type:"sedes:page-wrapper-ready",channel},"*");
document.body.append(frame);
})();</script></body></html>`;
}
const WRAPPER_SUFFIX = wrapperSuffix(true);
const FILE_WRAPPER_SUFFIX = wrapperSuffix(false);

if (Buffer.byteLength(WRAPPER_PREFIX + ESCAPED_BOOTSTRAP + WRAPPER_SUFFIX, "utf8") > PAGE_RENDER_OVERHEAD_MAX_BYTES) {
  throw new Error("page_render_host_overhead_exceeded");
}

/** Use the importer's existing parsed DOM once; persist authored content only. */
export function capturePageDocument(document: DefaultTreeAdapterTypes.Document): CapturedPageDocument & { readonly authoredHtml: string } {
  const root = document.childNodes.find(node => "tagName" in node && node.tagName === "html");
  const head = root && "childNodes" in root ? root.childNodes.find(node => "tagName" in node && node.tagName === "head") : undefined;
  if (!head || !("tagName" in head)) throw new Error("page_document_head_missing");
  const marker = `sedes-page-bootstrap:${randomUUID()}`;
  const slot = defaultTreeAdapter.createCommentNode(marker);
  if (head.childNodes[0]) defaultTreeAdapter.insertBefore(head, slot, head.childNodes[0]);
  else defaultTreeAdapter.appendChild(head, slot);
  let serialized: string;
  try { serialized = serialize(document); }
  finally { defaultTreeAdapter.detachNode(slot); }
  const markup = `<!--${marker}-->`;
  const offset = serialized.indexOf(markup);
  if (offset < 0 || offset !== serialized.lastIndexOf(markup)) throw new Error("page_document_slot_missing");
  const before = serialized.slice(0, offset);
  const after = serialized.slice(offset + markup.length);
  const escapedBefore = escapePayload(before);
  return { authoredHtml: before + after, escapedHtml: escapedBefore + escapePayload(after), bootstrapOffset: escapedBefore.length };
}

/** Request-time work is string slicing and concatenation; no HTML parsing or
 * JSON re-encoding. Immutable authored payloads receive the current host code. */
export function renderPageDocument(document: CapturedPageDocument, kind: "page" | "file" = "page"): string {
  const { escapedHtml, bootstrapOffset } = document;
  if (!Number.isSafeInteger(bootstrapOffset) || bootstrapOffset < 0 || bootstrapOffset > escapedHtml.length) {
    throw new Error("page_document_offset_invalid");
  }
  const bootstrap = kind === "page" ? ESCAPED_BOOTSTRAP : ESCAPED_FILE_BOOTSTRAP;
  const suffix = kind === "page" ? WRAPPER_SUFFIX : FILE_WRAPPER_SUFFIX;
  return WRAPPER_PREFIX + escapedHtml.slice(0, bootstrapOffset) + bootstrap + escapedHtml.slice(bootstrapOffset) + suffix;
}
