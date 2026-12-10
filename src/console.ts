import { AUTOMATION_STRINGS } from "./automation-strings";
import { CONSOLE_STRINGS } from "./console-strings";
import { ICONS_B64 } from "./console-icons";
import { automationView } from "./console-automation";
import { ROUTING_DATA, ROUTING_SCRIPT, ROUTING_STYLE } from "./console-routing";

export type ConsoleView = "inbox" | "routing" | "channels" | "integrations" | "automation";

export const CONSOLE_HEADERS = (nonce: string): Record<string, string> => ({
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
});

const STYLE = `
:root{color-scheme:dark;--bg:#120e0b;--bg2:#2a1d14;--card:#1b140e;--card2:#17110c;--text:#e8dcc8;--strong:#f3e8d2;--muted:#9a8868;--gold:#d9a441;--line:#3a2c20;--warn:#e0a64a;--on-gold:#1a1208;--t1:#d4768a;--t2:#d98f5e;--t3:#d9a441;--t4:#8fb58a;--t5:#8b7a5c;--ok:#8fb58a;--glow:rgba(217,164,65,.14);--display:"Cormorant Garamond",Georgia,serif;--body:"Alegreya Sans",system-ui,sans-serif}
:root[data-theme=light]{color-scheme:light;--bg:#f5ecd9;--bg2:#efe2c4;--card:#fbf5e6;--card2:#f8f0dc;--text:#3a2c18;--strong:#22180b;--muted:#7a6845;--gold:#8a5d0c;--line:#d8c8a4;--warn:#a5600a;--on-gold:#fff8e8;--t1:#a8334b;--t2:#b4561f;--t3:#8a5d0c;--t4:#4f7a4a;--t5:#7a6845;--ok:#4f7a4a;--glow:rgba(138,93,12,.12)}
@media (prefers-color-scheme:light){:root:not([data-theme]){color-scheme:light;--bg:#f5ecd9;--bg2:#efe2c4;--card:#fbf5e6;--card2:#f8f0dc;--text:#3a2c18;--strong:#22180b;--muted:#7a6845;--gold:#8a5d0c;--line:#d8c8a4;--warn:#a5600a;--on-gold:#fff8e8;--t1:#a8334b;--t2:#b4561f;--t3:#8a5d0c;--t4:#4f7a4a;--t5:#7a6845;--ok:#4f7a4a;--glow:rgba(138,93,12,.12)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:radial-gradient(ellipse at 20% 0%,var(--bg2) 0%,var(--bg) 55%);color:var(--text);font:16px/1.45 var(--body)}
main{max-width:1240px;margin:0 auto;padding:32px 24px 48px;display:flex;flex-direction:column;gap:26px}
header{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px 18px}
h1{margin:0;font:italic 600 44px/1 var(--display);color:var(--gold)}
.tagline{color:var(--muted);letter-spacing:.06em}
.grow{flex:1}
.rule{height:1px;background:var(--line);position:relative}
.rule::after{content:"";position:absolute;left:50%;top:-4px;width:9px;height:9px;background:var(--gold);transform:rotate(45deg)}
.theme{display:flex;gap:4px;border:1px solid var(--line);border-radius:22px;padding:3px}
.theme button{display:flex;align-items:center;gap:6px;min-height:36px;padding:0 12px;border:0;border-radius:18px;background:transparent;color:var(--muted);font:500 14px var(--body);cursor:pointer}
.theme button[aria-pressed=true]{background:var(--gold);color:var(--on-gold)}
.theme svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.cols{display:flex;flex-wrap:wrap;gap:36px;align-items:flex-start}
section.decisions{flex:1.1 1 460px;min-width:0;display:flex;flex-direction:column;gap:18px}
section.events{flex:1 1 380px;min-width:0;display:flex;flex-direction:column}
h2{margin:0 0 6px;font:italic 500 26px var(--display);color:var(--text)}
.count{color:var(--gold)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
[hidden]{display:none!important}
.tabs{display:flex;gap:22px;border-bottom:1px solid var(--line)}
.tabs button{min-height:44px;padding:0 2px;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--muted);font:italic 500 26px var(--display);cursor:pointer;margin-bottom:-1px}
.tabs button[aria-selected=true]{color:var(--text);border-bottom-color:var(--gold)}
.tabs .count{font-size:20px}
.ebar{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}
.event.focus{outline:2px solid var(--gold);outline-offset:4px;border-radius:6px}
.ebar .ack{margin-top:0}
.logbox{border-top:1px solid var(--line);padding-top:10px;display:flex;flex-direction:column;gap:6px}
.logline{font:13px/1.4 ui-monospace,Consolas,monospace;color:var(--muted);overflow-wrap:anywhere}
.card{background:linear-gradient(180deg,var(--card),var(--card2));border:1px solid var(--line);border-radius:6px;padding:22px 24px;display:flex;flex-direction:column;gap:14px;transition:box-shadow .2s,border-color .2s}
.card.overdue{border-color:var(--warn);box-shadow:0 0 28px var(--glow)}
.meta{display:flex;justify-content:space-between;gap:12px;color:var(--muted);font-size:14px}
.due{font-style:italic}
.overdue .due{color:var(--warn)}
h3{margin:0;font:600 28px/1.15 var(--display);color:var(--strong)}
.detail{margin:0;color:var(--text);opacity:.85;white-space:pre-wrap;overflow-wrap:anywhere}
.options{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.opt{min-height:44px;padding:0 22px;border-radius:22px;border:1px solid var(--line);background:transparent;color:var(--strong);font:500 16px var(--body);cursor:pointer;transition:background .15s,transform .15s}
.opt:hover{background:var(--glow);transform:translateY(-1px)}
.opt[aria-pressed=true]{background:var(--gold);border-color:var(--gold);color:var(--on-gold)}
.aside{min-height:44px;padding:0 10px;border:0;background:transparent;color:var(--muted);font:15px var(--body);text-decoration:underline;cursor:pointer}
.opt:disabled,.aside:disabled{opacity:.5;cursor:default;transform:none}
.result{border-top:1px solid var(--line);padding-top:12px;font-style:italic;color:var(--gold)}
.tip{color:var(--muted);font-size:14px}
.err{color:var(--t1);font-size:14px}
.event{display:flex;gap:16px;align-items:flex-start;padding:14px 4px;border-bottom:1px solid var(--line)}
.tier{width:34px;height:34px;flex:none;border-radius:50%;border:1.5px solid currentColor;display:flex;align-items:center;justify-content:center;font:600 18px var(--display)}
.ebody{min-width:0;flex:1}
.etitle{color:var(--strong);overflow-wrap:anywhere}
.esub{color:var(--muted);font-size:14px;margin-top:3px}
.estate{font-style:italic;font-size:14px;color:var(--muted);padding-top:2px;text-align:right}
.estate.open{color:var(--gold)}
.estate.investigating,.estate.resolved{color:var(--ok)}
.ack{display:block;margin-top:6px;min-height:36px;padding:0 14px;border-radius:18px;border:1px solid var(--line);background:transparent;color:var(--text);font:500 14px var(--body);cursor:pointer}
.strip{display:flex;flex-wrap:wrap;gap:10px 22px;align-items:center;justify-content:space-between}
.health{display:flex;flex-wrap:wrap;gap:8px 10px;align-items:center;min-width:0}
.chip{display:inline-flex;align-items:center;gap:7px;min-height:30px;padding:0 12px;border:1px solid var(--line);border-radius:16px;color:var(--muted);font-size:14px}
.chip .dot{width:8px;height:8px;border-radius:50%;border:1.5px solid var(--muted)}
.chip.on{color:var(--text)}
.chip.on .dot{background:var(--ok);border-color:var(--ok)}
.chip.warn{color:var(--warn);border-color:var(--warn)}
.fact{color:var(--muted);font-size:14px;font-style:italic}
.fact.warn{color:var(--warn)}
.alerts{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}
.alertbtn{min-height:36px;padding:0 16px;border-radius:18px;border:1px solid var(--gold);background:transparent;color:var(--gold);font:500 14px var(--body);cursor:pointer}
.alertbtn[data-on="1"]{background:var(--gold);color:var(--on-gold)}
.alertbtn:disabled{opacity:.5;cursor:default}
.reply{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end}
.reply textarea{flex:1 1 260px;min-height:48px;padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:transparent;color:var(--strong);font:16px/1.4 var(--body);resize:vertical}
.reply textarea:focus-visible,.alertbtn:focus-visible,.send:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
.send{min-height:44px;padding:0 20px;border-radius:22px;border:1px solid var(--gold);background:transparent;color:var(--gold);font:500 16px var(--body);cursor:pointer}
.send:hover{background:var(--glow)}
.send:disabled{opacity:.5;cursor:default}
.settings{border:1px solid var(--line);border-radius:6px;padding:0 18px}
.settings summary{min-height:44px;display:flex;align-items:center;cursor:pointer;color:var(--gold);font:italic 500 22px var(--display)}
.settings summary:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
.alertform{display:flex;flex-wrap:wrap;gap:14px 26px;align-items:flex-end;padding:4px 0 18px}
.field{display:flex;flex-direction:column;gap:4px;color:var(--muted);font-size:14px}
.field select,.field input{min-height:40px;padding:0 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--strong);font:16px var(--body)}
.field select:focus-visible,.field input:focus-visible,.check input:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
.field input:disabled{opacity:.5}
.check{display:flex;align-items:center;gap:10px;min-height:44px;color:var(--text);font-size:16px}
.check input{width:20px;height:20px;accent-color:var(--gold)}
.formbar{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center;flex-basis:100%}
.edetail{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--line);padding-top:10px;margin-top:6px}
.pline{font-size:14px;color:var(--text);overflow-wrap:anywhere}
.phead{font:italic 500 18px var(--display);color:var(--gold);margin-top:6px}
.pre{margin:0;padding:10px;border:1px solid var(--line);border-radius:6px;font:12px/1.4 ui-monospace,Consolas,monospace;color:var(--muted);white-space:pre-wrap;overflow-wrap:anywhere;max-height:240px;overflow:auto}
.efilter{display:flex;flex-wrap:wrap;gap:10px;margin:10px 0}
.efilter .field{flex:1 1 180px}
.empty,.status{color:var(--muted);font-style:italic}
.status{font-size:13px;text-align:center}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;

const SCRIPT = `
(function(){
var T=JSON.parse(document.getElementById("t").textContent);
var root=document.documentElement;
function store(k,v){try{if(v===undefined)return localStorage.getItem(k);localStorage.setItem(k,v)}catch(e){return null}}
function applyTheme(mode){if(mode==="light"||mode==="dark")root.setAttribute("data-theme",mode);else root.removeAttribute("data-theme");document.querySelectorAll(".theme button").forEach(function(b){b.setAttribute("aria-pressed",String(b.dataset.mode===(mode||"system")))})}
document.querySelectorAll(".theme button").forEach(function(b){b.addEventListener("click",function(){var m=b.dataset.mode;store("cresset-theme",m);applyTheme(m==="system"?null:m)})});
applyTheme(store("cresset-theme"));
function fmt(s,v){return s.replace(/\\{(\\w+)\\}/g,function(_,k){return v[k]===undefined?"":v[k]})}
function span(ms){var m=Math.max(1,Math.round(Math.abs(ms)/60000));if(m<60)return m+" min";var h=Math.round(m/60);if(h<48)return h+" h";return Math.round(h/24)+" d"}
function el(tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n}
function api(path,method,body){return fetch("/console/api"+path,{method:method||"GET",headers:{"X-Cresset-Console":"1","Content-Type":"application/json"},body:body?JSON.stringify(body):undefined,credentials:"same-origin",cache:"no-store"}).then(function(r){if(!r.ok)throw new Error(String(r.status));return r.json()})}
var settled={};
var decisionsEl=document.getElementById("decisions"),eventsEl=document.getElementById("events"),statusEl=document.getElementById("status");
function resultText(d){var o=d.options.filter(function(x){return x.id===d.option_id})[0];var choice=o?o.label:"";if(d.state==="dismissed")return T.result_dismissed;if(d.state==="defaulted")return fmt(T.result_defaulted,{choice:choice});if(d.option_id)return fmt(T.result_answered,{choice:choice});return fmt(T.result_text,{text:d.answer_text||""})}
var tab="waiting",logs={},drafts={};
function chip(label,ok){var c=el("span","chip"+(ok?" on":""));c.appendChild(el("span","dot"));c.appendChild(document.createTextNode(label+": "+(ok?T.health_ready:T.health_off)));return c}
function renderHealth(h){
var box=document.getElementById("health"),kids=[chip(T.health_telegram,h.telegram),chip(T.health_jev,h.jev),chip(T.health_discord,h.discord_adapter)];
function fact(t,warn){kids.push(el("span","fact"+(warn?" warn":""),t))}
if(h.oldest_open_decision_at)fact(fmt(T.health_waiting_oldest,{span:span(Date.now()-Date.parse(h.oldest_open_decision_at))}));
if(h.discord_adapter&&h.last_digest_at)fact(fmt(T.health_digest,{when:ago(h.last_digest_at)}));
if(h.day)fact(fmt(T.health_day,{answered:h.day.answered,acked:h.day.acked,failed:h.day.failed}),h.day.failed>0);
muted={};(h.muted||[]).forEach(function(m){muted[m.source]=m.until});
if(h.muted&&h.muted.length)fact(fmt(T.health_muted,{sources:h.muted.map(function(m){return m.source}).join(", ")}));
if(h.outbox_pending||h.outbox_failed)fact(fmt(T.health_outbox,{pending:h.outbox_pending,failed:h.outbox_failed}),h.outbox_failed>0);
box.replaceChildren.apply(box,kids)}
var pushBtn=document.getElementById("push"),pushMsg=document.getElementById("pushmsg");
function pushSupported(){return "serviceWorker" in navigator&&"PushManager" in window&&"Notification" in window}
function pushNote(t){pushMsg.textContent=t||T.push_note;pushMsg.className=t?"err":"tip";if(t)pushMsg.setAttribute("role","alert");else pushMsg.removeAttribute("role")}
function setPush(on){pushBtn.textContent=on?T.push_disable:T.push_enable;pushBtn.dataset.on=on?"1":"0";pushBtn.disabled=false}
function keyBytes(s){var p=s.replace(/-/g,"+").replace(/_/g,"/")+"=".repeat((4-s.length%4)%4),b=atob(p),o=new Uint8Array(b.length);for(var i=0;i<b.length;i++)o[i]=b.charCodeAt(i);return o}
function currentSub(){return navigator.serviceWorker.ready.then(function(r){return r.pushManager.getSubscription().then(function(s){return{reg:r,sub:s}})})}
function enablePush(){pushBtn.disabled=true;
Notification.requestPermission().then(function(p){if(p!=="granted"){pushNote(T.push_denied);setPush(false);return}
return currentSub().then(function(x){return api("/push-key").then(function(k){return x.reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:keyBytes(k.key)})}).then(function(s){var j=s.toJSON();return api("/push/subscribe","POST",{endpoint:j.endpoint,p256dh:j.keys.p256dh,auth:j.keys.auth}).catch(function(e){return s.unsubscribe().then(function(){throw e})})})}).then(function(){setPush(true);pushNote()})}).catch(function(){pushNote(T.push_failed);setPush(false)})}
function disablePush(){pushBtn.disabled=true;
currentSub().then(function(x){if(!x.sub)return;return api("/push/unsubscribe","POST",{endpoint:x.sub.endpoint}).then(function(){return x.sub.unsubscribe()})}).then(function(){setPush(false);pushNote()}).catch(function(){pushNote(T.push_failed);setPush(true)})}
if(pushSupported()){
pushBtn.addEventListener("click",function(){if(pushBtn.dataset.on==="1")disablePush();else enablePush()});
currentSub().then(function(x){setPush(Boolean(x.sub));if(!x.sub&&Notification.permission==="denied")pushNote(T.push_denied)}).catch(function(){})}
else{pushBtn.hidden=true;pushNote(T.push_unsupported)}
var af=document.getElementById("alertform"),amsg=document.getElementById("alertmsg"),azone="";
function quietFields(){af.elements.quiet_from.disabled=af.elements.quiet_to.disabled=!af.elements.quiet.checked;af.elements.nudge_at.disabled=!af.elements.nudge.checked}
function loadAlertSettings(){return api("/push-settings").then(function(s){var e=af.elements;e.max_tier.value=String(s.max_tier);e.decisions.checked=s.decisions;e.quiet.checked=s.quiet;e.quiet_from.value=s.quiet_from;e.quiet_to.value=s.quiet_to;e.nudge.checked=s.nudge;e.nudge_at.value=s.nudge_at;azone=s.tz;quietFields()}).catch(function(){})}
af.elements.quiet.addEventListener("change",quietFields);af.elements.nudge.addEventListener("change",quietFields);
document.getElementById("alertset").addEventListener("toggle",function(){if(this.open)loadAlertSettings()});
af.addEventListener("submit",function(ev){ev.preventDefault();var e=af.elements,btn=af.querySelector("button[type=submit]");btn.disabled=true;amsg.textContent="";amsg.className="tip";
var tz="";try{tz=Intl.DateTimeFormat().resolvedOptions().timeZone||""}catch(x){}
api("/push/settings","POST",{max_tier:Number(e.max_tier.value),decisions:e.decisions.checked,quiet:e.quiet.checked,quiet_from:e.quiet_from.value||"22:00",quiet_to:e.quiet_to.value||"07:00",nudge:e.nudge.checked,nudge_at:e.nudge_at.value||"09:00",tz:tz||azone||"UTC"}).then(function(s){azone=s.tz;amsg.textContent=T.alerts_saved}).catch(function(){amsg.textContent=T.alerts_save_failed;amsg.className="err";amsg.setAttribute("role","alert")}).then(function(){btn.disabled=false})});
quietFields();
function ago(iso){return span(Date.now()-Date.parse(iso))+" ago"}
function logLine(r){var t=new Date(r.at).toLocaleTimeString();if(r.route==="jev.classify")return t+"  "+fmt(T.log_jev,{status:r.status,detail:r.detail});return t+"  "+r.route+" "+r.status+(r.detail?": "+r.detail:"")}
function settledCard(d){
var c=el("article","card");
var m=el("div","meta");m.appendChild(el("span","",fmt(T.asked_by,{source:d.source,project:d.project})));
m.appendChild(el("span","due",fmt(T.settled_via,{who:d.answered_by||"default",when:d.answered_at?ago(d.answered_at):""})));
c.appendChild(m);c.appendChild(el("h3","",d.title));
c.appendChild(el("div","result",resultText(d)));
var box=el("div","logbox");box.hidden=true;
var tg=el("button","aside",T.details_show);tg.type="button";tg.setAttribute("aria-expanded","false");
tg.addEventListener("click",function(){
var open=box.hidden;box.hidden=!open;tg.textContent=open?T.details_hide:T.details_show;tg.setAttribute("aria-expanded",String(open));
if(open&&!logs[d.id]){api("/decisions/"+d.id+"/log").then(function(r){logs[d.id]=r.log||[];fill()}).catch(function(){box.replaceChildren(el("div","err",T.load_failed))})}
else fill()});
function fill(){var rows=logs[d.id];if(!rows)return;box.replaceChildren.apply(box,rows.length?rows.map(function(r){return el("div","logline",logLine(r))}):[el("div","empty",T.log_empty)])}
fill();
c.appendChild(tg);c.appendChild(box);return c}
function card(d){
var now=Date.now(),due=Date.parse(d.expires_at),over=due<now;
var c=el("article","card"+(over&&d.state==="open"?" overdue":""));
var m=el("div","meta");m.appendChild(el("span","",fmt(T.asked_by,{source:d.source,project:d.project})));
m.appendChild(el("span","due",fmt(over?T.due_overdue:T.due_future,{span:span(due-now)})));
c.appendChild(m);c.appendChild(el("h3","",d.title));
if(d.description)c.appendChild(el("p","detail",d.description));
var done=settled[d.id];
var opts=el("div","options");
function lock(){opts.querySelectorAll("button").forEach(function(b){b.disabled=true})}
function send(body,pressed){lock();if(pressed)pressed.setAttribute("aria-pressed","true");api("/decisions/"+d.id+"/answer","POST",body).then(function(r){settled[d.id]=r;load()}).catch(function(){var e=c.querySelector(".err")||el("div","err",T.answer_failed);e.setAttribute("role","alert");c.appendChild(e);opts.querySelectorAll("button").forEach(function(b){b.disabled=false});if(pressed)pressed.setAttribute("aria-pressed","false")})}
d.options.forEach(function(o){var b=el("button","opt",o.label);b.type="button";b.setAttribute("aria-pressed",String(d.option_id===o.id));b.disabled=d.state!=="open";b.addEventListener("click",function(){send({option:o.id},b)});opts.appendChild(b)});
if(d.state==="open"){var a=el("button","aside",T.set_aside);a.type="button";a.addEventListener("click",function(){send({dismiss:true})});opts.appendChild(a)}
c.appendChild(opts);
if(d.state==="open"){
var f=el("form","reply"),rid="reply-"+d.id,lb=el("label","sr",T.reply_label);lb.htmlFor=rid;
var ta=el("textarea");ta.id=rid;ta.rows=2;ta.maxLength=2000;ta.placeholder=T.reply_placeholder;ta.value=drafts[d.id]||"";
ta.addEventListener("input",function(){drafts[d.id]=ta.value});
var sb=el("button","send",T.reply_send);sb.type="submit";
f.addEventListener("submit",function(ev){ev.preventDefault();var text=ta.value.trim();if(!text)return;
sb.disabled=true;ta.disabled=true;var old=c.querySelector(".err");if(old)old.remove();
api("/decisions/"+d.id+"/reply","POST",{text:text}).then(function(r){delete drafts[d.id];settled[d.id]=r;load()}).catch(function(e){
sb.disabled=false;ta.disabled=false;var m=el("div","err",e&&e.message==="422"?T.reply_no_match:T.reply_failed);m.setAttribute("role","alert");f.after(m)})});
f.appendChild(lb);f.appendChild(ta);f.appendChild(sb);c.appendChild(f);
c.appendChild(el("div","tip",T.reply_tip))}else c.appendChild(el("div","result",resultText(d)));
return c}
var packets={},openEv={};
function pline(t){return el("div","pline",t)}
function phead(t){return el("div","phead",t)}
function stamp(iso){return new Date(iso).toLocaleTimeString()}
function packetView(p){
var o=[];
if(p.description)o.push(pline(p.description));
o.push(pline(fmt(T.event_where,{component:p.component,host:p.host,class:p.class})));
if(p.count>1)o.push(pline(fmt(T.event_seen,{count:p.count,first:stamp(p.first_seen),last:stamp(p.last_seen)})));
o.push(pline(fmt(T.event_assessment,{assessment:String(p.assessment||"unknown").replace(/_/g," ")})));
if(p.next_step)o.push(pline(fmt(T.event_next_step,{step:p.next_step})));
if(p.next_reminder_at)o.push(pline(fmt(T.event_next_reminder,{when:new Date(p.next_reminder_at).toLocaleString()})));
if(p.escalation&&p.escalation.length){o.push(phead(T.event_escalation));p.escalation.forEach(function(t){o.push(pline(t))})}
var extra=Boolean(p.next_reminder_at||(p.escalation&&p.escalation.length)||p.description||p.body||p.next_step||p.evidence||(p.history&&p.history.length)||(p.investigations&&p.investigations.length)||(p.deliveries&&p.deliveries.length));
if(!extra)o.push(pline(T.event_detail_empty));
if(p.body){o.push(phead(T.event_body));o.push(el("pre","pre",String(p.body).slice(0,4000)))}
if(p.evidence){o.push(phead(T.event_evidence));o.push(el("pre","pre",String(p.evidence).slice(0,1500)))}
if(p.history&&p.history.length){o.push(phead(T.event_history));p.history.forEach(function(h){o.push(pline(ago(h.created_at)+", "+h.state+(h.count>1?", x"+h.count:"")+(h.resolution?": "+h.resolution:"")))})}
if(p.investigations&&p.investigations.length){o.push(phead(T.event_investigations));p.investigations.forEach(function(i){o.push(pline(ago(i.requested_at)+", "+i.state+(i.agent?", "+i.agent:"")+(i.summary?": "+i.summary:"")))})}
if(p.deliveries&&p.deliveries.length){o.push(phead(T.event_deliveries));p.deliveries.forEach(function(d){o.push(pline(stamp(d.at)+"  "+d.route+" "+d.status+(d.detail?": "+d.detail:"")))})}
return o}
function eventDetails(e,b){
var box=el("div","edetail");box.hidden=!openEv[e.id];
var tg=el("button","aside",openEv[e.id]?T.event_details_hide:T.event_details_show);tg.type="button";tg.setAttribute("aria-expanded",String(Boolean(openEv[e.id])));
function fill(){var p=packets[e.id];if(p)box.replaceChildren.apply(box,packetView(p))}
tg.addEventListener("click",function(){var open=box.hidden;box.hidden=!open;openEv[e.id]=open;tg.textContent=open?T.event_details_hide:T.event_details_show;tg.setAttribute("aria-expanded",String(open));
if(!open){delete packets[e.id];return}
api("/events/"+e.id+"/packet").then(function(p){packets[e.id]=p;fill()}).catch(function(){box.replaceChildren(el("div","err",T.load_failed))})});
fill();b.appendChild(tg);b.appendChild(box)}
function eventRow(e){
var r=el("div","event");r.id="ev-"+e.id;if(deepEvent===e.id)r.className+=" focus";var t=el("div","tier",String(e.tier));t.style.color="var(--t"+e.tier+")";t.title=T["tier_"+e.tier];r.appendChild(t);
var b=el("div","ebody");b.appendChild(el("div","etitle",e.title));b.appendChild(el("div","esub",e.source+", "+span(Date.now()-Date.parse(e.created_at))));
var chips=[];if(e.flap_key)chips.push(T.event_held);if(e.acked_via)chips.push(fmt(T.event_acked_via,{where:e.acked_via.replace(/_/g," ")}));
if(chips.length)b.appendChild(el("div","esub",chips.join(" | ")));
eventDetails(e,b);
var bar=el("div","ebar");
var act=function(label,path,body){var k=el("button","ack",label);k.type="button";k.addEventListener("click",function(){bar.querySelectorAll("button").forEach(function(x){x.disabled=true});api(path,"POST",body).then(load).catch(function(){bar.querySelectorAll("button").forEach(function(x){x.disabled=false})})});bar.appendChild(k)};
if(e.state==="open")act(T.event_ack,"/events/"+e.id+"/ack",{});
if(e.state==="open"||e.state==="investigating")act(T.event_snooze,"/events/"+e.id+"/snooze",{});
if(e.state==="open")act(T.event_investigate,"/events/"+e.id+"/investigate",{});
if(e.tier>1){if(muted[e.source])act(T.event_unmute,"/sources/"+encodeURIComponent(e.source)+"/mute",{hours:0});else{act(T.event_mute_hour,"/sources/"+encodeURIComponent(e.source)+"/mute",{hours:1});act(T.event_mute_day,"/sources/"+encodeURIComponent(e.source)+"/mute",{hours:24})}}
if(bar.childNodes.length)b.appendChild(bar);
r.appendChild(b);
var key=e.state==="acked"?"acknowledged":e.state;
r.appendChild(el("div","estate "+e.state,T["state_"+key]||e.state));return r}
var evs=[],muted={},efilter={q:"",tier:0};
var deepEvent=(new URLSearchParams(location.search)).get("event"),deepDone=false;
if(deepEvent&&!/^[a-f0-9-]{36}$/.test(deepEvent))deepEvent=null;
if(deepEvent)openEv[deepEvent]=true;
function focusDeep(){
if(!deepEvent||deepDone)return;
var row=document.getElementById("ev-"+deepEvent);
if(!row)return;
deepDone=true;
api("/events/"+deepEvent+"/packet").then(function(p){packets[deepEvent]=p;renderEvents();var n=document.getElementById("ev-"+deepEvent);if(n)n.scrollIntoView({block:"center"})}).catch(function(){row.scrollIntoView({block:"center"})})}
function renderEvents(){var q=efilter.q.trim().toLowerCase();
var rows=evs.filter(function(e){if(efilter.tier&&e.tier>efilter.tier)return false;return !q||[e.title,e.source,e.host,e.component,e.class].join(" ").toLowerCase().indexOf(q)>=0});
eventsEl.replaceChildren.apply(eventsEl,rows.length?rows.map(eventRow):[el("p","empty",evs.length?T.events_no_match:T.events_empty)])}
document.getElementById("esearch").addEventListener("input",function(){efilter.q=this.value;renderEvents()});
document.getElementById("etier").addEventListener("change",function(){efilter.tier=Number(this.value);renderEvents()});
function setTab(t){tab=t;document.querySelectorAll(".tabs button").forEach(function(b){b.setAttribute("aria-selected",String(b.dataset.tab===t))});load()}
document.querySelectorAll(".tabs button").forEach(function(b){b.addEventListener("click",function(){setTab(b.dataset.tab)})});
document.addEventListener("keydown",function(ev){
if(ev.ctrlKey||ev.metaKey||ev.altKey||tab!=="waiting")return;
var n=/^[1-9]$/.test(ev.key)?Number(ev.key):0;if(!n)return;
var t=ev.target;if(t&&/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))return;
var first=decisionsEl.querySelector("article");if(!first)return;
var b=first.querySelectorAll(".opt")[n-1];if(b&&!b.disabled){ev.preventDefault();b.click()}});
function load(){
var want=tab==="settled"?"/settled":"/decisions";
return Promise.all([api(want),api("/events"),api("/health").catch(function(){return null})]).then(function(res){
var ds=res[0].decisions,es=res[1].events;
if(res[2])renderHealth(res[2]);
var ae=document.activeElement,typing=Boolean(ae&&ae.tagName==="TEXTAREA"&&decisionsEl.contains(ae));
var open=tab==="settled"?ds.filter(function(d){return d.state!=="open"}).sort(function(a,b){return Date.parse(b.answered_at||b.expires_at)-Date.parse(a.answered_at||a.expires_at)}):ds.filter(function(d){return d.state==="open"});
if(tab==="waiting")document.getElementById("dcount").textContent="("+open.length+")";
document.getElementById("keys").hidden=!(tab==="waiting"&&open.length);
if(!typing)decisionsEl.replaceChildren.apply(decisionsEl,open.length?open.map(tab==="settled"?settledCard:card):[el("p","empty",tab==="settled"?T.settled_empty:T.decisions_empty)]);
evs=es;renderEvents();focusDeep();
statusEl.textContent=fmt(T.refreshed,{time:new Date().toLocaleTimeString()})}).catch(function(){statusEl.textContent=T.load_failed;statusEl.setAttribute("role","alert")})}
if("serviceWorker" in navigator)navigator.serviceWorker.register("/console/sw.js",{scope:"/console"}).catch(function(){});
load();
setInterval(function(){if(!document.hidden)load()},30000);
document.addEventListener("visibilitychange",function(){if(!document.hidden)load()});
})();
`;

const ICONS = {
  system: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  light: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  dark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>',
};

const escapeHtml = (text: string): string => text.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);

const nav = (view: ConsoleView): string => {
  const link = (name: ConsoleView, href: string, label: string): string => `<a href="${href}" data-view="${name}"${view === name ? ' aria-current="page"' : ""}>${escapeHtml(label)}</a>`;
  return `<nav class="nav" id="nav" aria-label="${escapeHtml(CONSOLE_STRINGS.nav_label)}">${link("inbox", "/console", CONSOLE_STRINGS.nav_inbox)}${link("routing", "/console/routing", CONSOLE_STRINGS.nav_routing)}${link("channels", "/console/channels", CONSOLE_STRINGS.nav_channels)}${link("integrations", "/console/integrations", CONSOLE_STRINGS.nav_integrations)}${link("automation", "/console/automation", AUTOMATION_STRINGS.nav_automation)}</nav>`;
};

const routingView = (): string => `<div class="view" id="view-routing" hidden>
<h2 class="sr">${escapeHtml(CONSOLE_STRINGS.rt_heading)}</h2>
<p class="tip">${escapeHtml(CONSOLE_STRINGS.rt_intro)}</p>
<p class="err" id="rtload" role="alert" hidden></p>
<section class="panel" aria-labelledby="proph"><h2 id="proph">${escapeHtml(CONSOLE_STRINGS.prop_heading)}</h2><p class="tip">${escapeHtml(CONSOLE_STRINGS.prop_intro)}</p><p class="msg" id="propmsg" aria-live="polite" hidden></p><div id="proposals" class="panel"></div><div id="proprecent" class="panel" hidden></div></section>
<section class="panel" aria-labelledby="simh"><h2 id="simh">${escapeHtml(CONSOLE_STRINGS.sim_heading)}</h2><p class="tip">${escapeHtml(CONSOLE_STRINGS.sim_intro)}</p><form id="simform" class="panel"></form><div id="simout" class="simout" aria-live="polite" hidden></div></section>
<section class="panel" aria-labelledby="rulesh"><h2 id="rulesh">${escapeHtml(CONSOLE_STRINGS.rules_heading)}</h2><p class="tip">${escapeHtml(CONSOLE_STRINGS.rules_intro)}</p><div id="rules" class="panel"></div></section>
<section class="panel" aria-labelledby="routesh"><h2 id="routesh">${escapeHtml(CONSOLE_STRINGS.routes_heading)}</h2><p class="tip">${escapeHtml(CONSOLE_STRINGS.routes_intro)}</p><div id="defroute"></div><div id="routes" class="panel"></div></section>
<section class="panel" aria-labelledby="histh"><h2 id="histh">${escapeHtml(CONSOLE_STRINGS.hist_heading)}</h2><div id="history" class="panel"></div></section>
<p class="tip"><a href="/console/docs">${escapeHtml(CONSOLE_STRINGS.docs_link)}</a></p>
</div>`;

const channelsView = (): string => `<div class="view" id="view-channels" hidden>
<h2 class="sr">${escapeHtml(CONSOLE_STRINGS.ch_heading)}</h2>
<p class="tip">${escapeHtml(CONSOLE_STRINGS.ch_intro)}</p>
<p class="err" id="chload" role="alert" hidden></p>
<div id="chcards" class="chcards"></div>
<p class="tip">${escapeHtml(CONSOLE_STRINGS.ch_changed)}</p>
</div>`;

const integrationsView = (): string => `<div class="view" id="view-integrations" hidden>
<h2 class="sr">${escapeHtml(CONSOLE_STRINGS.int_heading)}</h2>
<p class="tip">${escapeHtml(CONSOLE_STRINGS.int_intro)}</p>
<p class="tip" id="intsum" aria-live="polite"></p>
<p class="msg" id="intmsg" aria-live="polite" hidden></p>
<div class="intfield">
<label class="field"><span>${escapeHtml(CONSOLE_STRINGS.int_default_label)}</span><select id="intdefault" disabled>${ROUTING_DATA.modes.map((mode) => `<option value="${mode}">${escapeHtml(CONSOLE_STRINGS[`int_choice_${mode}`])}</option>`).join("")}</select></label>
<div class="err" id="intdefaultmsg" role="status"></div>
</div>
<section class="panel" aria-labelledby="intunregisteredheading"><h2 id="intunregisteredheading">${escapeHtml(CONSOLE_STRINGS.int_unregistered_heading)}</h2><div id="intunregistered" class="panel"></div></section>
<div id="intlist" class="stack"></div>
<p class="tip">${escapeHtml(CONSOLE_STRINGS.int_note)}</p>
</div>`;

const draftBar = (): string => `<div id="draftbar-host" hidden><div class="draftbar" id="draftbar" hidden>
<div class="controls" id="draftctl" hidden><span class="msg">${escapeHtml(CONSOLE_STRINGS.draft_unsaved)}</span><label class="field"><span class="sr">${escapeHtml(CONSOLE_STRINGS.draft_label)}</span><input type="text" id="draftlabel" maxlength="80" placeholder="${escapeHtml(CONSOLE_STRINGS.draft_label)}"></label><button type="button" class="send" id="draftsave">${escapeHtml(CONSOLE_STRINGS.draft_save)}</button><button type="button" class="mini" id="draftdiscard">${escapeHtml(CONSOLE_STRINGS.draft_discard)}</button></div>
<div class="msg tip" id="draftmsg" aria-live="polite"></div><ul class="issues" id="draftissues" hidden></ul><button type="button" class="mini" id="draftreload" hidden>${escapeHtml(CONSOLE_STRINGS.draft_reload)}</button>
</div></div>`;

export function consolePage(nonce: string, view: ConsoleView = "inbox"): string {
  const strings = JSON.stringify({ ...CONSOLE_STRINGS, ...AUTOMATION_STRINGS }).replace(/</g, "\\u003c");
  const data = JSON.stringify(ROUTING_DATA).replace(/</g, "\\u003c");
  const themeButtons = (["system", "light", "dark"] as const).map((mode) => `<button type="button" data-mode="${mode}" aria-pressed="false">${ICONS[mode]}${escapeHtml(CONSOLE_STRINGS[`theme_${mode}`])}</button>`).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#120e0b">
<link rel="manifest" href="/console/manifest.webmanifest" crossorigin="use-credentials">
<link rel="icon" type="image/png" href="/console/icon-192.png">
<link rel="apple-touch-icon" href="/console/apple-touch-icon.png">
<title>${escapeHtml(CONSOLE_STRINGS.page_title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,500;0,600;1,500;1,600&family=Alegreya+Sans:wght@400;500;700&display=swap" rel="stylesheet">
<style nonce="${nonce}">${STYLE}${ROUTING_STYLE}</style>
</head>
<body data-view="${view}">
<main>
<header>
<h1>Cresset</h1>
<span class="tagline">${escapeHtml(CONSOLE_STRINGS.tagline)}</span>
<span class="grow"></span>
<div class="theme" role="group" aria-label="${escapeHtml(CONSOLE_STRINGS.theme_group)}">${themeButtons}</div>
</header>
<div class="rule"></div>
${nav(view)}
<div class="view" id="view-inbox"${view === "inbox" ? "" : " hidden"}>
<div class="strip"><div class="health" id="health"></div><div class="alerts"><button type="button" class="alertbtn" id="push" data-on="0" disabled>${escapeHtml(CONSOLE_STRINGS.push_enable)}</button><span class="tip" id="pushmsg">${escapeHtml(CONSOLE_STRINGS.push_note)}</span></div></div>
<details class="settings" id="alertset"><summary>${escapeHtml(CONSOLE_STRINGS.alerts_heading)}</summary>
<form id="alertform" class="alertform">
<label class="field"><span>${escapeHtml(CONSOLE_STRINGS.alerts_tiers_label)}</span><select name="max_tier"><option value="1">${escapeHtml(CONSOLE_STRINGS.alerts_tier_critical)}</option><option value="2" selected>${escapeHtml(CONSOLE_STRINGS.alerts_tier_high)}</option></select></label>
<label class="check"><input type="checkbox" name="decisions" checked><span>${escapeHtml(CONSOLE_STRINGS.alerts_decisions)}</span></label>
<label class="check"><input type="checkbox" name="quiet"><span>${escapeHtml(CONSOLE_STRINGS.alerts_quiet)}</span></label>
<label class="field"><span>${escapeHtml(CONSOLE_STRINGS.alerts_quiet_from)}</span><input type="time" name="quiet_from" value="22:00" required></label>
<label class="field"><span>${escapeHtml(CONSOLE_STRINGS.alerts_quiet_to)}</span><input type="time" name="quiet_to" value="07:00" required></label>
<label class="check"><input type="checkbox" name="nudge"><span>${escapeHtml(CONSOLE_STRINGS.alerts_nudge)}</span></label>
<label class="field"><span>${escapeHtml(CONSOLE_STRINGS.alerts_nudge_at)}</span><input type="time" name="nudge_at" value="09:00" required></label>
<div class="formbar"><button type="submit" class="send">${escapeHtml(CONSOLE_STRINGS.alerts_save)}</button><span class="tip" id="alertmsg" aria-live="polite"></span></div>
</form>
</details>
<div class="cols">
<section class="decisions" aria-labelledby="dh"><h2 id="dh" class="sr">${escapeHtml(CONSOLE_STRINGS.decisions_heading)}</h2><div class="tabs" role="group" aria-label="${escapeHtml(CONSOLE_STRINGS.decisions_heading)}"><button type="button" data-tab="waiting" aria-selected="true">${escapeHtml(CONSOLE_STRINGS.tab_waiting)} <span class="count" id="dcount"></span></button><button type="button" data-tab="settled" aria-selected="false">${escapeHtml(CONSOLE_STRINGS.tab_settled)}</button></div><p class="tip" id="keys" hidden>${escapeHtml(CONSOLE_STRINGS.keys_hint)}</p><div id="decisions" class="stack"></div></section>
<section class="events" aria-labelledby="eh"><h2 id="eh">${escapeHtml(CONSOLE_STRINGS.events_heading)}</h2><div class="efilter"><label class="field"><input type="search" id="esearch" autocomplete="off" aria-label="${escapeHtml(CONSOLE_STRINGS.events_search_label)}" placeholder="${escapeHtml(CONSOLE_STRINGS.events_search_placeholder)}"></label><label class="field"><select id="etier" aria-label="${escapeHtml(CONSOLE_STRINGS.events_tier_label)}"><option value="0">${escapeHtml(CONSOLE_STRINGS.events_tier_all)}</option><option value="1">${escapeHtml(CONSOLE_STRINGS.events_tier_1)}</option><option value="2">${escapeHtml(CONSOLE_STRINGS.events_tier_2)}</option><option value="3">${escapeHtml(CONSOLE_STRINGS.events_tier_3)}</option></select></label></div><div id="events"></div></section>
</div>
<p class="status" id="status" aria-live="polite"></p>
</div>
${routingView()}
${channelsView()}
${integrationsView()}
${automationView()}
${draftBar()}
</main>
<script type="application/json" id="t">${strings}</script>
<script type="application/json" id="rd">${data}</script>
<script nonce="${nonce}">${SCRIPT}</script>
<script nonce="${nonce}">${ROUTING_SCRIPT}</script>
</body>
</html>`;
}

export const CONSOLE_SW = `const C="cresset-shell-2";
const ANSWERED=${JSON.stringify(CONSOLE_STRINGS.result_answered)};
const FAILED=${JSON.stringify(CONSOLE_STRINGS.push_answer_failed)};
const HANDLED=${JSON.stringify(AUTOMATION_STRINGS.push_handled_title)};
const ICON="/console/icon-192.png";
self.addEventListener("install",()=>{self.skipWaiting()});
self.addEventListener("activate",(e)=>{e.waitUntil(Promise.all([self.clients.claim(),caches.keys().then((ks)=>Promise.all(ks.filter((k)=>k!==C).map((k)=>caches.delete(k))))]))});
self.addEventListener("push",(e)=>{
let d={};try{d=e.data?e.data.json():{}}catch(_){d={}}
const dec=d.decision&&typeof d.decision.id==="string"&&Array.isArray(d.decision.options)&&d.decision.options.length>0&&d.decision.options.length<=2?d.decision:null;
if(d.clear){e.waitUntil(self.registration.getNotifications().then((ns)=>{for(const n of ns){if(String(n.tag).startsWith(String(d.tag)))n.close()}return self.registration.showNotification(String(d.title||HANDLED).slice(0,120),{tag:"cresset-handled",icon:ICON,badge:ICON,silent:true}).then(()=>new Promise((r)=>setTimeout(r,600))).then(()=>self.registration.getNotifications({tag:"cresset-handled"})).then((hs)=>{for(const h of hs)h.close()})}));return}
const o={body:String(d.body||"").slice(0,240),tag:String(d.tag||"cresset"),icon:ICON,badge:ICON,data:{decision:dec}};
if(dec)o.actions=dec.options.map((x)=>({action:String(x.id),title:String(x.label).slice(0,40)}));
e.waitUntil(self.registration.showNotification(String(d.title||"Cresset").slice(0,120),o))});
self.addEventListener("notificationclick",(e)=>{
const n=e.notification,dec=n.data&&n.data.decision;
n.close();
if(e.action&&dec){
const opt=dec.options.find((x)=>String(x.id)===e.action);
if(opt){
e.waitUntil(fetch("/console/api/decisions/"+encodeURIComponent(dec.id)+"/answer",{method:"POST",credentials:"same-origin",redirect:"manual",headers:{"X-Cresset-Console":"1","Content-Type":"application/json"},body:JSON.stringify({option:opt.id})}).then((r)=>{if(!r.ok)throw new Error("x");return self.registration.showNotification(ANSWERED.replace("{choice}",String(opt.label)),{tag:n.tag,icon:ICON,badge:ICON,silent:true})}).catch(()=>self.registration.showNotification(FAILED,{tag:n.tag,icon:ICON,badge:ICON})));
return}}
e.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then((cs)=>{for(const c of cs){if(new URL(c.url).pathname==="/console"&&"focus" in c)return c.focus()}return self.clients.openWindow("/console")}))});
self.addEventListener("fetch",(e)=>{
const u=new URL(e.request.url);
if(e.request.mode!=="navigate"||u.pathname!=="/console")return;
e.respondWith(fetch(e.request).then((r)=>{if(r.ok&&r.type==="basic"){const copy=r.clone();caches.open(C).then((c)=>c.put("/console",copy))}return r}).catch(()=>caches.match("/console").then((r)=>r||Response.error())))});
`;

export function consoleManifest(): string {
  return JSON.stringify({
    name: CONSOLE_STRINGS.page_title,
    short_name: "Cresset",
    description: CONSOLE_STRINGS.manifest_description,
    start_url: "/console",
    scope: "/console",
    display: "standalone",
    background_color: "#120e0b",
    theme_color: "#120e0b",
    icons: [
      { src: "/console/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/console/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/console/icon-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  });
}

export function consoleIcon(name: string): Uint8Array | undefined {
  const key = { "icon-192.png": "icon192", "icon-512.png": "icon512", "icon-maskable.png": "maskable512", "apple-touch-icon.png": "apple180" }[name];
  if (key === undefined) return undefined;
  return Uint8Array.from(atob(ICONS_B64[key as keyof typeof ICONS_B64]), (char) => char.charCodeAt(0));
}
