import { AUTOMATION_STRINGS } from "./automation-strings";

const escapeHtml = (text: string): string => text.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);

/** The Automation page: one card for each automatic behavior, with its switch, its numbers, a plain line saying what it does right now, and live status. */
export const automationView = (): string => `<div class="view" id="view-automation" hidden>
<h2 class="sr">${escapeHtml(AUTOMATION_STRINGS.auto_heading)}</h2>
<p class="tip">${escapeHtml(AUTOMATION_STRINGS.auto_intro)}</p>
<p class="err" id="autoload" role="alert" hidden></p>
<p class="msg" id="automsg" aria-live="polite" hidden></p>
<div id="autolist" class="stack"></div>
<section class="panel" aria-labelledby="watchh"><h2 id="watchh">${escapeHtml(AUTOMATION_STRINGS.auto_watches_heading)}</h2><div id="autowatches" class="panel"></div></section>
</div>`;

/**
 * The page's script, spliced into the console script so it can use its helpers (el, fmt, api, btn, check, lab, when, T). Every control saves at once
 * through POST /console/api/automation and the page redraws from what the Hub answered, so what is shown is always what is stored.
 */
export const AUTOMATION_SCRIPT = String.raw`
var autoEl=document.getElementById("autolist"),autoMsg=document.getElementById("automsg"),autoWatch=document.getElementById("autowatches"),autoLoad=document.getElementById("autoload"),A={settings:null,status:null,noise:null};
function autoNote(text,kind){autoMsg.textContent=text||"";autoMsg.className="msg "+(kind==="err"?"err":"tip");autoMsg.hidden=!text;if(text&&kind==="err")autoMsg.setAttribute("role","alert");else autoMsg.removeAttribute("role")}
function autoSave(section,key,value){
var patch={};patch[section]={};patch[section][key]=value;autoNote("");
return api("/automation","POST",patch).then(function(r){A.settings=r.settings;A.status=r.status;renderAuto();autoNote(T.auto_saved)}).catch(function(){autoNote(T.auto_save_failed,"err");loadAutomation()})}
function autoField(section,f){
var key=f[0],type=f[1],val=A.settings[section][key],label=T["auto_"+section+"_"+key];
if(type==="bool")return check(label,val,function(v){autoSave(section,key,v)});
var c;
if(type==="tier"){c=el("select");[1,2,3,4].forEach(function(n){var o=el("option","",T["tier_"+n]||String(n));o.value=String(n);c.appendChild(o)});c.value=String(val);c.addEventListener("change",function(){autoSave(section,key,Number(c.value))})}
else if(type==="dow"){c=el("select");T.auto_days.split("|").forEach(function(d,i){var o=el("option","",d);o.value=String(i);c.appendChild(o)});c.value=String(val);c.addEventListener("change",function(){autoSave(section,key,Number(c.value))})}
else if(type==="time"){c=el("input");c.type="time";c.value=val;c.addEventListener("change",function(){if(c.value)autoSave(section,key,c.value)})}
else{c=el("input");c.type="number";c.min=String(f[2]);c.max=String(f[3]);c.step="1";c.value=String(val);c.addEventListener("change",function(){var n=Number(c.value);if(Number.isInteger(n)&&n>=f[2]&&n<=f[3])autoSave(section,key,n);else{autoNote(fmt(T.auto_out_of_range,{label:label,min:f[2],max:f[3]}),"err");c.value=String(val)}})}
return lab(label,c)}
function dayName(i){return T.auto_days.split("|")[i]}
function autoLine(section,s){
var a=A.settings[section];
if(section==="decisions")return a.imessage_only?T.auto_decisions_only_on:a.escalate?fmt(T.auto_decisions_on,{min:a.escalate_after_min}):T.auto_decisions_off;
if(!a.enabled&&section!=="mark_read"&&section!=="replies")return T["auto_"+section+"_off"];
if(section==="unacked")return fmt(T.auto_unacked_on,{tier:T["tier_"+a.max_tier]||a.max_tier,every:a.every_min,times:a.times});
if(section==="flap")return fmt(T.auto_flap_on,{threshold:a.threshold,window:a.window_min,summary:a.summary_min});
if(section==="deadman")return fmt(T.auto_deadman_on,{agents:a.agents?fmt(T.auto_deadman_line_agents,{tier:T["tier_"+a.agent_tier]||a.agent_tier,grace:a.agent_grace_min}):T.auto_deadman_line_no_agents,delivery:a.delivery?fmt(T.auto_deadman_line_delivery,{n:a.delivery_failures}):T.auto_deadman_line_no_delivery});
if(section==="noise")return fmt(T.auto_noise_on,{day:dayName(a.dow),at:a.at,min:a.min_events,next:s.noise.next_at?when(s.noise.next_at):T.auto_unknown});
if(section==="owner_digest")return s.owner_digest.pending?T.auto_owner_digest_pending:fmt(T.auto_owner_digest_on,{tier:a.min_tier,at:a.at,next:s.owner_digest.next_at?when(s.owner_digest.next_at):T.auto_unknown});
if(section==="mark_read")return a.enabled?fmt(T.auto_mark_read_on,{note:a.imessage_note?T.auto_mark_read_note:T.auto_mark_read_no_note}):T.auto_mark_read_off;
if(section==="presence")return fmt(T.auto_presence_on,{min:Math.round(a.active_s/60)});
if(section==="canary")return fmt(T.auto_canary_on,{at:a.at,next:s.canary.next_at?when(s.canary.next_at):T.auto_unknown});
if(section==="replies")return a.enabled?T.auto_replies_on:T.auto_replies_off;
return ""}
var AUTO_SPEC=[
["unacked",[["enabled","bool"],["max_tier","tier"],["every_min","int",5,1440],["times","int",1,10]]],
["flap",[["enabled","bool"],["threshold","int",2,100],["window_min","int",5,1440],["summary_min","int",5,1440]]],
["deadman",[["enabled","bool"],["agents","bool"],["agent_tier","tier"],["agent_grace_min","int",10,1440],["delivery","bool"],["delivery_failures","int",1,50]]],
["noise",[["enabled","bool"],["dow","dow"],["at","time"],["min_events","int",5,1000]]],
["owner_digest",[["enabled","bool"],["at","time"],["min_tier","int",1,5],["max_items","int",1,100]]],
["mark_read",[["enabled","bool"],["imessage_note","bool"]]],
["presence",[["enabled","bool"],["active_s","int",60,3600]]],
["canary",[["enabled","bool"],["at","time"]]],
["replies",[["enabled","bool"],["model","bool"],["toast_click","bool"]]],
["decisions",[["imessage_only","bool"],["discord_dm","bool"],["escalate","bool"],["escalate_after_min","int",1,1440]]]];
function noiseBox(){
var box=el("div","panel"),s=A.status.noise;
box.appendChild(el("div","rsum",s.last?fmt(T.auto_noise_last,{when:when(s.last.at),events:s.last.events,sources:s.last.sources.length}):T.auto_noise_never));
var bar=el("div","rbar"),out=el("div","panel");out.setAttribute("aria-live","polite");
function show(r,sent){
var kids=[el("div","phead",sent?T.auto_noise_sent:T.auto_noise_preview)];
kids.push(el("div","pline",fmt(T.auto_noise_total,{events:r.events,sources:r.sources.length,held:r.held_total})));
r.sources.slice(0,6).forEach(function(x){kids.push(el("div","pline",fmt(T.auto_noise_source,{source:x.source,events:x.events,acked:x.acked,ignored:x.ignored,held:x.held})))});
if(r.proposals.length){kids.push(el("div","phead",T.auto_noise_proposals));r.proposals.forEach(function(p){kids.push(el("div","pline",p.label+": "+p.rationale))})}else kids.push(el("div","pline",T.auto_noise_no_proposals));
if(sent)kids.push(el("div","tip",T.auto_noise_sent_note));
out.replaceChildren.apply(out,kids)}
function run(send,b){b.disabled=true;api("/automation/noise","POST",{send:send}).then(function(r){show(r.report,send);if(send)loadAutomation(true)}).catch(function(){out.replaceChildren(el("div","err",T.auto_noise_failed))}).then(function(){b.disabled=false})}
var pv=btn(T.auto_noise_preview_btn,function(){run(false,pv)}),sn=btn(T.auto_noise_send_btn,function(){run(true,sn)});
bar.appendChild(pv);bar.appendChild(sn);box.appendChild(bar);box.appendChild(out);return box}
function canaryBox(){
var box=el("div","panel"),c=A.status.canary;
if(c.last){
var bad=c.last.results.filter(function(x){return !x.ok});
box.appendChild(el("div","rsum",fmt(bad.length?T.auto_canary_last_bad:T.auto_canary_last_ok,{when:when(c.last.at),n:c.last.results.length,bad:bad.length})));
bad.forEach(function(x){box.appendChild(el("div","rsum err",fmt(T.auto_canary_failed_line,{channel:x.name,detail:x.detail})))})}
else box.appendChild(el("div","rsum",T.auto_canary_never));
box.appendChild(el("div","phead",T.auto_canary_channels));
var off=A.settings.canary.off;
c.plan.test.forEach(function(ch){box.appendChild(check(ch.name,true,function(v){autoSave("canary","off",off.concat(ch.id))}))});
c.plan.skipped.forEach(function(ch){
if(ch.reason==="turned_off")box.appendChild(check(ch.name,false,function(v){autoSave("canary","off",off.filter(function(x){return x!==ch.id}))}));
else if(ch.reason!=="shared")box.appendChild(el("div","rsum",fmt(T.auto_canary_skipped,{channel:ch.name,reason:T["auto_canary_reason_"+ch.reason]||ch.reason})))});
var out=el("div","rsum");out.setAttribute("aria-live","polite");
var run=btn(T.auto_canary_run_btn,function(){run.disabled=true;out.textContent=T.auto_canary_running;api("/automation/canary","POST",{run:true}).then(function(r){A.status.canary=r;renderAuto();autoNote(T.auto_canary_done)}).catch(function(){out.textContent=T.auto_canary_error;run.disabled=false})});
box.appendChild(run);box.appendChild(out);return box}
function renderAuto(){
var cards=AUTO_SPEC.map(function(spec){
var section=spec[0],c=el("article","card"),h=el("h3","",T["auto_"+section+"_title"]);
c.appendChild(h);c.appendChild(el("p","tip",T["auto_"+section+"_intro"]));
var ed=el("div","editor");spec[1].forEach(function(f){ed.appendChild(autoField(section,f))});c.appendChild(ed);
c.appendChild(el("div","rsum",T.auto_now+" "+autoLine(section,A.status)));
if(section==="noise")c.appendChild(noiseBox());
if(section==="canary")c.appendChild(canaryBox());
return c});
autoEl.replaceChildren.apply(autoEl,cards);
var w=A.status.watches;
autoWatch.replaceChildren.apply(autoWatch,w.length?w.map(function(x){return el("div","rrow",fmt(T.auto_watch_line,{kind:T["auto_watch_kind_"+x.kind]||x.kind,detail:x.detail,since:when(x.since)}))}):[el("div","empty",T.auto_watches_none)])}
function loadAutomation(quiet){
if(!quiet)autoNote("");
return api("/automation").then(function(r){A.settings=r.settings;A.status=r.status;autoLoad.hidden=true;renderAuto()}).catch(function(){autoLoad.textContent=T.auto_load_failed;autoLoad.hidden=false})}
`;
