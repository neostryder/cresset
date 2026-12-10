import { AUTOMATION_SCRIPT } from "./console-automation";
import { INTEGRATION_MODES } from "./integrations";
import { CATEGORIES } from "./routing";
import { EVENT_KINDS, EVENT_SCOPES } from "./types";

/** Option lists the routing pages need; the same arrays the Hub validates against. */
export const ROUTING_DATA = { kinds: EVENT_KINDS, scopes: EVENT_SCOPES, categories: CATEGORIES, modes: INTEGRATION_MODES };

export const ROUTING_STYLE = `
.nav{display:flex;gap:22px;border-bottom:1px solid var(--line)}
.nav a{display:inline-flex;align-items:center;min-height:44px;padding:0 2px;border-bottom:2px solid transparent;margin-bottom:-1px;color:var(--muted);font:italic 500 26px var(--display);text-decoration:none}
.nav a[aria-current=page]{color:var(--text);border-bottom-color:var(--gold)}
.nav a:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
.stack{display:flex;flex-direction:column;gap:18px}
.view{display:flex;flex-direction:column;gap:26px}
.panel{display:flex;flex-direction:column;gap:14px;min-width:0}
.mini{display:inline-flex;align-items:center;min-height:36px;padding:0 14px;border-radius:18px;border:1px solid var(--line);background:transparent;color:var(--text);font:500 14px var(--body);cursor:pointer}
.mini:hover{background:var(--glow)}
.mini:disabled{opacity:.5;cursor:default}
.mini:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
.mini.danger{color:var(--t1)}
.rrow{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border:1px solid var(--line);border-radius:6px;background:linear-gradient(180deg,var(--card),var(--card2))}
.rrow.off .rname{opacity:.6}
.rtop{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center}
.rname{font:600 20px/1.2 var(--display);color:var(--strong);overflow-wrap:anywhere}
.badge{display:inline-flex;align-items:center;min-height:24px;padding:0 10px;border:1px solid var(--line);border-radius:12px;color:var(--muted);font-size:13px}
.badge.on{color:var(--text);border-color:var(--ok)}
.rsum{color:var(--muted);font-size:14px;overflow-wrap:anywhere}
.rbar{display:flex;flex-wrap:wrap;gap:8px 10px;align-items:center}
.rbar .check{min-height:36px}
.editor{display:flex;flex-wrap:wrap;gap:14px 22px;align-items:flex-end;border-top:1px solid var(--line);padding-top:12px}
.editor .field{flex:1 1 200px}
.editor .field select,.editor .field input[type=text],.editor .field input[type=datetime-local]{width:100%}
.hint{color:var(--muted);font-size:13px;flex-basis:100%}
.step{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center}
.step select{min-height:40px;padding:0 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--strong);font:16px var(--body)}
.simform{display:flex;flex-wrap:wrap;gap:14px 20px;align-items:flex-end}
.simform .field{flex:1 1 180px}
.simform .field select,.simform .field input[type=text],.simform .field input[type=datetime-local]{width:100%}
.simout{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--line);padding-top:12px}
.simout .step-send{color:var(--ok)}
.simout .step-skip{color:var(--muted)}
#draftbar-host{position:sticky;bottom:0;z-index:5;padding-bottom:8px}
.draftbar{display:flex;flex-direction:column;gap:8px;padding:12px 16px;border:1px solid var(--gold);border-radius:6px;background:var(--card);box-shadow:0 0 28px var(--glow)}
.draftbar .controls{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center}
.draftbar .field{flex:1 1 220px}
.draftbar .field input{width:100%}
.issues{margin:0;padding-left:20px;color:var(--t1);font-size:14px}
.hrow{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line)}
.hrow .hlabel{flex:1 1 260px;min-width:0;overflow-wrap:anywhere}
.chcards{display:flex;flex-wrap:wrap;gap:18px}
.chcard{flex:1 1 300px;max-width:420px}
.msg{font-size:14px}
.intchoices{display:flex;flex-wrap:wrap;gap:10px 22px}
.intchoices .intfield{flex:1 1 240px}
.intfield{min-width:0}
.intfield select{width:100%}
@media (max-width:600px){.nav{flex-wrap:wrap;gap:0 14px}}
`;

/** Routing and Channels pages, plus the view switcher. Written with String.raw so the browser code reads as typed. */
export const ROUTING_SCRIPT = String.raw`
(function(){
var T=JSON.parse(document.getElementById("t").textContent),D=JSON.parse(document.getElementById("rd").textContent);
function fmt(s,v){return s.replace(/\{(\w+)\}/g,function(_,k){return v[k]===undefined?"":v[k]})}
function el(tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n}
function clone(o){return JSON.parse(JSON.stringify(o))}
function uid(p){return p+"-"+Math.random().toString(36).slice(2,8)}
function api(path,method,body){return fetch("/console/api"+path,{method:method||"GET",headers:{"X-Cresset-Console":"1","Content-Type":"application/json"},body:body?JSON.stringify(body):undefined,credentials:"same-origin",cache:"no-store"}).then(function(r){return r.json().catch(function(){return {}}).then(function(j){if(!r.ok){var e=new Error(String(r.status));e.status=r.status;e.body=j;throw e}return j})})}
var S={cfg:null,saved:null,version:null,versions:[],available:{},discordTargets:[],discordRecipient:"",health:{},agents:[],can_undo:false,can_redo:false,editing:null,loaded:false};
function dirty(){return S.cfg!==null&&JSON.stringify(S.cfg)!==JSON.stringify(S.saved)}

var views=["inbox","routing","channels","integrations","automation"],paths={inbox:"/console",routing:"/console/routing",channels:"/console/channels",integrations:"/console/integrations",automation:"/console/automation"};
var cur=document.body.getAttribute("data-view")||"inbox";
function viewOf(p){return p==="/console/routing"?"routing":p==="/console/channels"?"channels":p==="/console/integrations"?"integrations":p==="/console/automation"?"automation":"inbox"}
function showView(v,push){
cur=v;
views.forEach(function(n){document.getElementById("view-"+n).hidden=n!==v});
document.querySelectorAll("#nav a").forEach(function(a){if(a.dataset.view===v)a.setAttribute("aria-current","page");else a.removeAttribute("aria-current")});
if(push)history.pushState({v:v},"",paths[v]);
document.getElementById("draftbar-host").hidden=v==="inbox"||v==="integrations"||v==="automation";
if(v!=="inbox")enter()}
document.querySelectorAll("#nav a").forEach(function(a){a.addEventListener("click",function(ev){if(ev.ctrlKey||ev.metaKey||ev.shiftKey||ev.button)return;ev.preventDefault();showView(a.dataset.view,true)})});
window.addEventListener("popstate",function(){showView(viewOf(location.pathname),false)});

var rulesEl=document.getElementById("rules"),routesEl=document.getElementById("routes"),histEl=document.getElementById("history"),chEl=document.getElementById("chcards"),defEl=document.getElementById("defroute");
var simOut=document.getElementById("simout"),errEls=[document.getElementById("rtload"),document.getElementById("chload")];
var barEl=document.getElementById("draftbar"),barCtl=document.getElementById("draftctl"),msgEl=document.getElementById("draftmsg"),issuesEl=document.getElementById("draftissues"),labelIn=document.getElementById("draftlabel"),saveBtn=document.getElementById("draftsave"),discardBtn=document.getElementById("draftdiscard"),reloadBtn=document.getElementById("draftreload");

function lab(text,ctrl,cls){var l=el("label","field"+(cls?" "+cls:""));l.appendChild(el("span","",text));l.appendChild(ctrl);return l}
function check(text,on,fn){var l=el("label","check"),i=el("input");i.type="checkbox";i.checked=Boolean(on);i.addEventListener("change",function(){fn(i.checked)});l.appendChild(i);l.appendChild(el("span","",text));return l}
function btn(text,fn,cls){var b=el("button","mini"+(cls?" "+cls:""),text);b.type="button";b.addEventListener("click",fn);return b}
function textCtl(obj,key,max){var i=el("input");i.type="text";i.maxLength=max||120;i.value=obj[key]===undefined?"":obj[key];i.addEventListener("input",function(){if(i.value==="")delete obj[key];else obj[key]=i.value;updateBar()});return i}
function selCtl(obj,key,opts,anyText,num){var s=el("select");if(anyText!==null){var a=el("option","",anyText);a.value="";s.appendChild(a)}opts.forEach(function(x){var o=el("option","",x.label);o.value=String(x.value);s.appendChild(o)});s.value=obj[key]===undefined?"":String(obj[key]);s.addEventListener("change",function(){if(s.value==="")delete obj[key];else obj[key]=num?Number(s.value):s.value;updateBar()});return s}
function plain(list){return list.map(function(x){return{value:x,label:x}})}
var tiers=[1,2,3,4,5].map(function(n){return{value:n,label:String(n)}});
function routeName(id){var r=S.cfg.routes.filter(function(x){return x.id===id})[0];return r?r.name:id}
function channelName(id){var c=S.cfg.channels.filter(function(x){return x.id===id})[0];return c?c.name:id}

function matchSummary(m){var p=[];["source","host","component","class","project","kind","scope","category"].forEach(function(k){if(m[k]!==undefined)p.push(k+": "+m[k])});if(m.has_body!==undefined)p.push("body: "+(m.has_body?T.rule_body_yes:T.rule_body_no));if(m.tier_min!==undefined||m.tier_max!==undefined)p.push("tier: "+(m.tier_min||1)+"-"+(m.tier_max||5));return p.length?p.join(", "):T.rule_match_any}

function move(i,d){var r=S.cfg.rules,j=i+d;if(j<0||j>=r.length)return;var t=r[i];r[i]=r[j];r[j]=t;renderRules();updateBar()}
function ruleEditor(r){
var box=el("div","editor"),o=r.options;
box.appendChild(lab(T.rule_name,textCtl(r,"name",80)));
var rs=selCtl(r,"route",S.cfg.routes.map(function(x){return{value:x.id,label:x.name}}),null);box.appendChild(lab(T.rule_route_label,rs));
["source","host","component","class","project"].forEach(function(k){box.appendChild(lab(T["sim_f_"+k],textCtl(r.match,k)))});
box.appendChild(el("div","hint",T.rule_pattern_hint));
box.appendChild(lab(T.sim_f_kind,selCtl(r.match,"kind",plain(D.kinds),T.rule_any)));
box.appendChild(lab(T.sim_f_scope,selCtl(r.match,"scope",plain(D.scopes),T.rule_any)));
box.appendChild(lab("Category",selCtl(r.match,"category",plain(D.categories),T.rule_any)));
var bs=el("select");[["",T.rule_any],["yes",T.rule_body_yes],["no",T.rule_body_no]].forEach(function(x){var o=el("option","",x[1]);o.value=x[0];bs.appendChild(o)});bs.value=r.match.has_body===undefined?"":r.match.has_body?"yes":"no";bs.addEventListener("change",function(){if(bs.value==="")delete r.match.has_body;else r.match.has_body=bs.value==="yes";updateBar()});box.appendChild(lab(T.rule_body_label,bs));
box.appendChild(lab(T.rule_tier_min,selCtl(r.match,"tier_min",tiers,T.rule_any,true)));
box.appendChild(lab(T.rule_tier_max,selCtl(r.match,"tier_max",tiers,T.rule_any,true)));
box.appendChild(lab(T.rule_mute_label,selCtl(o,"mute",[{value:"respect",label:T.rule_mute_respect},{value:"ignore",label:T.rule_mute_ignore}],null)));
box.appendChild(lab(T.rule_quiet_label,selCtl(o,"quiet",[{value:"respect",label:T.rule_quiet_respect},{value:"ignore",label:T.rule_quiet_ignore}],null)));
box.appendChild(lab(T.rule_push_max,selCtl(o,"push_max_tier",tiers,T.rule_push_default,true)));
box.appendChild(lab(T.rule_presence_label,selCtl(o,"presence",[{value:"off",label:T.rule_presence_off},{value:"toast",label:T.rule_presence_toast}],null)));
return box}
function ruleRow(r,i){
var row=el("div","rrow"+(r.enabled?"":" off")),top=el("div","rtop");
top.appendChild(el("span","rname",r.name));
if(!r.enabled)top.appendChild(el("span","badge",T.rule_state_off));
top.appendChild(el("span","rsum",matchSummary(r.match)));
top.appendChild(el("span","rsum",fmt(T.rule_route,{route:routeName(r.route)})));
row.appendChild(top);
var bar=el("div","rbar");
bar.appendChild(check(T.rule_enabled,r.enabled,function(v){r.enabled=v;renderRules();updateBar()}));
var up=btn(T.rule_up,function(){move(i,-1)});up.disabled=i===0;bar.appendChild(up);
var dn=btn(T.rule_down,function(){move(i,1)});dn.disabled=i===S.cfg.rules.length-1;bar.appendChild(dn);
var editing=S.editing===r.id;
var ed=btn(editing?T.rule_done:T.rule_edit,function(){S.editing=editing?null:r.id;renderRules()});ed.setAttribute("aria-expanded",String(editing));bar.appendChild(ed);
bar.appendChild(btn(T.rule_delete,function(){S.cfg.rules.splice(i,1);if(S.editing===r.id)S.editing=null;renderRules();updateBar()},"danger"));
row.appendChild(bar);
if(editing)row.appendChild(ruleEditor(r));
return row}
function renderRules(){
var kids=S.cfg.rules.map(ruleRow);
var add=btn(T.rule_add,function(){var r={id:uid("rule"),name:T.rule_new_name,enabled:true,match:{},route:S.cfg.default_route,options:{mute:"respect",quiet:"respect"}};S.cfg.rules.push(r);S.editing=r.id;renderRules();updateBar()});
kids.push(add);rulesEl.replaceChildren.apply(rulesEl,kids)}

function stepList(route,key,heading){
var box=el("div","panel"),list=route[key];
box.appendChild(el("div","phead",heading));
if(!list.length&&key==="steps")box.appendChild(el("div","empty",T.route_no_steps));
list.forEach(function(st,i){
var used=list.filter(function(x,j){return j!==i}).map(function(x){return x.channel});
var s=el("select");s.setAttribute("aria-label",T.route_pick_channel);
S.cfg.channels.filter(function(c){return used.indexOf(c.id)<0}).forEach(function(c){var o=el("option","",c.name);o.value=c.id;s.appendChild(o)});
s.value=st.channel;s.addEventListener("change",function(){st.channel=s.value;updateBar()});
var row=el("div","step");row.appendChild(s);row.appendChild(check(T.route_if_body,st.if_body,function(v){st.if_body=v;updateBar()}));row.appendChild(check(T.route_silent,st.silent,function(v){st.silent=v;updateBar()}));
row.appendChild(btn(T.route_remove_step,function(){list.splice(i,1);renderRoutes();updateBar()}));
box.appendChild(row)});
var free=S.cfg.channels.filter(function(c){return !list.some(function(x){return x.channel===c.id})})[0];
var add=btn(T.route_add_step,function(){list.push({channel:free.id,if_body:false,silent:false});renderRoutes();updateBar()});add.disabled=!free;
box.appendChild(add);return box}
function ladderList(route){
var box=el("div","panel"),rungs=route.escalate||[];
box.appendChild(el("div","phead",T.route_ladder));
if(!rungs.length)box.appendChild(el("div","empty",T.route_ladder_none));
rungs.forEach(function(rung,i){
var r=el("div","rrow"),m=el("input");m.type="number";m.min="1";m.max="1440";m.step="1";m.value=String(rung.after_min);
m.addEventListener("change",function(){var n=Number(m.value);if(Number.isInteger(n)&&n>=1&&n<=1440){rung.after_min=n;updateBar()}else m.value=String(rung.after_min)});
r.appendChild(el("div","rsum",T.route_rung));r.appendChild(lab(T.route_rung_after,m));
r.appendChild(stepList(rung,"steps",T.route_steps));
r.appendChild(btn(T.route_remove_rung,function(){rungs.splice(i,1);if(!rungs.length)delete route.escalate;renderRoutes();updateBar()},"danger"));
box.appendChild(r)});
var add=btn(T.route_add_rung,function(){var first=S.cfg.channels[0];if(!route.escalate)route.escalate=[];route.escalate.push({after_min:15,steps:[{channel:first.id,if_body:false,silent:false}]});renderRoutes();updateBar()});add.disabled=rungs.length>=6||!S.cfg.channels.length;
box.appendChild(add);return box}
function routeCard(route,i){
var c=el("article","card"),ru=S.cfg.rules.filter(function(r){return r.route===route.id});
var nm=textCtl(route,"name",80);nm.addEventListener("change",function(){renderRules();renderDefault()});
c.appendChild(lab(T.route_name,nm));
c.appendChild(check(T.route_hold,route.hold,function(v){route.hold=v;updateBar()}));
c.appendChild(stepList(route,"steps",T.route_steps));
c.appendChild(stepList(route,"fallback",T.route_fallback));
c.appendChild(ladderList(route));
if(route.repeat)c.appendChild(el("div","rsum",fmt(T.ch_repeat,{minutes:route.repeat.every_min,times:route.repeat.times})));
if(route.id!==S.cfg.default_route){
var del=btn(T.route_delete,function(){S.cfg.routes.splice(i,1);renderRoutes();renderDefault();updateBar()},"danger");del.disabled=ru.length>0;c.appendChild(del);
if(ru.length)c.appendChild(el("div","tip",fmt(T.route_in_use,{rules:ru.map(function(r){return r.name}).join(", ")})))}
return c}
function renderRoutes(){
var kids=S.cfg.routes.map(routeCard);
kids.push(btn(T.route_add,function(){S.cfg.routes.push({id:uid("route"),name:T.route_new_name,hold:false,steps:[],fallback:[]});renderRoutes();renderDefault();updateBar()}));
routesEl.replaceChildren.apply(routesEl,kids)}
function renderDefault(){
var s=el("select");S.cfg.routes.forEach(function(r){var o=el("option","",r.name);o.value=r.id;s.appendChild(o)});s.value=S.cfg.default_route;
s.addEventListener("change",function(){S.cfg.default_route=s.value;renderRoutes();renderRules();updateBar()});
defEl.replaceChildren(lab(T.route_default_label,s))}

function when(iso){return new Date(iso).toLocaleString()}
function historyAct(path,done){
setMsg("");
api(path,"POST",{}).then(function(s){applyState(s,false);renderAll();setMsg(fmt(T[done],{version:s.version}),"ok")}).catch(function(){setMsg(T.hist_failed,"err")})}
function renderHistory(){
var kids=[],d=dirty(),bar=el("div","rbar");
var un=btn(T.hist_undo,function(){historyAct("/routing/undo","hist_went_back")});un.disabled=d||!S.can_undo;bar.appendChild(un);
var re=btn(T.hist_redo,function(){historyAct("/routing/redo","hist_went_forward")});re.disabled=d||!S.can_redo;bar.appendChild(re);
kids.push(bar);
S.versions.forEach(function(v){
var r=el("div","hrow");r.appendChild(el("span","hlabel",fmt(T.hist_version,{id:v.id,label:v.label,when:when(v.at)})));
if(v.id===S.version)r.appendChild(el("span","badge on",T.hist_current));
else{var b=btn(T.hist_restore,function(){setMsg("");api("/routing/restore","POST",{version:v.id}).then(function(s){applyState(s,false);renderAll();setMsg(fmt(T.hist_restored,{version:v.id}),"ok")}).catch(function(){setMsg(T.hist_failed,"err")})});b.disabled=d;r.appendChild(b)}
kids.push(r)});
histEl.replaceChildren.apply(histEl,kids)}

var testMsgs={};
var NEWKIND={imessage:1,email:1,toast:1,teams:1};
function issueText(d){
d=String(d||"");var m=/^http_(\d+)$/.exec(d);
if(m)return fmt(T.ch_issue_http,{status:m[1]});
return T["ch_issue_"+d]||T.ch_issue_other}
function chCard(c){
var card=el("article","card chcard"),on=c.enabled;
card.appendChild(el("h3","",c.name));
var chips=el("div","rbar");
chips.appendChild(el("span","badge",T["ch_kind_"+c.kind]||c.kind));
chips.appendChild(el("span","badge",c.audience==="owner"?T.ch_audience_owner:T.ch_audience_shared));
var h=NEWKIND[c.kind]?S.health[c.id]:null;
if(h)chips.appendChild(el("span","badge"+(h.state==="ok"?" on":""),T["ch_health_"+h.state]||h.state));
else chips.appendChild(el("span","badge"+(S.available[c.id]?" on":""),S.available[c.id]?T.ch_ready:T.ch_not_ready));
chips.appendChild(el("span","badge"+(on?" on":""),on?T.ch_state_on:T.ch_state_off));
card.appendChild(chips);
if(h){
if(h.detail&&(h.state==="needs_setup"||h.state==="failing"||h.state==="offline"))card.appendChild(el("div","rsum",issueText(h.detail)));
if(h.ok_at)card.appendChild(el("div","rsum",fmt(T.ch_last_ok,{when:when(h.ok_at)})));
if(h.fail_at)card.appendChild(el("div","rsum",fmt(T.ch_last_fail,{when:when(h.fail_at)})))}
if(c.kind==="teams"&&h&&h.state==="needs_setup")card.appendChild(el("div","tip",T.ch_teams_setup));
if(c.kind==="toast")card.appendChild(el("div","tip",c.config.machine?fmt(T.ch_toast_tip,{machine:c.config.machine}):T.ch_toast_all));
if(c.kind==="discord"){
var targets=plain(S.discordTargets);
if(S.discordTargets.indexOf(c.config.target)<0)targets.unshift({value:c.config.target,label:fmt(T.ch_target_unavailable,{target:c.config.target})});
card.appendChild(lab(T.ch_target,selCtl(c.config,"target",targets,null)))}
if(c.kind==="discord_dm")card.appendChild(lab(T.ch_recipient,textCtl(c.config,"recipient",40)));
var bar=el("div","rbar");
bar.appendChild(btn(on?T.ch_turn_off:T.ch_turn_on,function(){c.enabled=!c.enabled;renderChannels();renderRoutes();updateBar()}));
if(c.audience==="owner"){
var saved=S.saved.channels.filter(function(x){return x.id===c.id})[0],t=btn(T.ch_test,function(){
t.disabled=true;testMsgs[c.id]=null;
var isNew=!!NEWKIND[c.kind];
api("/channels/"+encodeURIComponent(c.id)+"/test","POST",{}).then(function(r){testMsgs[c.id]=r.ok?{t:isNew?T.ch_test_ok_channel:T.ch_test_ok}:{t:r.detail==="no_subscribers"?T.ch_test_none:(isNew?issueText(r.detail):T.ch_test_failed),err:r.detail!=="no_subscribers"}}).catch(function(e){var d=e&&e.body&&e.body.detail;testMsgs[c.id]={t:d==="no_subscribers"?T.ch_test_none:(isNew&&d?issueText(d):T.ch_test_failed),err:true}}).then(function(){renderChannels();loadRouting()})});
t.disabled=!saved||!saved.enabled;bar.appendChild(t)}
card.appendChild(bar);
var m=testMsgs[c.id];
if(m){var mm=el("div","msg "+(m.err?"err":"tip"),m.t);mm.setAttribute("role",m.err?"alert":"status");card.appendChild(mm)}
if(c.audience!=="owner")card.appendChild(el("div","tip",T.ch_test_shared));
if(c.kind==="push")card.appendChild(el("div","tip",T.ch_push_settings));
return card}
var agentMsgs={};
var COLLECTOR_IDS=["eventlog","notifications"];
function ageText(s){return s<60?s+"s":s<3600?Math.round(s/60)+"m":Math.round(s/3600)+"h"}
function agentCard(a){
var card=el("article","card chcard"),d=a.detail;
card.appendChild(el("h3","",a.machine));
card.appendChild(el("div","rsum",fmt(T.ch_agent_line,{machine:a.machine,os:a.os||"?",version:a.version||"?",state:T["ch_agent_state_"+a.state]||a.state,when:a.last_seen?when(a.last_seen):"-"})));
if(!d){card.appendChild(el("div","tip",T.ch_agent_no_detail));return card}
var sp=d.spool,line=fmt(T.ch_agent_spool,{depth:sp.depth,dead:sp.dead,oldest:sp.oldest_s===null?"-":ageText(sp.oldest_s)});
var sr=el("div","rsum",line);card.appendChild(sr);
if(sp.held)card.appendChild(el("div","msg err",T.ch_agent_held));
if(sp.dead>0)card.appendChild(el("div","tip",T.ch_agent_dead_tip));
card.appendChild(el("div","rsum",d.intake.on?fmt(T.ch_agent_intake_on,{port:d.intake.port}):T.ch_agent_intake_off));
card.appendChild(el("div","rsum",d.investigations.handler?(d.investigations.running?T.ch_agent_handler_running:T.ch_agent_handler_on):T.ch_agent_handler_off));
COLLECTOR_IDS.forEach(function(name){
var c=d.collectors[name];if(!c)return;
var row=el("div","rbar"),label=T["ch_agent_collector_"+name];
row.appendChild(el("span","rsum",fmt(T.ch_agent_collector_line,{name:label,state:T["ch_agent_cstate_"+c.state]||c.state,last:c.last_event_at?when(c.last_event_at):T.ch_agent_never})));
if(c.state==="on"||c.state==="off"){
var want=c.state==="off",b=btn(want?T.ch_agent_switch_on:T.ch_agent_switch_off,function(){
b.disabled=true;var key=a.machine+"/"+name;agentMsgs[key]=null;
api("/agents/"+encodeURIComponent(a.machine)+"/collectors/"+encodeURIComponent(name),"POST",{on:want}).then(function(){agentMsgs[key]={t:T.ch_agent_switch_sent}}).catch(function(e){var offline=e&&e.status===409;agentMsgs[key]={t:offline?T.ch_agent_switch_offline:T.ch_agent_switch_failed,err:true}}).then(function(){renderChannels();setTimeout(loadRouting,2500)})});
row.appendChild(b)}
else if(c.state==="error"&&c.detail)row.appendChild(el("span","tip",fmt(T.ch_agent_error,{detail:c.detail})));
else if(c.state==="unconfigured"||c.state==="unsupported"||c.state==="no_token")row.appendChild(el("span","tip",T["ch_agent_why_"+c.state]));
card.appendChild(row);
var m=agentMsgs[a.machine+"/"+name];
if(m){var mm=el("div","msg "+(m.err?"err":"tip"),m.t);mm.setAttribute("role",m.err?"alert":"status");card.appendChild(mm)}
});
return card}
function renderChannels(){
var kids=S.cfg.channels.map(chCard);
var target=S.discordTargets.find(function(t){return !S.cfg.channels.some(function(c){return c.kind==="discord"&&c.config.target===t})});
if(target)kids.push(btn(T.ch_add_discord,function(){S.cfg.channels.push({id:uid("discord"),name:fmt(T.ch_discord_name,{target:target}).slice(0,80),kind:"discord",enabled:true,audience:"shared",config:{target:target}});renderChannels();renderRoutes();updateBar()}));
if(!S.cfg.channels.some(function(c){return c.kind==="discord_dm"})){
var add=btn(T.ch_add_dm,function(){S.cfg.channels.push({id:"discord-dm-owner",name:T.ch_dm_name,kind:"discord_dm",enabled:true,audience:"owner",config:{recipient:S.discordRecipient}});renderChannels();renderRoutes();updateBar();setMsg(T.ch_changed,"ok")});
var row=el("div","rbar");row.appendChild(add);kids.push(row);kids.push(el("div","tip",T.ch_dm_tip))}
kids.push(el("h3","",T.ch_agents_heading));
if(!S.agents.length)kids.push(el("div","tip",T.ch_agent_none));
S.agents.forEach(function(a){kids.push(agentCard(a))});
chEl.replaceChildren.apply(chEl,kids)}

function issueWhere(path){
var p=path.split(".");
if(p[0]==="rules"&&S.cfg.rules[+p[1]])return S.cfg.rules[+p[1]].name;
if(p[0]==="routes"&&S.cfg.routes[+p[1]])return S.cfg.routes[+p[1]].name;
if(p[0]==="channels"&&S.cfg.channels[+p[1]])return S.cfg.channels[+p[1]].name;
return path}
function setMsg(text,kind,issues,reload){
msgEl.textContent=text||"";msgEl.className="msg "+(kind==="err"?"err":"tip");
if(text&&kind==="err")msgEl.setAttribute("role","alert");else msgEl.removeAttribute("role");
var li=(issues||[]).map(function(i){return el("li","",fmt(T.issue_line,{where:issueWhere(String(i.path||"")),problem:T["issue_"+i.message]||T.issue_other}))});
issuesEl.replaceChildren.apply(issuesEl,li);issuesEl.hidden=!li.length;
reloadBtn.hidden=!reload;
updateBar()}
function updateBar(){
var d=dirty();
barCtl.hidden=!d;
barEl.hidden=!d&&!msgEl.textContent&&issuesEl.hidden;
histEl.querySelectorAll("button").forEach(function(b){if(d)b.disabled=true});
if(!d&&S.loaded)renderHistory()}

function applyState(s,keepDraft){S.version=s.version;S.versions=s.versions;S.available=s.available;S.discordTargets=s.discord_targets;S.discordRecipient=s.discord_recipient;S.health=s.health||{};S.agents=s.agents||[];S.can_undo=s.can_undo;S.can_redo=s.can_redo;S.saved=s.config;if(!keepDraft||S.cfg===null)S.cfg=clone(s.config);S.loaded=true}
function renderAll(){renderDefault();renderRules();renderRoutes();renderHistory();renderChannels();updateBar()}
function loadRouting(){
return api("/routing").then(function(s){
errEls.forEach(function(e){e.hidden=true});
if(dirty()&&S.version!==s.version){setMsg(T.draft_stale,"err",null,true);return}
applyState(s,dirty());renderAll()}).catch(function(){errEls.forEach(function(e){e.textContent=T.rt_load_failed;e.hidden=false})})}

saveBtn.addEventListener("click",function(){
saveBtn.disabled=true;setMsg("");
var body={config:S.cfg};if(S.version!==null)body.base_version=S.version;var l=labelIn.value.trim();if(l)body.label=l;
api("/routing","POST",body).then(function(s){applyState(s,false);labelIn.value="";renderAll();setMsg(fmt(T.draft_saved,{version:s.version}),"ok")}).catch(function(e){
if(e&&e.status===409)setMsg(T.draft_stale,"err",null,true);
else if(e&&e.status===422)setMsg(T.draft_invalid,"err",e.body&&e.body.issues||[]);
else setMsg(T.draft_save_failed,"err")}).then(function(){saveBtn.disabled=false})});
discardBtn.addEventListener("click",function(){S.cfg=clone(S.saved);S.editing=null;setMsg("");renderAll()});
reloadBtn.addEventListener("click",function(){S.cfg=null;setMsg("");loadRouting()});

var sim={recent:null,fields:{}};
function buildSim(){
var form=document.getElementById("simform"),pick=el("select"),none=el("option","",T.sim_pick_none);none.value="";pick.appendChild(none);
var f=sim.fields;
function txt(k,label,max){var i=el("input");i.type="text";i.maxLength=max||120;f[k]=i;return lab(label,i)}
function sel(k,label,opts,any,val){var s=el("select");if(any){var a=el("option","",any);a.value="";s.appendChild(a)}opts.forEach(function(x){var o=el("option","",String(x));o.value=String(x);s.appendChild(o)});if(val!==undefined)s.value=String(val);f[k]=s;return lab(label,s)}
var fake=el("div","simform");
fake.appendChild(txt("source",T.sim_f_source));fake.appendChild(txt("host",T.sim_f_host));fake.appendChild(txt("component",T.sim_f_component));fake.appendChild(txt("class",T.sim_f_class,40));fake.appendChild(txt("project",T.sim_f_project));
fake.appendChild(sel("kind",T.sim_f_kind,D.kinds,null,"alert"));fake.appendChild(sel("scope",T.sim_f_scope,D.scopes,null,"owner"));fake.appendChild(sel("category",T.sim_f_category,D.categories,T.rule_any));
fake.appendChild(sel("tier",T.sim_f_tier,[1,2,3,4,5],null,3));
var body=el("input");body.type="checkbox";f.has_body=body;var bl=el("label","check");bl.appendChild(body);bl.appendChild(el("span","",T.sim_f_body));fake.appendChild(bl);
var at=el("input");at.type="datetime-local";f.at=at;
form.appendChild(lab(T.sim_pick_label,pick,"grow"));form.appendChild(fake);
var tail=el("div","simform");tail.appendChild(lab(T.sim_f_at,at));
var run=el("button","send",T.sim_run);run.type="submit";tail.appendChild(run);form.appendChild(tail);
sim.pick=pick;sim.fake=fake;sim.run=run;
pick.addEventListener("change",function(){fake.hidden=pick.value!==""});
form.addEventListener("submit",function(ev){
ev.preventDefault();run.disabled=true;run.textContent=T.sim_running;
var payload={};
if(pick.value)payload.event_id=pick.value;
else{var e={};["source","host","component","class","project"].forEach(function(k){if(f[k].value.trim())e[k]=f[k].value.trim()});e.kind=f.kind.value;e.scope=f.scope.value;e.tier=Number(f.tier.value);if(f.category.value)e.category=f.category.value;e.has_body=f.has_body.checked;payload.event=e}
if(f.at.value)payload.at=new Date(f.at.value).toISOString();
api("/routing/simulate","POST",payload).then(showResult).catch(function(){var m=el("div","err",T.sim_failed);m.setAttribute("role","alert");simOut.replaceChildren(m);simOut.hidden=false}).then(function(){run.disabled=false;run.textContent=T.sim_run})})}
function showResult(r){
var d=r.decision,kids=[];
function line(t,cls){kids.push(el("div",cls||"pline",t))}
line(d.rule?fmt(T.sim_result_rule,{rule:d.rule.name}):T.sim_result_norule);
line(fmt(T.sim_result_route,{route:d.route.name}));
line(fmt(T.sim_result_category,{category:d.category}));
if(d.hold)line(T.sim_result_hold);
if(d.muted)line(T.sim_result_muted);
kids.push(el("div","phead",T.sim_steps_heading));
if(!d.steps.some(function(s){return s.status==="send"}))line(T.sim_steps_none);
d.steps.forEach(function(s){
if(s.status==="send")line(fmt(s.via==="fallback"?T.sim_step_fallback:T.sim_step_send,{channel:s.name}),"pline step-send");
else line(fmt(T.sim_step_skipped,{channel:s.name,reason:T["skip_"+s.reason]||s.reason}),"pline step-skip")});
kids.push(el("div","phead",T.sim_reminders_heading));
if(r.reminders&&r.reminders.length)r.reminders.forEach(function(t){line(t)});else line(T.sim_reminders_none);
if(d.presence==="toast")line(T.sim_presence_line);
if(d.shadowed.length)line(fmt(T.sim_shadowed,{rules:d.shadowed.map(function(x){return x.name}).join(", ")}));
simOut.replaceChildren.apply(simOut,kids);simOut.hidden=false}
function loadRecent(){
return api("/events").then(function(r){
var keep=sim.pick.value;
while(sim.pick.options.length>1)sim.pick.remove(1);
r.events.slice(0,50).forEach(function(e){var o=el("option","",fmt(T.sim_pick_option,{title:e.title,source:e.source,tier:e.tier}));o.value=e.id;sim.pick.appendChild(o)});
sim.pick.value=keep;if(sim.pick.value!==keep)sim.pick.value="";sim.fake.hidden=sim.pick.value!==""}).catch(function(){})}

var propsEl=document.getElementById("proposals"),propRecent=document.getElementById("proprecent"),propMsg=document.getElementById("propmsg");
function propNote(text,kind){propMsg.textContent=text||"";propMsg.className="msg "+(kind==="err"?"err":"tip");propMsg.hidden=!text;if(text&&kind==="err")propMsg.setAttribute("role","alert");else propMsg.removeAttribute("role")}
function propCard(p){
var c=el("article","card");
c.appendChild(el("h3","",p.label));
c.appendChild(el("div","rsum",fmt(T.prop_by,{who:p.proposed_by,when:when(p.created_at)})));
if(p.rationale)c.appendChild(el("p","",p.rationale));
var ul=el("ul");p.summary.forEach(function(t){ul.appendChild(el("li","",t))});c.appendChild(ul);
var bar=el("div","rbar"),ap=btn(T.prop_approve,function(){decideProp(p,"approve",bar)});ap.className="send";
bar.appendChild(ap);bar.appendChild(btn(T.prop_reject,function(){decideProp(p,"reject",bar)},"danger"));
c.appendChild(bar);return c}
function decideProp(p,verdict,bar){
var bs=bar.querySelectorAll("button");bs.forEach(function(b){b.disabled=true});propNote("");
api("/proposals/"+encodeURIComponent(p.id)+"/"+verdict,"POST",{}).then(function(r){
if(verdict==="approve"){applyState(r.routing,dirty());renderAll();propNote(fmt(T.prop_applied,{version:r.routing.version}),"ok")}
else propNote(T.prop_rejected,"ok");
return loadProposals()}).catch(function(e){
if(e&&e.status===409&&e.body&&e.body.proposal&&e.body.proposal.state==="failed")propNote(T.prop_failed,"err");
else propNote(T.prop_error,"err");
return loadProposals().then(function(){bs.forEach(function(b){b.disabled=false})})})}
function loadProposals(){
return api("/proposals").then(function(r){
var all=r.proposals||[],pend=all.filter(function(p){return p.state==="pending"}),done=all.filter(function(p){return p.state!=="pending"}).slice(0,8);
if(pend.length)propsEl.replaceChildren.apply(propsEl,pend.map(propCard));else propsEl.replaceChildren(el("div","empty",T.prop_none));
if(done.length){
var kids=[el("div","phead",T.prop_recent_heading)];
done.forEach(function(p){kids.push(el("div","rsum",fmt(T.prop_recent_line,{state:T["prop_state_"+p.state]||p.state,label:p.label,who:p.proposed_by})))});
propRecent.replaceChildren.apply(propRecent,kids);propRecent.hidden=false}else propRecent.hidden=true}).catch(function(){propsEl.replaceChildren(el("div","err",T.prop_load_failed))})}

var intEl=document.getElementById("intlist"),intSum=document.getElementById("intsum"),intMsg=document.getElementById("intmsg"),intDefault=document.getElementById("intdefault"),intDefaultMsg=document.getElementById("intdefaultmsg"),intUnregistered=document.getElementById("intunregistered");
function intNote(text,kind){intMsg.textContent=text||"";intMsg.className="msg "+(kind==="err"?"err":"tip");intMsg.hidden=!text}
var intModes=D.modes.map(function(mode){return{value:mode,label:T["int_choice_"+mode]}});
function intChoice(s,error,value,save,failed){
s.value=value;s.disabled=!save;
if(!save)return;
s.onchange=function(){
var next=s.value,hadFocus=document.activeElement===s;
s.disabled=true;error.textContent="";
save(next).then(function(saved){value=saved}).catch(function(){error.textContent=failed}).finally(function(){
s.value=value;s.disabled=false;
if(hadFocus&&cur==="integrations"&&s.isConnected&&document.activeElement===document.body)s.focus()})}}
function intField(id,label,options,value,save,failed){
var box=el("div","intfield"),s=el("select"),error=el("div","err");
s.id=id;error.setAttribute("role","status");
options.forEach(function(x){var o=el("option","",x.label);o.value=x.value;s.appendChild(o)});
intChoice(s,error,value,save,failed);
box.appendChild(lab(label,s));box.appendChild(error);
return box}
function intSaveRoute(row,route){
return api("/routing").then(function(state){
var rules=state.config.rules,id="source-"+row.id,index=rules.findIndex(function(rule){return rule.id===id});
if(route===""){
if(index<0)return route;
rules.splice(index,1);
}else{
var rule={id:id,name:row.name,enabled:true,match:{source:row.source||row.id},route:route};
if(index<0)rules.unshift(rule);
else rules[index]=Object.assign({},rules[index],rule)}
return api("/routing","POST",{config:state.config,label:fmt(T.int_route_save_label,{id:row.id}),base_version:state.version}).then(function(){return route})})}
function intCard(r,summary,routing){
var c=el("article","rrow"),top=el("div","rtop"),name=el("span","rname",r.name);
name.id="int-name-"+r.id;c.setAttribute("aria-labelledby",name.id);
top.appendChild(name);
var badge=el("span","badge"),bypass=el("span","badge",T.int_bypass);
function showMode(){badge.textContent=T["int_mode_"+r.mode];badge.classList.toggle("on",r.mode==="cresset");bypass.hidden=r.mode!=="direct"}
showMode();top.appendChild(badge);top.appendChild(bypass);
c.appendChild(top);
var meta=[T["int_layer_"+r.layer]||r.layer];if(r.machine)meta.push(r.machine);if(r.owner_chat)meta.push(fmt(T.int_chat,{chat:r.owner_chat}));
c.appendChild(el("div","rsum",meta.join(" | ")));
if(r.path)c.appendChild(el("div","rsum",fmt(T.int_path,{path:r.path})));
c.appendChild(el("div","rsum",r.last_event_at?fmt(T.int_last,{when:when(r.last_event_at),count:r.events_7d}):(r.source?T.int_never:T.int_no_source)));
if(r.note)c.appendChild(el("div","tip",r.note));
var choices=el("div","intchoices"),path="/integrations/"+encodeURIComponent(r.id);
choices.appendChild(intField("int-mode-"+r.id,fmt(T.int_mode_label,{name:r.name}),intModes,r.mode,function(mode){
return api(path,"POST",{mode:mode}).then(function(saved){
summary[r.mode]--;summary[saved.mode]++;r.mode=saved.mode;showMode();intSum.textContent=fmt(T.int_summary,summary);return r.mode})},T.int_save_failed));
var routes=[{value:"",label:T.int_route_normal}],choice;
if(routing){
routing.routes.forEach(function(route){routes.push({value:route.id,label:fmt(T.int_route_option,route)})});
choice=routing.rules.find(function(rule){return rule.id==="source-"+r.id})}
choices.appendChild(intField("int-route-"+r.id,T.int_route_label,routes,choice?choice.route:"",routing&&function(route){return intSaveRoute(r,route)},T.int_route_save_failed));
c.appendChild(choices);
if(r.source){
var ex=el("input");ex.type="number";ex.min="1";ex.max="43200";ex.step="1";ex.value=r.expect_every_min===null||r.expect_every_min===undefined?"":String(r.expect_every_min);
var gr=el("input");gr.type="number";gr.min="0";gr.max="10080";gr.step="1";gr.value=String(r.grace_min===undefined?15:r.grace_min);
var wt=el("select");[1,2,3,4].forEach(function(n){var o=el("option","",T["tier_"+n]||String(n));o.value=String(n);wt.appendChild(o)});wt.value=String(r.watch_tier||2);
function saveExpect(){var body={},v=ex.value.trim();body.expect_every_min=v===""?null:Number(v);body.grace_min=Number(gr.value);body.watch_tier=Number(wt.value);
intNote("");api("/integrations/"+encodeURIComponent(r.id),"POST",body).then(function(){intNote(T.auto_saved);loadIntegrations()}).catch(function(){intNote(T.int_save_failed,"err");loadIntegrations()})}
[ex,gr,wt].forEach(function(x){x.addEventListener("change",saveExpect)});
var eb=el("div","editor");eb.appendChild(lab(T.int_expect_label,ex));eb.appendChild(lab(T.int_grace_label,gr));eb.appendChild(lab(T.int_watch_tier_label,wt));c.appendChild(eb);
c.appendChild(el("div","rsum",r.expect_every_min?fmt(T.int_expect_line,{tier:r.watch_tier||2,minutes:r.expect_every_min,grace:r.grace_min===undefined?15:r.grace_min}):T.int_expect_none_line))}
return c}
function intUnregisteredRow(r){
var row=el("div","hrow"),text=el("div","hlabel"),error=el("div","err");
text.appendChild(el("div","rname",r.source));
text.appendChild(el("div","rsum",fmt(T.int_last,{when:when(r.last_event_at),count:r.events_7d})));
error.setAttribute("role","status");
var add=btn(T.int_add,function(){
var hadFocus=document.activeElement===add;
add.disabled=true;error.textContent="";
api("/integrations-register","POST",{source:r.source}).then(function(saved){
return loadIntegrations().then(function(){
var mode=document.getElementById("int-mode-"+saved.id);
if(hadFocus&&cur==="integrations"&&document.activeElement===document.body&&mode)mode.focus()})}).catch(function(){
error.textContent=T.int_register_failed;add.disabled=false;
if(hadFocus&&cur==="integrations"&&add.isConnected&&document.activeElement===document.body)add.focus()})});
add.setAttribute("aria-label",fmt(T.int_add_label,{source:r.source}));
row.appendChild(text);row.appendChild(add);text.appendChild(error);
return row}
function loadIntegrations(){
return Promise.all([api("/integrations"),api("/routing").catch(function(){return null})]).then(function(results){
var r=results[0],routing=results[1];
if(!routing)intNote(T.int_routes_load_failed,"err");
else if(intMsg.textContent===T.int_routes_load_failed||intMsg.textContent===T.int_load_failed)intNote("");
intSum.textContent=fmt(T.int_summary,r.summary);
intChoice(intDefault,intDefaultMsg,r.default_mode,function(mode){
return api("/integrations-defaults","POST",{default_mode:mode}).then(function(saved){return saved.default_mode})},T.int_default_save_failed);
intUnregistered.replaceChildren.apply(intUnregistered,r.unregistered.length?r.unregistered.map(intUnregisteredRow):[el("div","empty",T.int_unregistered_none)]);
intEl.replaceChildren.apply(intEl,r.integrations.length?r.integrations.map(function(row){return intCard(row,r.summary,routing&&routing.config)}):[el("div","empty",T.int_none)])}).catch(function(){
intDefault.disabled=true;
intNote(T.int_load_failed,"err")})}

${AUTOMATION_SCRIPT}
var entered=false;
function enter(){
if(cur==="integrations"){loadIntegrations();return}
if(cur==="automation"){loadAutomation();return}
if(!entered){entered=true;buildSim()}
loadRouting();loadRecent();loadProposals()}
document.getElementById("simout").hidden=true;
showView(cur,false);
})();
`;
