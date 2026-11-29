import { answerCard, nextIntervalLabels, today } from "./scheduler.js";

let REPO = "oHNOliveira/cams-estudo-dados", BRANCH = "main";
try { REPO = JSON.parse(localStorage.getItem("cams.repo")) || REPO; BRANCH = JSON.parse(localStorage.getItem("cams.branch")) || BRANCH; } catch {}
const API = "https://api.github.com/repos/" + REPO;
const LS = {
  get(k, d) { try { const v = localStorage.getItem("cams." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("cams." + k, JSON.stringify(v)); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem("cams." + k); } catch {} },
};

const $ = (s) => document.querySelector(s);
const state = {
  token: LS.get("token", ""),
  device: LS.get("device", "") || (() => { const d = "d" + Math.random().toString(36).slice(2, 8); LS.set("device", d); return d; })(),
  base: null,          // cards.json {meta, cards}
  media: {},           // name -> object URL (images kept in Cache Storage)
  events: LS.get("events", []),      // unapplied events known to this device (pushed or not)
  unpushed: LS.get("unpushed", []),  // ids of events not yet sent
  deck: LS.get("deck", ""),
  current: null, shownAt: 0, revealed: false,
  syncing: false, lastSync: LS.get("lastSync", 0), syncError: "",
};

// ---------- data model ----------
function loadBase() {
  try { const t = localStorage.getItem("cams.base"); state.base = t ? JSON.parse(t) : null; } catch { state.base = null; }
}
function saveEvents() { LS.set("events", state.events); LS.set("unpushed", state.unpushed); }

function ctx(extra = {}) {
  const m = state.base.meta;
  const c = { crt: m.crt, rollover: m.rollover, learnAheadSecs: m.learnAheadSecs, conf: m.conf,
              creationOffsetMinutes: m.creationOffset ?? undefined,
              localOffsetMinutes: new Date().getTimezoneOffset(), ...extra };
  if (m.loadBalancer !== false && state.lb) c.loadBalancer = { dueCounts: state.lb.dueCounts };
  return c;
}
function effective() {
  const latest = new Map(), flags = new Map();
  for (const e of [...state.events].sort((a, b) => a.ts - b.ts)) {
    if (e.kind === "review") latest.set(e.cid, e.after);
    else if (e.kind === "flag") flags.set(e.cid, e.flag);
  }
  return state.base.cards.map((c) => ({ ...c, s: latest.get(c.id) || c.s, flag: flags.has(c.id) ? flags.get(c.id) : c.flag }));
}
function dayStartMs(now) {
  const m = state.base.meta;
  const t = today(now, ctx());
  // find the ms when day t started: binary search not needed, step back hour by hour
  let lo = now - 26 * 3600e3, hi = now;
  while (hi - lo > 1000) { const mid = Math.floor((lo + hi) / 2); if (today(mid, ctx()) < t) lo = mid; else hi = mid; }
  return hi;
}
function deckCards(all) { return state.deck ? all.filter((c) => c.deck === state.deck) : all; }

function buildQueue(now) {
  const all = deckCards(effective());
  const t = today(now, ctx());
  const nowS = Math.floor(now / 1000);
  const ahead = nowS + (state.base.meta.learnAheadSecs || 1200);
  const start = dayStartMs(now);
  const seen = new Set(), doneToday = [];
  for (const e of [...LS.get("todayLog", []), ...state.events]) {
    if (e.kind === "review" && e.ts >= start && !seen.has(e.id)) { seen.add(e.id); doneToday.push(e); }
  }
  const doneIds = new Set(state.deck ? deckCards(state.base.cards).map((c) => c.id) : state.base.cards.map((c) => c.id));
  const newDone = doneToday.filter((e) => e.before.queue === 0 && doneIds.has(e.cid)).length;
  const revDone = doneToday.filter((e) => e.before.queue === 2 && doneIds.has(e.cid)).length;
  const conf = state.base.meta.conf;
  const lrnNow = [], lrnAhead = [], rev = [], neu = [];
  for (const c of all) {
    const s = c.s;
    if (s.queue === 1) { if (s.due <= nowS) lrnNow.push(c); else if (s.due <= ahead) lrnAhead.push(c); }
    else if (s.queue === 3) { if (s.due <= t) rev.push(c); }
    else if (s.queue === 2) { if (s.due <= t) rev.push(c); }
    else if (s.queue === 0) neu.push(c);
  }
  lrnNow.sort((a, b) => a.s.due - b.s.due);
  lrnAhead.sort((a, b) => a.s.due - b.s.due);
  rev.sort((a, b) => a.s.due - b.s.due || a.id - b.id);
  neu.sort((a, b) => a.s.due - b.s.due || a.id - b.id);
  const revLeft = Math.max(0, (conf.rev.perDay ?? 200) - revDone);
  const newLeft = Math.max(0, (conf.new.perDay ?? 20) - newDone);
  return { lrnNow, lrnAhead, rev: rev.slice(0, revLeft), neu: neu.slice(0, newLeft), all };
}
function nextCard(now) {
  const q = buildQueue(now);
  if (q.lrnNow.length) return q.lrnNow[0];
  // mix new cards with reviews, like Anki's default
  if (q.rev.length && q.neu.length) {
    const ratio = Math.max(1, Math.round(q.rev.length / q.neu.length));
    const n = state.events.length;
    return n % (ratio + 1) === ratio ? q.neu[0] : q.rev[0];
  }
  if (q.rev.length) return q.rev[0];
  if (q.neu.length) return q.neu[0];
  if (q.lrnAhead.length) return q.lrnAhead[0];
  return null;
}
function counts(now) {
  const q = buildQueue(now);
  return { neu: q.neu.length, lrn: q.lrnNow.length + q.lrnAhead.length, rev: q.rev.length };
}

// ---------- rendering ----------
function renderHtml(html) {
  const div = document.createElement("div");
  div.innerHTML = html.replace(/<script[\s\S]*?<\/script>/gi, "");
  div.querySelectorAll("img").forEach((img) => {
    const name = img.getAttribute("src");
    if (name && state.media[name]) img.src = state.media[name];
  });
  return div;
}
function show(view) {
  for (const v of ["setup", "decks", "study"]) $("#" + v).hidden = v !== view;
}
function fmtSync() {
  if (state.syncing) return "A guardar…";
  if (state.syncError) return state.syncError;
  const n = state.unpushed.length;
  if (n) return n === 1 ? "1 resposta por guardar" : n + " respostas por guardar";
  if (!state.lastSync) return "Ainda não guardado";
  const d = new Date(state.lastSync);
  return "Guardado às " + d.toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" });
}
function renderStatus() {
  for (const el of document.querySelectorAll(".sync-status")) {
    el.textContent = fmtSync();
    el.dataset.state = state.syncError ? "error" : state.unpushed.length ? "pending" : "ok";
  }
}
function renderDecks() {
  if (!state.base) { show("decks"); $("#deck-list").textContent = "A carregar os cartões…"; return; }
  show("decks");
  const now = Date.now();
  const list = $("#deck-list");
  list.textContent = "";
  const saved = state.deck;
  const names = ["", ...state.base.meta.decks];
  for (const name of names) {
    state.deck = name;
    const c = counts(now);
    const b = document.createElement("button");
    b.className = "deck";
    b.type = "button";
    const t = document.createElement("span"); t.className = "deck-name"; t.textContent = name || "Todos os cartões";
    const n = document.createElement("span"); n.className = "deck-counts";
    n.innerHTML = `<b class="c-new">${c.neu}</b><b class="c-lrn">${c.lrn}</b><b class="c-rev">${c.rev}</b>`;
    b.append(t, n);
    b.onclick = () => { state.deck = name; LS.set("deck", name); startStudy(); };
    list.append(b);
  }
  state.deck = saved;
  renderStatus();
}
function snapshotLoad() {
  // Anki counts, for each of the next 99 days, every card in the preset whose due is that day,
  // when it builds the study queue, then adds each card answered into review.
  const now = Date.now();
  state.lb = null;
  const t = today(now, ctx());
  const dueCounts = new Array(99).fill(0);
  for (const c of effective()) { const k = c.s.due - t; if (k >= 0 && k < 99 && c.s.odid === 0) dueCounts[k]++; }
  state.lb = { day: t, dueCounts };
}
function startStudy() { show("study"); snapshotLoad(); nextQuestion(); }
function nextQuestion() {
  const now = Date.now();
  if (!state.lb || state.lb.day !== today(now, ctx())) snapshotLoad();
  const c = nextCard(now);
  state.current = c;
  state.revealed = false;
  const cnt = counts(now);
  $("#cnt-new").textContent = cnt.neu; $("#cnt-lrn").textContent = cnt.lrn; $("#cnt-rev").textContent = cnt.rev;
  $("#study-deck").textContent = state.deck || "Todos os cartões";
  const box = $("#card");
  box.textContent = "";
  $("#answer-bar").hidden = true;
  $("#flag-panel").hidden = true;
  if (!c) {
    const p = document.createElement("div");
    p.className = "done";
    p.innerHTML = "<h2>Terminaste por hoje.</h2><p>Não há mais cartões para estudar neste baralho.</p>";
    box.append(p);
    $("#show-bar").hidden = true;
    updateFlagButton();
    return;
  }
  box.append(renderHtml(c.q));
  $("#show-bar").hidden = false;
  state.shownAt = now;
  updateFlagButton();
}
function reveal() {
  const c = state.current; if (!c) return;
  state.revealed = true;
  const box = $("#card"); box.textContent = ""; box.append(renderHtml(c.a));
  const ans = box.querySelector("#answer"); if (ans) ans.scrollIntoView({ block: "nearest" });
  $("#show-bar").hidden = true;
  $("#answer-bar").hidden = false;
  let labels = ["", "", "", ""];
  try { labels = nextIntervalLabels({ ...c.s, id: c.id }, Date.now(), ctx()); } catch (e) { console.error(e); }
  document.querySelectorAll("#answer-bar button").forEach((b, i) => { b.querySelector("small").textContent = labels[i] || ""; });
}
function answer(rating) {
  const c = state.current; if (!c || !state.revealed) return;
  const now = Date.now();
  const taken = Math.min(now - state.shownAt, (state.base.meta.conf.maxTaken || 60) * 1000);
  let res;
  try { res = answerCard({ ...c.s, id: c.id }, rating, now, { ...ctx(), timeTakenMs: taken }); }
  catch (e) { alertBox("Não consegui registar a resposta: " + e.message); return; }
  const ev = { id: state.device + "-" + now, kind: "review", cid: c.id, ts: now, rating,
               before: c.s, after: res.card, revlog: { ...res.revlog, cid: c.id }, leech: !!res.leech };
  delete ev.after.id;
  if (state.lb && res.card.queue === 2) { const k = res.card.due - today(now, ctx()); if (k >= 0 && k < 99) state.lb.dueCounts[k]++; }
  state.events.push(ev); state.unpushed.push(ev.id);
  if (!saveEventsChecked()) { state.events.pop(); state.unpushed.pop(); return; }
  const start = dayStartMs(now);
  LS.set("todayLog", [...LS.get("todayLog", []).filter((x) => x.ts >= start), { id: ev.id, kind: "review", ts: now, cid: ev.cid, before: { queue: ev.before.queue } }]);
  state.lastAnswer = ev.id;
  $("#undo").hidden = false;
  nextQuestion();
  scheduleSync();
}
function saveEventsChecked() {
  const ok = LS.set("events", state.events) && LS.set("unpushed", state.unpushed);
  if (!ok) alertBox("O iPhone não deixou guardar a resposta. Carrega em Guardar com internet e tenta outra vez.");
  return ok;
}
function undo() {
  const id = state.lastAnswer;
  if (!id || !state.unpushed.includes(id)) { $("#undo").hidden = true; return; }
  state.events = state.events.filter((e) => e.id !== id);
  state.unpushed = state.unpushed.filter((x) => x !== id);
  saveEvents();
  state.lastAnswer = null;
  $("#undo").hidden = true;
  snapshotLoad();
  nextQuestion();
}
function updateFlagButton() {
  const c = state.current;
  const b = $("#flag-btn");
  b.hidden = !c;
  if (c) { const eff = effective().find((x) => x.id === c.id); b.dataset.on = eff && eff.flag === 1 ? "1" : "0";
           b.textContent = b.dataset.on === "1" ? "Tirar bandeira" : "Bandeira"; }
}
function toggleFlagPanel() {
  const c = state.current; if (!c) return;
  const on = $("#flag-btn").dataset.on === "1";
  if (on) { addFlag(c.id, 0, ""); return; }
  $("#flag-panel").hidden = !$("#flag-panel").hidden;
  if (!$("#flag-panel").hidden) $("#flag-note").focus();
}
function addFlag(cid, flag, note) {
  const now = Date.now();
  const ev = { id: state.device + "-f" + now, kind: "flag", cid, ts: now, flag, note };
  state.events.push(ev); state.unpushed.push(ev.id);
  saveEventsChecked();
  $("#flag-panel").hidden = true; $("#flag-note").value = "";
  updateFlagButton(); renderStatus(); scheduleSync();
}
function alertBox(msg) { const el = $("#toast"); el.textContent = msg; el.hidden = false; clearTimeout(alertBox.t); alertBox.t = setTimeout(() => (el.hidden = true), 6000); }

// ---------- GitHub sync ----------
async function gh(path, opts = {}) {
  const r = await fetch(API + path, { ...opts, cache: "no-store",
    headers: { Authorization: "Bearer " + state.token, Accept: opts.raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
               "X-GitHub-Api-Version": "2022-11-28", ...(opts.headers || {}) } });
  if (r.status === 429 || (r.status === 403 && (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.get("retry-after"))))
    throw new Error("O GitHub pediu para esperar um pouco. As respostas ficam no aparelho; tenta Guardar daqui a uns minutos.");
  if (r.status === 401 || r.status === 403) throw new Error("O código de acesso não funciona. Volta a configurar.");
  return r;
}
function utf8ToB64(str) { const bytes = new TextEncoder().encode(str); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin); }
function b64ToUtf8(b64) { const bin = atob(b64.replace(/\n/g, "")); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); return new TextDecoder().decode(bytes); }

let syncTimer = null;
function scheduleSync() { renderStatus(); clearTimeout(syncTimer); syncTimer = setTimeout(sync, 20000); }

async function sync() {
  if (state.syncing || !state.token) return;
  clearTimeout(syncTimer);
  if (!navigator.onLine) { state.syncError = state.unpushed.length ? "Sem internet: as respostas ficam guardadas no aparelho" : ""; renderStatus(); return; }
  state.syncing = true; state.syncError = ""; renderStatus();
  try {
    // a. send this device's new answers as one new small file
    const toSend = state.events.filter((e) => state.unpushed.includes(e.id));
    if (toSend.length) {
      const name = "phone/" + state.device + "-" + Date.now() + ".json";
      const put = await gh("/contents/" + name, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Respostas " + state.device, content: utf8ToB64(JSON.stringify({ events: toSend })), branch: BRANCH }) });
      if (!put.ok) throw new Error("O GitHub recusou guardar (" + put.status + ").");
      // pfiles guarda só os ids de cada ficheiro; as respostas em si ficam uma vez só, em cams.events
      const files = LS.get("pfiles", {}); files[name.slice(6)] = toSend.map((e) => e.id); LS.set("pfiles", files);
      const sent = new Set(toSend.map((e) => e.id));
      state.unpushed = state.unpushed.filter((id) => !sent.has(id));
      saveEvents();
    }
    // b. read the current state of the data at one commit
    const head = await (await gh("/commits/" + BRANCH)).json();
    const ref = head.sha;
    const lr = await gh("/contents/phone?ref=" + ref);
    if (!lr.ok && lr.status !== 404) throw new Error("O GitHub não respondeu (" + lr.status + "). Tenta Guardar daqui a pouco.");
    const listing = lr.ok ? await lr.json() : [];   // 404: a pasta phone/ fica vazia quando o Mac aplica tudo
    const cache = LS.get("pfiles", {}), fresh = {};
    const known = new Map(state.events.map((e) => [e.id, e]));
    const fromCache = (n) => { const ids = (cache[n] || []).map((x) => (typeof x === "string" ? x : x.id));
      return ids.length && ids.every((id) => known.has(id)) ? ids.map((id) => known.get(id)) : null; };
    for (const f of listing) {
      if (!f.name.endsWith(".json") || f.name === "pending.json") continue;
      const c = fromCache(f.name);
      if (c) { fresh[f.name] = c; continue; }
      const j = await (await gh("/git/blobs/" + f.sha)).json();
      fresh[f.name] = JSON.parse(b64ToUtf8(j.content)).events || [];
    }
    const mr = await gh("/contents/cards.json?ref=" + ref);
    const meta = mr.ok ? await mr.json() : null;
    if (meta && meta.sha && meta.sha !== LS.get("baseSha", "")) {
      const raw = await (await gh("/contents/cards.json?ref=" + ref, { raw: true })).text();
      const parsed = JSON.parse(raw);
      try { localStorage.setItem("cams.base", raw); } catch { throw new Error("O aparelho não tem espaço para os cartões."); }
      state.base = parsed; LS.set("baseSha", meta.sha); state.lb = null;
    }
    // c. answers still waiting for the Mac = files still in phone/, plus anything not yet sent
    // a file just sent may not show in the listing for a few seconds: keep it meanwhile
    for (const n of Object.keys(cache)) {
      const ts = +(n.split("-").pop().replace(".json", "")) || 0;
      const c = fromCache(n);
      if (!fresh[n] && c && n.startsWith(state.device + "-") && Date.now() - ts < 120000) fresh[n] = c;
    }
    LS.set("pfiles", Object.fromEntries(Object.entries(fresh).map(([n, evs]) => [n, evs.map((e) => e.id)])));
    // o mesmo envio pode estar em dois ficheiros (resposta do GitHub perdida): cada id conta uma vez
    const waiting = [...new Map(Object.values(fresh).flat().map((e) => [e.id, e])).values()];
    const ids = new Set(waiting.map((e) => e.id));
    state.events = [...waiting, ...state.events.filter((e) => state.unpushed.includes(e.id) && !ids.has(e.id))];
    saveEvents();
    await syncMedia(ref);
    state.lastSync = Date.now(); LS.set("lastSync", state.lastSync);
  } catch (e) {
    state.syncError = navigator.onLine ? (e.message || "Não consegui guardar.") : "Sem internet: as respostas ficam guardadas no aparelho";
  } finally {
    state.syncing = false; renderStatus();
    if (!$("#decks").hidden) renderDecks();
    else if (!state.current && state.base && !$("#study").hidden) nextQuestion();
  }
}
const MEDIA_CACHE = "cams-media";
async function loadMedia() {
  try {
    const c = await caches.open(MEDIA_CACHE);
    for (const req of await c.keys()) {
      const name = decodeURIComponent(new URL(req.url).pathname.split("/").pop());
      const blob = await (await c.match(req)).blob();
      state.media[name] = URL.createObjectURL(blob);
    }
  } catch {}
}
async function syncMedia(ref) {
  const r = await gh("/contents/media?ref=" + ref);
  if (!r.ok) return;
  const list = await r.json();
  let c; try { c = await caches.open(MEDIA_CACHE); } catch { return; }
  for (const f of list) {
    if (state.media[f.name] && LS.get("msha." + f.name, "") === f.sha) continue;
    const j = await (await gh("/git/blobs/" + f.sha)).json();
    const bin = atob(j.content.replace(/\n/g, "")); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const ext = f.name.split(".").pop().toLowerCase();
    const type = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml", webp: "image/webp" }[ext] || "application/octet-stream";
    const blob = new Blob([bytes], { type });
    await c.put("/cams-media/" + encodeURIComponent(f.name), new Response(blob, { headers: { "Content-Type": type } }));
    state.media[f.name] = URL.createObjectURL(blob);
    LS.set("msha." + f.name, f.sha);
  }
}

// ---------- setup ----------
function readTokenFromHash() {
  const m = location.hash.match(/codigo=([A-Za-z0-9_]+)/);
  if (m) { state.token = m[1]; LS.set("token", state.token); history.replaceState(null, "", location.pathname); }
}
async function saveSetup() {
  const v = $("#token-input").value.trim();
  if (!v) return;
  state.token = v; LS.set("token", v);
  $("#setup-msg").textContent = "A verificar…";
  try {
    const r = await gh("");
    if (!r.ok) throw new Error();
    $("#setup-msg").textContent = "";
    boot();
  } catch { state.token = ""; LS.del("token"); $("#setup-msg").textContent = "Este código não funciona. Confirma que o copiaste inteiro."; }
}

async function boot() {
  if (!state.token) { show("setup"); return; }
  loadBase();
  LS.del("media");
  await loadMedia();
  renderDecks();
  sync();
}

// ---------- wire ----------
$("#setup-save").onclick = saveSetup;
$("#setup-paste").onclick = async () => {
  try { const t = (await navigator.clipboard.readText()).trim(); $("#token-input").value = t; saveSetup(); }
  catch { $("#setup-msg").textContent = "Não consegui ler o código. Toca na caixa, escolhe Colar e depois Entrar."; }
};
$("#show-btn").onclick = reveal;
document.querySelectorAll("#answer-bar button").forEach((b) => (b.onclick = () => answer(+b.dataset.r)));
$("#back").onclick = () => { renderDecks(); };
$("#undo").onclick = undo;
$("#flag-btn").onclick = toggleFlagPanel;
$("#flag-save").onclick = () => state.current && addFlag(state.current.id, 1, $("#flag-note").value.trim());
for (const b of document.querySelectorAll(".sync-btn")) b.onclick = () => sync();
$("#card").onclick = () => { if (!state.revealed && state.current) reveal(); };
document.addEventListener("keydown", (e) => {
  if ($("#study").hidden || e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT") return;
  if ((e.key === " " || e.key === "Enter") && !state.revealed) { e.preventDefault(); reveal(); }
  else if (state.revealed && "1234".includes(e.key)) answer(+e.key);
  else if (e.key === " " && state.revealed) { e.preventDefault(); answer(3); }
});
window.addEventListener("online", () => sync());
document.addEventListener("visibilitychange", () => { sync(); });
setInterval(() => { if (!$("#study").hidden && !state.current && state.base) nextQuestion(); }, 30000);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
readTokenFromHash();
boot();
