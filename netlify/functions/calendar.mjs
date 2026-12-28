import { getStore } from "@netlify/blobs";
import { createHmac, createHash, timingSafeEqual } from "node:crypto";

// A read-only calendar feed of every shoot day, for Google Calendar's "From URL".
// The link carries a token made from SYNC_KEY, never the sync key itself,
// and the feed holds dates, places and statuses only: no money figures.
export const config = { path: "/api/calendar.ics" };

const SKIP = ["No Response", "Rejected"];
const TENTATIVE = ["Quoted", "Retainer Fee Pending"];

export function feedToken(syncKey) {
  return createHmac("sha256", String(syncKey)).update("ec-calendar-feed-v1").digest("hex").slice(0, 40);
}

const same = (a, b) => timingSafeEqual(createHash("sha256").update(String(a)).digest(), createHash("sha256").update(String(b)).digest());

function text(s) {
  return String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

// Lines longer than 75 bytes are folded, as the calendar format requires.
function fold(line) {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const out = [];
  let cur = "", len = 0, limit = 75;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, "utf8");
    if (len + n > limit) { out.push(cur); cur = ""; len = 0; limit = 74; }
    cur += ch; len += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

const ymd = (s) => String(s).replace(/-/g, "");
function nextDay(d) {
  const [y, m, dd] = d.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, dd + 1));
  return t.toISOString().slice(0, 10);
}
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
const validTime = (t) => /^\d{2}:\d{2}/.test(t || "");
const hm = (t) => t.slice(0, 2) + t.slice(3, 5) + "00";

function addHours(d, t, h) {
  const [y, m, dd] = d.split("-").map(Number);
  const x = new Date(Date.UTC(y, m - 1, dd, +t.slice(0, 2) + h, +t.slice(3, 5)));
  return { d: x.toISOString().slice(0, 10), t: x.toISOString().slice(11, 16) };
}

export function buildIcs(state, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const L = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//EC Cine//Project and Finance Tracker//EN",
    "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:EC Cine shoots",
    "X-WR-TIMEZONE:Asia/Manila", "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H",
    "BEGIN:VTIMEZONE", "TZID:Asia/Manila", "BEGIN:STANDARD", "DTSTART:19700101T000000",
    "TZOFFSETFROM:+0800", "TZOFFSETTO:+0800", "TZNAME:PST", "END:STANDARD", "END:VTIMEZONE",
  ];
  // Dates with live shoots from more than one project
  const busy = {};
  for (const p of state.projects || []) {
    if (!p || SKIP.includes(p.status) || p.status === "Shoot Complete" || p.status === "Complete") continue;
    const ds = [];
    if (p.edate && !p.mdone) ds.push(p.edate);
    (p.days || []).forEach((x) => { if (x && x.date && !x.done) ds.push(x.date); });
    for (const d of ds) (busy[d] = busy[d] || new Set()).add(p.id);
  }
  for (const p of state.projects || []) {
    if (!p || SKIP.includes(p.status)) continue;
    const shoots = [];
    if (p.edate) shoots.push({ key: "main", d: p.edate, t: p.etime, t2: p.etime2, l: p.eloc, n: "Main shoot", done: !!p.mdone });
    (p.days || []).forEach((x, i) => {
      if (x && x.date) shoots.push({ key: "d" + i, d: x.date, t: x.etime, t2: x.etime2, l: x.loc, n: x.desc || "Additional shoot", done: !!x.done });
    });
    const name = p.company || p.client || "Project";
    for (const s of shoots) {
      if (!validDate(s.d)) continue;
      const tent = TENTATIVE.includes(p.status);
      const tag = s.done || p.status === "Shoot Complete" || p.status === "Complete" ? " (done)" : tent ? (p.status === "Quoted" ? " (quoted)" : " (deposit due)") : "";
      const many = !s.done && busy[s.d] && busy[s.d].size > 1 ? busy[s.d].size : 0;
      const summary = (many ? "⚠ " + many + " shoots this day · " : "") + (p.f ? "[Freelance] " : "[" + (p.biz === "CineLikha Films" ? "CineLikha Films" : "EC Cine") + "] ") + name + (p.title ? " – " + p.title : "") + (s.n !== "Main shoot" ? " – " + s.n : "") + tag;
      const desc = [s.n, p.client ? "Client: " + p.client : "", p.company ? "Company: " + p.company : "", "Status: " + (p.status || ""), p.desc || ""].filter(Boolean).join("\n");
      L.push("BEGIN:VEVENT", "UID:" + p.id + "-" + s.key + "@eccfp", "DTSTAMP:" + stamp);
      if (validTime(s.t)) {
        let end = addHours(s.d, s.t, 2);
        if (validTime(s.t2) && s.t2 > s.t) end = { d: s.d, t: s.t2 };
        L.push("DTSTART;TZID=Asia/Manila:" + ymd(s.d) + "T" + hm(s.t), "DTEND;TZID=Asia/Manila:" + ymd(end.d) + "T" + hm(end.t));
      } else {
        L.push("DTSTART;VALUE=DATE:" + ymd(s.d), "DTEND;VALUE=DATE:" + ymd(nextDay(s.d)));
      }
      L.push("SUMMARY:" + text(summary), "DESCRIPTION:" + text(desc), "STATUS:" + (tent ? "TENTATIVE" : "CONFIRMED"), "TRANSP:OPAQUE");
      if (s.l) L.push("LOCATION:" + text(s.l));
      L.push("END:VEVENT");
    }
  }
  L.push("END:VCALENDAR");
  return L.map(fold).join("\r\n") + "\r\n";
}

export default async (req) => {
  const key = Netlify.env.get("SYNC_KEY");
  if (!key) return new Response("SYNC_KEY is not set on the server", { status: 500 });
  const k = new URL(req.url).searchParams.get("k") || "";
  if (!same(k, feedToken(key))) return new Response("Wrong calendar link", { status: 401 });
  const store = getStore("ec-tracker");
  const state = (await store.get("state", { type: "json" })) || { projects: [] };
  return new Response(buildIcs(state), {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'inline; filename="ec-cine-shoots.ics"',
      "Cache-Control": "no-store",
    },
  });
};
