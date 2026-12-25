// The phone page the watch's QR code opens: /s/<code>.
// Same look as the dashboard and Memo (public/dashboard.css). A new device goes through up to three
// steps on one page: the Gemini key, a city (optional, and only if none is saved) and a summary.

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function shell(title: string, pill: string, body: string, script = ""): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#030712">
<title>${esc(title)}</title>
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="stylesheet" href="/dashboard.css">
</head><body><main class="wrap">
<nav><div class="logo"><i></i>Pocket AI</div>${pill}</nav>
<div class="signin setup">
${body}
</div></main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

const pillFor = (code: string) => `<span class="pill"><span class="dot"></span>Code ${code.slice(0, 3)} ${code.slice(3)}</span>`;
const heading = (text: string, accent: string) => `<h1>${text} <span class="serif grad">${accent}</span></h1>`;

const CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`;
const PIN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s7-6.1 7-11.5a7 7 0 0 0-14 0C5 14.9 12 21 12 21Z"/><circle cx="12" cy="9.5" r="2.5"/></svg>`;

export function expiredPage(): string {
  return shell(
    "Pocket AI setup",
    `<span class="pill"><span class="dot red"></span>Expired</span>`,
    `${heading("This code has", "expired")}
<p class="lede">If your device is already connected, you're done and can close this page.</p>
<div class="card"><p class="muted flat">Otherwise, open <b>AI › Set up</b> on the watch again and scan the new code. Setup codes last 10 minutes and work once.</p></div>`,
  );
}

/** The last screen: what was set up, and that the page can be closed. */
const doneStep = (hidden: boolean) => `<div id="step-done"${hidden ? " hidden" : ""}>
${heading("You're", "all set")}
<p class="lede">Your device is connected. You can close this page.</p>
<div class="card">
<div class="dev"><span class="ibox ok">${CHECK}</span><div class="t"><b>Gemini key</b><span>Works, and stays on your Worker</span></div></div>
<div class="dev"><span class="ibox ok">${CHECK}</span><div class="t"><b>Device</b><span>Connected. It picks this up by itself in a few seconds.</span></div></div>
<div class="dev" id="done-loc" hidden><span class="ibox" id="done-pin">${PIN}</span><div class="t"><b id="done-city"></b><span id="done-note"></span></div></div>
<a class="btn wide" href="/">Open the dashboard</a>
</div></div>`;

// Shown once, after the key worked and if no location is saved yet. City search only: a browser gives
// coordinates without a city name, and Open-Meteo can't turn one into the other.
const CITY_STEP = `<div id="step-city" hidden>
${heading("Where are", "you?")}
<p class="lede">Optional. Pick your city, and your assistant can answer “Will it rain tomorrow?”.</p>
<div class="card beam">
<form id="find"><label class="muted" for="city">City</label>
<div class="field"><input class="key" id="city" type="search" maxlength="80" autocomplete="off" placeholder="London"><button class="btn primary">Search</button></div></form>
<div class="msg" id="lmsg" role="status"></div>
<div class="places" id="places"></div>
<button class="btn wide" id="skip">Skip for now</button>
</div>
<p class="muted fine">Saved on your Worker, rounded to about 10 km. Weather data by <a href="https://open-meteo.com/">Open-Meteo.com</a> (CC BY 4.0).</p>
</div>`;

export function setupPage(code: string, opts: { trusted: boolean; done: boolean }): string {
  const { trusted, done } = opts;
  if (done && !trusted) return shell("Pocket AI setup", pillFor(code), doneStep(false));

  const head = trusted
    ? `${heading("Change your", "Gemini key")}
<p class="lede">Paste a new key to replace the one on your Worker, or unpair a watch below.</p>`
    : `${heading("Connect your device to", "Gemini")}
<p class="lede">Paste your free Gemini API key. It goes to your Worker and stays there.</p>`;
  const steps = trusted ? "" : `<ol class="steps">
<li><span>Open <b>aistudio.google.com</b></span></li>
<li><span><b>Get API key › Create API key</b> (no billing needed)</span></li>
<li><span>Copy it and paste it below</span></li>
</ol>`;
  const form = done
    ? `<div class="card"><div class="msg ok">✓ Done. Look at your watch.</div></div>`
    : `<div class="card beam">${steps}
<form id="keyform"><div class="field"><input class="key" id="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="AIza…" aria-label="Gemini API key"><button type="button" class="btn" id="paste">Paste</button></div>
<div class="msg" id="msg" role="status">Never saved on the device: it only gets its own token, which you can revoke.</div>
<button class="btn primary wide" id="go">${trusted ? "Save new key" : "Connect"}</button></form></div>`;
  const devices = trusted
    ? `<div class="card"><header><h3>Paired watches</h3></header><div id="devs"><p class="muted">Loading…</p></div></div>`
    : "";
  const script = `
const code=${JSON.stringify(code)};
const $=id=>document.getElementById(id);
const say=(id,t,c)=>{$(id).textContent=t;$(id).className="msg "+(c||"")};
const failed="Something went wrong. Try again.";
async function post(path,body,extra){try{const r=await fetch(path,{method:"POST",headers:{"content-type":"application/json",...extra},body:JSON.stringify(body)});return {...await r.json(),ok:r.ok}}catch{return {ok:false}}}
function show(step){for(const s of ["key","city","done"])$("step-"+s).hidden=s!==step;scrollTo(0,0)}
if($("keyform")){
  $("paste").onclick=async()=>{try{$("key").value=(await navigator.clipboard.readText()).trim()}catch{$("key").focus()}};
  $("keyform").onsubmit=async e=>{
    e.preventDefault();
    const key=$("key").value.trim();
    if(!key){say("msg","Paste your key first.","err");return}
    $("go").disabled=true;say("msg","Checking your key with Google…");
    const r=await post("/s/"+code,{key});
    if(!r.ok){$("go").disabled=false;say("msg",r.message||failed,"err");return}
    $("key").value="";
    if(${trusted})say("msg",r.message,"ok");
    else if(r.location_grant)askCity(r.location_grant);
    else show("done");
  };
}
function finish(l){
  $("done-loc").hidden=false;$("done-pin").classList.toggle("ok",!!l);
  $("done-city").textContent=l?l.name:"No location";
  $("done-note").textContent=l?"Saved. Change it any time in Memo or on the dashboard.":"Add one any time in Memo or on the dashboard.";
  show("done");
}
function askCity(grant){
  const list=$("places"),path="/s/"+code+"/location",auth={"x-location-grant":grant},lang=navigator.language;
  let turn=0;
  show("city");$("city").focus();
  $("skip").onclick=()=>{turn++;finish(null)};
  $("find").onsubmit=async e=>{
    e.preventDefault();
    const q=$("city").value.trim(),mine=++turn;if(!q)return;
    list.innerHTML="";say("lmsg","Searching…");
    const r=await post(path+"/search",{q,lang},auth);
    if(mine!==turn)return;
    if(!r.ok){say("lmsg",r.message||failed,"err");return}
    say("lmsg",r.places.length?"Pick yours:":"No city found. Check the spelling, or try a bigger city nearby.");
    for(const p of r.places){
      const b=document.createElement("button"),n=document.createElement("b"),s=document.createElement("span");
      b.type="button";n.textContent=p.name;
      s.textContent=[p.region,p.country].filter((x,i,a)=>x&&x!==p.name&&a.indexOf(x)===i).join(", ");
      b.append(n,s);
      b.onclick=async()=>{
        const all=[...list.children,$("skip")];
        for(const x of all)x.disabled=true;say("lmsg","Saving…");
        const x=await post(path,{place_id:p.id,lang},auth);
        if(x.ok)return finish(x.location);
        for(const y of all)y.disabled=false;say("lmsg",x.message||failed,"err");
      };
      list.appendChild(b);
    }
  };
}
async function loadDevs(){
  const box=$("devs");if(!box)return;
  const note=t=>{const p=document.createElement("p");p.className="muted";p.textContent=t;box.replaceChildren(p)};
  const r=await fetch("/s/"+code+"/devices").catch(()=>null);const j=r?await r.json().catch(()=>({})):{};
  if(!r||!r.ok)return note(j.message||"Couldn't load");
  if(!j.devices.length)return note("No paired watches");
  box.replaceChildren();
  for(const d of j.devices){
    const row=document.createElement("div"),t=document.createElement("div"),n=document.createElement("b"),s=document.createElement("span"),b=document.createElement("button");
    row.className="dev";t.className="t";n.textContent=d.label+(d.self?" (this watch)":"");
    s.textContent="Paired "+new Date(d.created).toLocaleDateString();t.append(n,s);
    b.className="btn sm danger";b.textContent="Unpair";
    b.onclick=async()=>{if(!confirm("Unpair this watch? It will need setup again."))return;const x=await post("/s/"+code+"/unpair",{id:d.id});if(x.ok)loadDevs();else alert(x.message||"Couldn't unpair")};
    row.append(t,b);box.appendChild(row);
  }
}
loadDevs();`;
  const page = trusted ? head + form + devices : `<div id="step-key">${head}${form}</div>${CITY_STEP}${doneStep(true)}`;
  return shell(trusted ? "Pocket AI settings" : "Pocket AI setup", pillFor(code), page, script);
}
