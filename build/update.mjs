// Rebuilds the "Upcoming Adventures" list and the "Where we have been" map in index.html from the members site's public feed.
// Run by the monthly GitHub job (.github/workflows/monthly.yml), or by hand: node build/update.mjs
// For a test without the network: FEED_FILE=build/sample-feed.json node build/update.mjs
import fs from "node:fs";
import path from "node:path";
import { geoNaturalEarth1, geoPath } from "d3-geo";
import { feature } from "topojson-client";
import { presimplify, simplify, quantile } from "topojson-simplify";
import { CMETA, SMETA, SPLITS, TERR, CONTINENTS, COUNTRIES, STATES } from "./map-data.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const FEED_URL = process.env.FEED_URL || "https://members.apexoutdoors.club/api/public/site-data";
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const overrides = JSON.parse(fs.readFileSync(path.join(ROOT, "build/photo-overrides.json"), "utf8"));

async function loadFeed() {
  if (process.env.FEED_FILE) return JSON.parse(fs.readFileSync(process.env.FEED_FILE, "utf8"));
  const r = await fetch(FEED_URL, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error("feed answered " + r.status);
  return r.json();
}

/* ---------- photos: keep a chosen photo if there is one, else download the featured picture from the member portal ---------- */
async function photoFor(ev) {
  if (overrides[ev.id] && fs.existsSync(path.join(ROOT, overrides[ev.id]))) return overrides[ev.id];
  if (!ev.image) return null;
  const rel = `img/trips/${ev.id}.jpg`;
  const abs = path.join(ROOT, rel);
  if (fs.existsSync(abs)) return rel;
  const r = await fetch(ev.image);
  if (!r.ok) { console.warn("could not download picture for", ev.title, r.status); return null; }
  const buf = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  try { const sharp = (await import("sharp")).default; await sharp(buf).resize({ width: 1600, withoutEnlargement: true }).jpeg({ quality: 86 }).toFile(abs); }
  catch { fs.writeFileSync(abs, buf); }
  return rel;
}

/* ---------- upcoming list ---------- */
async function upcomingHtml(upcoming) {
  const rows = [];
  for (const [i, e] of upcoming.entries()) {
    const [y, m] = e.starts_at.split("-").map(Number);
    const when = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
    const photo = await photoFor(e);
    const img = photo ? `<div class="zw"><img src="${esc(photo)}" alt="${esc(e.title)}"></div>` : `<div class="zw nophoto"></div>`;
    rows.push(`<div class="trip"${i === 0 ? ' style="border-top:0"' : ""}>${img}<div><div class="meta">${esc(when)}${e.where ? " &middot; " + esc(e.where) : ""}</div><h3>${esc(e.title)}</h3>${e.blurb ? `<p class="txt" style="margin-top:10px">${esc(e.blurb)}</p>` : ""}<p class="txt" style="margin-top:14px"><a class="link" href="${esc(e.signup_url)}">Sign up in the member portal</a></p></div></div>`);
  }
  return rows.length ? rows.join("") : `<p class="txt">New adventures are being planned. Check back soon, or <a class="link" href="#contact">get in touch</a>.</p>`;
}

/* ---------- map ---------- */
function mapHtml(trips) {
  const simp = (t, q) => { const p = presimplify(t); return simplify(p, quantile(p, q)); };
  const w = simp(structuredClone(COUNTRIES), 0.15), us = simp(structuredClone(STATES), 0.15);
  const isUS = (k) => k.startsWith("s:") || k === "c:840";
  const placeCont = (k) => k.startsWith("s:") ? "North America" : ((CMETA[k.slice(2)] || {}).c || "");
  const tripsAt = (k) => trips.filter((t) => t.place === k);
  const placeState = (k) => {
    const ts = tripsAt(k);
    if (ts.some((t) => t.status !== "planned")) return "visited";
    if (ts.length) return "planned";
    if (k === "c:840") { const s = trips.filter((t) => t.place.startsWith("s:")); if (s.some((t) => t.status !== "planned")) return "visited"; if (s.length) return "planned"; }
    return "";
  };
  const done = trips.filter((t) => t.status !== "planned");
  const places = new Set(done.map((t) => t.place));
  const countries = new Set([...places].filter((k) => k !== "c:010" && !TERR.has(k)).map((k) => (isUS(k) ? "c:840" : k)));
  const conts = new Set([...places].map(placeCont).filter(Boolean));
  const states = new Set([...places].filter((k) => k.startsWith("s:") && !TERR.has(k) && k !== "s:11"));
  const terr = new Set([...places].filter((k) => TERR.has(k)));
  const W = 960, H = 500, proj = geoNaturalEarth1().fitExtent([[8, 8], [W - 8, H - 8]], { type: "Sphere" });
  const gp = geoPath(proj).digits(1);
  const cs = feature(w, w.objects.countries).features, ss = feature(us, us.objects.states).features;
  cs.forEach((f) => { if (f.properties && f.properties.name === "Ashmore and Cartier Is.") f.id = "x-ashmore"; });
  Object.entries(SPLITS).forEach(([pid, rules]) => {
    const f = cs.find((x) => x.id === pid && x.properties.name !== "Ashmore and Cartier Is.");
    if (!f || !f.geometry || f.geometry.type !== "MultiPolygon") return;
    const keep = [], out = {};
    f.geometry.coordinates.forEach((p) => { const [o, a] = p[0][0]; const r = rules.find(([, t]) => t(o, a)); if (r) (out[r[0]] = out[r[0]] || []).push(p); else keep.push(p); });
    f.geometry = { type: "MultiPolygon", coordinates: keep };
    Object.entries(out).forEach(([id, co]) => cs.push({ type: "Feature", id, properties: { name: CMETA[id].n }, geometry: { type: "MultiPolygon", coordinates: co } }));
  });
  cs.forEach((f) => (f.key = "c:" + (f.id || "n:" + f.properties.name)));
  ss.forEach((f) => (f.key = "s:" + f.id));
  let svg = `<svg class="wmap" viewBox="0 0 ${W} ${H}" role="img" aria-label="World map of the places Apex Outdoors members have been">`;
  svg += `<g class="wl">` + cs.filter((f) => f.key !== "c:840").map((f) => `<path class="${placeState(f.key)}" d="${gp(f) || ""}"/>`).join("") + `</g>`;
  svg += `<g class="ws">` + ss.map((f) => `<path class="${placeState(f.key)}" d="${gp(f) || ""}"/>`).join("") + `</g>`;
  const all = new Map([...cs, ...ss].map((f) => [f.key, f]));
  const pins = [...places].map((k) => all.get(k)).filter(Boolean).map((f) => { let c = gp.centroid(f); if (f.key === "c:010") c = proj([0, -80]); return c; }).filter((c) => isFinite(c[0]));
  svg += `<g class="wp">` + pins.map((c) => `<circle cx="${c[0].toFixed(1)}" cy="${c[1].toFixed(1)}" r="2.6"/>`).join("") + `</g></svg>`;
  const contChips = CONTINENTS.map((c) => `<span class="cont${conts.has(c) ? " on" : ""}">${c}</span>`).join("");
  return `<div class="mstats"><div><b>${countries.size}</b><span>Countries${terr.size ? ` + ${terr.size} territor${terr.size > 1 ? "ies" : "y"}` : ""}</span></div><div><b>${conts.size}<small> / 7</small></b><span>Continents</span></div><div><b>${states.size}<small> / 50</small></b><span>U.S. states</span></div></div>` +
    `<div class="conts">${contChips}</div><div class="mapw">${svg}<div class="mleg"><span><i class="v"></i>Been there</span><span><i class="p"></i>Next up</span></div></div>`;
}

function swap(html, name, inner) {
  const a = `<!--AUTO:${name}-->`, b = `<!--/AUTO:${name}-->`;
  const i = html.indexOf(a), j = html.indexOf(b);
  if (i < 0 || j < 0) throw new Error("markers for " + name + " not found in index.html");
  return html.slice(0, i + a.length) + inner + html.slice(j);
}

const feed = await loadFeed();
if (!Array.isArray(feed.upcoming) || !Array.isArray(feed.map)) throw new Error("the feed is not in the expected shape");
const file = path.join(ROOT, "index.html");
let html = fs.readFileSync(file, "utf8");
html = swap(html, "upcoming", await upcomingHtml(feed.upcoming));
html = swap(html, "map", mapHtml(feed.map));
fs.writeFileSync(file, html);
console.log(`Updated: ${feed.upcoming.length} upcoming adventures, ${feed.map.length} logged places.`);
