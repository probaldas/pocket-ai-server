// The phone page the watch's QR code opens: /s/<code>.
// Same look as the other Pocket AI phone pages (public/phone.css).

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function shell(title: string, pill: string, body: string, script = ""): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="stylesheet" href="/phone.css">
<style>.steps{margin:0 0 20px;padding:0 0 0 20px;color:var(--muted);font-size:15px}.steps li{margin-bottom:4px}.steps b{color:var(--fg);font-weight:600}
.note{display:flex;gap:10px;align-items:flex-start;color:var(--muted);font-size:13px;margin:4px 2px 18px}.note i{flex:none;width:8px;height:8px;border-radius:50%;background:var(--green);margin-top:5px}
.dev{display:flex;align-items:center;gap:12px;padding:14px 16px;border-top:1px solid var(--line)}.dev:first-child{border-top:0}
.dev .name{flex:1}.dev small{display:block;color:var(--muted);font-size:13px}.dev button{background:none;border:0;color:var(--red);font:600 15px var(--font)}
h2{font-size:22px;margin:30px 0 12px}
.place{display:block;width:100%;padding:13px 16px;border:0;border-top:1px solid var(--line);background:none;color:var(--fg);font:600 17px var(--font);text-align:left}.place:first-child{border-top:0}.place:disabled{opacity:.5}
.place small{display:block;color:var(--muted);font-weight:500;font-size:13px}
#loc .msg{margin:0 0 12px}#loc .msg:empty{display:none}#loc .foot a{color:inherit}</style>
</head><body><main>
<div class="top"><div class="logo"><i></i>Pocket AI</div>${pill}</div>
${body}
</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

const pillFor = (code: string) => `<div class="pill"><b></b>Code ${code.slice(0, 3)} ${code.slice(3)}</div>`;

export function expiredPage(): string {
  return shell(
    "Pocket AI setup",
    `<div class="pill end"><b></b>Expired</div>`,
    `<div class="eyebrow">AI setup</div>
<h1>This code has <em>expired.</em></h1>
<p class="lede">Setup codes last 10 minutes. On the watch, open AI › Set up again and scan the new code.</p>`,
  );
}

// Shown once, after the key worked and if no location is saved yet. City search only: a browser gives
// coordinates without a city name, and Open-Meteo can't turn one into the other.
const LOCATION = `<section id="loc" class="gone">
<h2>Where are you?</h2>
<p class="lede">Optional. Pick your city, and your assistant can answer “Will it rain tomorrow?”. It's saved on your Worker, rounded to about 10 km.</p>
<form id="find"><label class="cap" for="city">City</label>
<div class="field"><input id="city" type="search" maxlength="80" autocomplete="off" placeholder="London"><button>Search</button></div></form>
<div class="msg" id="lmsg" role="status"></div>
<div class="list gone" id="places"></div>
<button class="btn" id="skip">Skip</button>
<p class="foot">Weather data by <a href="https://open-meteo.com/">Open-Meteo.com</a> (CC BY 4.0)</p>
</section>`;

export function setupPage(code: string, opts: { trusted: boolean; done: boolean }): string {
  const { trusted, done } = opts;
  const head = trusted
    ? `<div class="eyebrow">AI settings</div>
<h1>Change your <em>Gemini key.</em></h1>
<p class="lede">Paste a new key to replace the one on your Worker, or unpair a watch below.</p>`
    : `<div class="eyebrow">AI setup</div>
<h1>Connect your device to <em>Gemini.</em></h1>
<p class="lede">Paste your free Gemini API key. It goes to your Worker and stays there.</p>
<ol class="steps">
<li>Open <b>aistudio.google.com</b></li>
<li><b>Get API key › Create API key</b> (no billing needed)</li>
<li>Copy it and paste below</li>
</ol>`;
  const form = done
    ? `<div class="msg ok">✓ Done. Look at your watch.</div>`
    : `<label class="cap" for="key">Gemini API key</label>
<div class="field"><input id="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="AIza…"><button type="button" id="paste">Paste</button></div>
<div class="note"><i></i><span>Saved on your Worker, never on the watch. The watch only gets its own revocable device token.</span></div>
<button class="btn primary" id="go">${trusted ? "Save new key" : "Connect"}</button>
<div class="msg" id="msg"></div>${trusted ? "" : LOCATION}`;
  const devices = trusted
    ? `<h2>Paired watches</h2><div class="list" id="devs"><div class="dev"><span class="name">Loading…</span></div></div>`
    : "";
  const script = `
const code=${JSON.stringify(code)};
const $=id=>document.getElementById(id);
const msg=(t,c)=>{const m=$("msg");if(m){m.textContent=t;m.className="msg "+(c||"")}};
async function post(path,body,extra){const r=await fetch(path,{method:"POST",headers:{"content-type":"application/json",...extra},body:JSON.stringify(body)});let j={};try{j=await r.json()}catch{}return {ok:r.ok,...j}}
$("paste")&&($("paste").onclick=async()=>{try{$("key").value=(await navigator.clipboard.readText()).trim()}catch{$("key").focus()}});
$("go")&&($("go").onclick=async()=>{
  const key=$("key").value.trim();
  if(!key){msg("Paste your key first.","err");return}
  $("go").disabled=true;msg("Checking your key with Google…");
  const r=await post("/s/"+code,{key});
  $("go").disabled=false;
  if(r.ok){msg(r.message||"✓ Key works. Your device is ready.","ok");$("key").value="";$("go").disabled=true;if(r.location_grant)askCity(r.location_grant)}
  else msg(r.message||"Something went wrong. Try again.","err");
});
function askCity(grant){
  const box=$("loc"),list=$("places"),path="/s/"+code+"/location",auth={"x-location-grant":grant},lang=navigator.language;
  const say=(t,c)=>{$("lmsg").textContent=t;$("lmsg").className="msg "+(c||"")};
  let turn=0;
  box.classList.remove("gone");box.scrollIntoView({behavior:"smooth"});
  $("skip").onclick=()=>box.remove();
  $("find").onsubmit=async e=>{
    e.preventDefault();
    const q=$("city").value.trim(),mine=++turn;if(!q)return;
    list.classList.add("gone");list.innerHTML="";say("Searching…");
    const r=await post(path+"/search",{q,lang},auth).catch(()=>({}));
    if(mine!==turn)return;
    if(!r.ok){say(r.message||"Something went wrong. Try again.","err");return}
    say(r.places.length?"":"No city found. Check the spelling, or try a bigger city nearby.");
    for(const p of r.places){
      const b=document.createElement("button");b.type="button";b.className="place";b.textContent=p.name;
      const s=document.createElement("small");s.textContent=[p.region,p.country].filter((x,i,a)=>x&&x!==p.name&&a.indexOf(x)===i).join(", ");b.appendChild(s);
      b.onclick=async()=>{
        for(const x of list.children)x.disabled=true;say("Saving…");
        const x=await post(path,{place_id:p.id,lang},auth).catch(()=>({}));
        if(x.ok){box.innerHTML='<div class="msg ok"></div>';box.firstChild.textContent="✓ Location saved: "+x.location.name+". Change it in Memo or on the dashboard.";return}
        for(const y of list.children)y.disabled=false;say(x.message||"Something went wrong. Try again.","err");
      };
      list.appendChild(b);
    }
    list.classList.toggle("gone",!r.places.length);
  };
}
async function loadDevs(){
  const box=$("devs");if(!box)return;
  const r=await fetch("/s/"+code+"/devices");const j=await r.json().catch(()=>({}));
  if(!r.ok){box.innerHTML='<div class="dev"><span class="name">'+(j.message||"Couldn't load")+'</span></div>';return}
  box.innerHTML="";
  if(!j.devices.length){box.innerHTML='<div class="dev"><span class="name">No paired watches</span></div>';return}
  for(const d of j.devices){
    const row=document.createElement("div");row.className="dev";
    const n=document.createElement("span");n.className="name";n.textContent=d.label+(d.self?" (this watch)":"");
    const s=document.createElement("small");s.textContent="Paired "+new Date(d.created).toLocaleDateString();n.appendChild(s);
    const b=document.createElement("button");b.textContent="Unpair";
    b.onclick=async()=>{if(!confirm("Unpair this watch? It will need setup again."))return;const x=await post("/s/"+code+"/unpair",{id:d.id});if(x.ok)loadDevs();else alert(x.message||"Couldn't unpair")};
    row.append(n,b);box.appendChild(row);
  }
}
loadDevs();`;
  return shell(trusted ? "Pocket AI settings" : "Pocket AI setup", pillFor(code), head + form + devices, script);
}
