/**
 * Monthly link check.
 *
 * Checks every link on every live resource (website, source, app store links,
 * social profiles) plus every other link in the built site (_site), and writes
 * the problems to pending/link-check/latest.json for the review portal's Links
 * tab. Decisions made in the portal live in pending/link-check/decisions.json
 * (written only by the tfp-admin-api worker); this script only reads them, so
 * the two writers never touch the same file.
 *
 *   node scripts/check-links.js            # check, write latest.json
 *   node scripts/check-links.js --notify   # ...and email the summary (Formspree)
 *
 * Run `npm run build:11ty` first if you want the site-page links checked too;
 * without _site/ only resource links are checked.
 *
 * Verdicts:
 *   broken      - 404/410, the domain no longer exists, or it is parked for sale
 *   moved       - now lands on a different website (often a takeover or a merger)
 *   unreachable - timed out, certificate error or server error, twice
 *   blocked     - the site refuses automated checks (401/403/429); almost always
 *                 fine, listed for information only
 * A failing link is re-checked slowly before it is reported, to cut false alarms.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = path.join(__dirname, "..");
const RESOURCES_DIR = path.join(ROOT, "src", "_data", "resources");
const SITE_DIR = path.join(ROOT, "_site");
const OUT_DIR = path.join(ROOT, "pending", "link-check");
const LATEST = path.join(OUT_DIR, "latest.json");
const DECISIONS = path.join(OUT_DIR, "decisions.json");
// Same Formspree form as the weekly scrape digest; Formspree delivers it to the
// form owner's inbox.
const FORMSPREE_URL = "https://formspree.io/f/mzdjzzvw";

// "Link is fine" hides a link from the report for this long, then it is
// checked and reported again like any other.
const FINE_FOR_DAYS = 180;

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

// These refuse or bounce automated requests (login walls), so a check proves
// nothing either way. Skipped and counted.
const SKIP_HOSTS = /(^|\.)(facebook\.com|fb\.com|instagram\.com|linkedin\.com|x\.com|twitter\.com|tiktok\.com|threads\.net|pinterest\.com)$/i;
const PARKED_HOSTS = /(^|\.)(hugedomains\.com|godaddy\.com|sedo\.com|dan\.com|afternic\.com|bodis\.com|parkingcrew\.net|undeveloped\.com|domainmarket\.com|sav\.com|above\.com|dynadot\.com|squadhelp\.com|atom\.com)$/i;

const today = new Date().toISOString().slice(0, 10);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return fallback; }
}

function bareHost(u) {
  try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch (e) { return ""; }
}

/** Last two labels (three for .co.uk style), so sub.example.org == example.org. */
function siteOf(u) {
  const parts = bareHost(u).split(".");
  const n = parts.length >= 3 && parts[parts.length - 2].length <= 3 && parts[parts.length - 1].length === 2 ? 3 : 2;
  return parts.slice(-n).join(".");
}

function idFor(...bits) {
  return crypto.createHash("sha1").update(bits.join("|")).digest("hex").slice(0, 12);
}

// ── Collect ──────────────────────────────────────────────────────────────────

function resourceFiles() {
  const files = [path.join(RESOURCES_DIR, "national.json")];
  const statesDir = path.join(RESOURCES_DIR, "states");
  for (const f of fs.readdirSync(statesDir).sort()) {
    if (f.endsWith(".json")) files.push(path.join(statesDir, f));
  }
  return files;
}

function collectResourceLinks() {
  const links = [];
  for (const abs of resourceFiles()) {
    const file = path.relative(ROOT, abs).split(path.sep).join("/");
    const rows = readJson(abs, []);
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      const add = (field, url) => {
        if (typeof url !== "string" || !/^https?:\/\//i.test(url.trim())) return;
        links.push({ file, name: r.name, location: r.location || "", category: (r.category || [])[0] || "", field, url: url.trim() });
      };
      add("website", r.website);
      if (r.source && r.source !== r.website) add("source", r.source);
      add("appStore", r.appStore);
      add("playStore", r.playStore);
      if (r.socials && typeof r.socials === "object") {
        for (const [k, v] of Object.entries(r.socials)) add("socials." + k, v);
      }
    }
  }
  return links;
}

/** Links in the built pages that are not resource links (blog posts, guides, footers). */
function collectPageLinks(resourceUrls) {
  if (!fs.existsSync(SITE_DIR)) return { external: [], internalBroken: [] };
  const files = [];
  (function walk(d) {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) {
        if (d === SITE_DIR && /^(admin|admin-edit|api|preview)$/.test(f)) continue;
        walk(p);
      } else if (f.endsWith(".html")) files.push(p);
    }
  })(SITE_DIR);

  const ext = new Map(), internal = new Map();
  for (const f of files) {
    const page = "/" + path.relative(SITE_DIR, f).split(path.sep).join("/").replace(/index\.html$/, "");
    const html = fs.readFileSync(f, "utf8");
    for (const m of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/gi)) {
      let h = m[1].replace(/&amp;/g, "&").trim();
      if (/^(mailto:|tel:|javascript:|#|data:|sms:)/i.test(h)) continue;
      const ours = !/^https?:\/\//i.test(h) || /^https?:\/\/(www\.)?thefullestproject\.org/i.test(h);
      if (ours) {
        h = h.replace(/^https?:\/\/(www\.)?thefullestproject\.org/i, "") || "/";
        if (!internal.has(h)) internal.set(h, new Set());
        internal.get(h).add(page);
      } else {
        if (resourceUrls.has(h)) continue; // checked as a resource link
        if (!ext.has(h)) ext.set(h, new Set());
        ext.get(h).add(page);
      }
    }
  }

  const internalBroken = [];
  for (const [url, pages] of internal) {
    let p = url.split("#")[0].split("?")[0];
    if (!p || !p.startsWith("/")) continue;
    try { p = decodeURIComponent(p); } catch (e) { /* leave as is */ }
    const f = path.join(SITE_DIR, p);
    const ok = (fs.existsSync(f) && (fs.statSync(f).isFile() || fs.existsSync(path.join(f, "index.html")))) ||
      fs.existsSync(f + ".html");
    if (!ok) internalBroken.push({ url, pages: [...pages].slice(0, 10) });
  }
  return {
    external: [...ext].map(([url, pages]) => ({ url, pages: [...pages].slice(0, 10) })),
    internalBroken
  };
}

// ── Check ────────────────────────────────────────────────────────────────────

async function request(url, method, timeoutMs) {
  const r = await requestOnce(url, method, timeoutMs, true);
  // Some servers drop a request with a browser User-Agent over HTTP/2 (seen on
  // Node 26) or reset the connection on it; try once more without one.
  if (r.error && /HTTP2|ECONNRESET/.test(r.error)) {
    const plain = await requestOnce(url, method, timeoutMs, false);
    if (!plain.error) return plain;
  }
  return r;
}

async function requestOnce(url, method, timeoutMs, withUA) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method, redirect: "follow", signal: ctl.signal,
      headers: {
        ...(withUA ? { "User-Agent": UA } : {}),
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9"
      }
    });
    try { await res.body?.cancel(); } catch (e) { /* ignore */ }
    return { status: res.status, final: res.url };
  } catch (e) {
    const c = e.cause || {};
    return { error: c.code || e.name || "error" };
  } finally { clearTimeout(t); }
}

async function quickCheck(url) {
  let r = await request(url, "HEAD", 20000);
  if (r.error || r.status >= 400) {
    const g = await request(url, "GET", 20000);
    if (!g.error || r.error) r = g;
  }
  return r;
}

const DEAD_ERRORS = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ERR_INVALID_URL|TypeError/;

// A server that leaves out part of its certificate chain: browsers fill the gap
// themselves and open the site normally, automated checks cannot.
const CHAIN_ERRORS = /UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT/;

function verdictOf(url, r) {
  if (r.error && CHAIN_ERRORS.test(r.error)) return "blocked";
  if (r.error) return DEAD_ERRORS.test(r.error) ? "broken" : "unreachable";
  if (r.status === 404 || r.status === 410) return "broken";
  if ([401, 403, 429, 999].includes(r.status)) return "blocked";
  if (r.status >= 400) return "unreachable";
  if (r.final && PARKED_HOSTS.test(bareHost(r.final))) return "broken";
  if (r.final && siteOf(r.final) && siteOf(r.final) !== siteOf(url)) return "moved";
  return "ok";
}

function reasonOf(v, r) {
  if (v === "broken") {
    if (r.error && /ENOTFOUND|EAI_AGAIN/.test(r.error)) return "The website address no longer exists";
    if (r.error) return "The website refuses connections";
    if (r.final && PARKED_HOSTS.test(bareHost(r.final))) return "The domain is parked or for sale";
    return `Page not found (${r.status})`;
  }
  if (v === "moved") return "Now goes to a different website: " + bareHost(r.final);
  if (v === "unreachable") {
    if (r.error && /Abort|TIMEOUT/i.test(r.error)) return "Timed out twice";
    if (r.error && /CERT|SSL|TLS/i.test(r.error)) return "Security certificate problem";
    if (r.error) return "Could not connect (" + r.error + ")";
    return `The site returned an error (${r.status})`;
  }
  if (v === "blocked") {
    if (r.error) return "Automated checks can't verify this site's security certificate; browsers usually open it fine";
    return `The site blocks automated checks (${r.status}); probably fine`;
  }
  return "";
}

async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  }));
}

// ── Notify ───────────────────────────────────────────────────────────────────

async function notify(report, previous) {
  const open = report.issues.filter(i => i.verdict !== "blocked");
  const prevIds = new Set((previous?.issues || []).map(i => i.id));
  const fresh = open.filter(i => !prevIds.has(i.id));
  const t = report.totals;
  const lines = [
    `Monthly link check: ${today}`,
    "",
    `${t.checked} links checked.`,
    `${open.length} need a look (${fresh.length} new since the last check):`,
    `  - Broken: ${t.broken}`,
    `  - Moved to a different website: ${t.moved}`,
    `  - Couldn't reach: ${t.unreachable}`,
    `${t.blocked} more sites block automated checks; they are listed but are probably fine.`,
    "",
    "Review them and record a decision for each in the Links tab:",
    "https://thefullestproject.org/admin/review/#links"
  ];
  try {
    const res = await fetch(FORMSPREE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        _subject: `Monthly link check: ${open.length} link${open.length === 1 ? "" : "s"} need a look`,
        message: lines.join("\n")
      })
    });
    console.log("Summary email:", res.status);
  } catch (e) {
    console.log("Summary email failed:", e.message);
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────

(async () => {
  const previous = readJson(LATEST, null);
  const firstSeen = new Map((previous?.issues || []).map(i => [i.id, i.firstSeen]));
  const decisions = readJson(DECISIONS, {});
  const fineUntil = Date.now() - FINE_FOR_DAYS * 86400000;

  const resourceLinks = collectResourceLinks();
  const resourceUrls = new Set(resourceLinks.map(l => l.url));
  const { external: pageLinks, internalBroken } = collectPageLinks(resourceUrls);

  // Check each distinct URL once, however many listings share it.
  const urls = [...new Set([...resourceLinks.map(l => l.url), ...pageLinks.map(l => l.url)])];
  const toCheck = urls.filter(u => !SKIP_HOSTS.test(bareHost(u)));
  const results = new Map();
  console.log(`Checking ${toCheck.length} links (${urls.length - toCheck.length} social links skipped)...`);

  let done = 0;
  await pool(toCheck, 20, async (u) => {
    const r = await quickCheck(u);
    results.set(u, { ...r, verdict: verdictOf(u, r) });
    if (++done % 250 === 0) console.log(`  ${done} / ${toCheck.length}`);
  });

  // Slow second look at failures, plus the site's home page for context.
  const failing = [...results].filter(([, r]) => r.verdict === "broken" || r.verdict === "unreachable");
  console.log(`Re-checking ${failing.length} failing links slowly...`);
  await pool(failing, 4, async ([u, first]) => {
    const again = await request(u, "GET", 30000);
    const v = verdictOf(u, again);
    // A dead link that only times out on the second try stays dead.
    const r = (first.verdict === "broken" && v === "unreachable") ? { ...first } : { ...again, verdict: v };
    let origin = "";
    try { origin = new URL(u).origin + "/"; } catch (e) { /* bad url */ }
    if (origin && origin !== u && r.verdict !== "ok" && r.verdict !== "blocked") {
      const home = await request(origin, "GET", 20000);
      r.homeOk = !home.error && home.status < 400;
    }
    results.set(u, r);
  });

  const issues = [];
  let suppressed = 0;
  const isFine = (id, url) => {
    const d = decisions[id];
    return d && d.decision === "fine" && d.url === url && Date.parse(d.at) > fineUntil;
  };
  const push = (issue) => {
    if (isFine(issue.id, issue.url)) { suppressed++; return; }
    issue.firstSeen = firstSeen.get(issue.id) || today;
    issues.push(issue);
  };
  const fields = r => ({
    verdict: r.verdict, reason: reasonOf(r.verdict, r),
    status: r.status || null, error: r.error || null,
    finalUrl: r.final || null,
    homeOk: r.homeOk === undefined ? null : r.homeOk
  });

  for (const l of resourceLinks) {
    const r = results.get(l.url);
    if (!r || r.verdict === "ok") continue;
    push({
      id: idFor("resource", l.file, l.name, l.field, l.url), kind: "resource", url: l.url,
      resource: { file: l.file, name: l.name, location: l.location, category: l.category, field: l.field },
      ...fields(r)
    });
  }
  for (const l of pageLinks) {
    const r = results.get(l.url);
    if (!r || r.verdict === "ok") continue;
    push({ id: idFor("page", l.url), kind: "page", url: l.url, pages: l.pages, ...fields(r) });
  }
  for (const l of internalBroken) {
    push({
      id: idFor("internal", l.url), kind: "page", url: l.url, pages: l.pages,
      verdict: "broken", reason: "Links to a page on our own site that doesn't exist",
      status: 404, error: null, finalUrl: null, homeOk: null
    });
  }

  const order = { broken: 0, moved: 1, unreachable: 2, blocked: 3 };
  issues.sort((a, b) => order[a.verdict] - order[b.verdict] ||
    (a.resource?.name || a.url).localeCompare(b.resource?.name || b.url));

  const count = v => issues.filter(i => i.verdict === v).length;
  const report = {
    runAt: new Date().toISOString(),
    totals: {
      checked: toCheck.length,
      skipped: urls.length - toCheck.length,
      broken: count("broken"), moved: count("moved"),
      unreachable: count("unreachable"), blocked: count("blocked"),
      suppressed
    },
    issues
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(LATEST, JSON.stringify(report, null, 2) + "\n");
  console.log("Totals:", JSON.stringify(report.totals));

  if (process.argv.includes("--notify")) await notify(report, previous);
})();
