// Tests for draft.js: link safety, what is read from a page, and cleaning the
// AI's draft. Run: node test-draft.mjs
import assert from "node:assert/strict";
import { safeUrl, extractPage, cleanDraft, handleDraft } from "./draft.js";

// ── Link safety ──
assert.equal(safeUrl("example.org").toString(), "https://example.org/");
assert.equal(safeUrl("http://example.org/a#b").toString(), "http://example.org/a");
for (const bad of ["", "javascript:alert(1)", "ftp://x.org", "http://localhost", "http://127.0.0.1",
  "http://10.0.0.1/x", "http://[::1]/", "http://intranet", "http://printer.local", "http://a.org:8080",
  "http://user:pw@a.org", "file:///etc/passwd"]) {
  assert.equal(safeUrl(bad), null, bad);
}

// ── Page facts ──
const html = `<!doctype html><html><head><title>Home | Sunny Respite Co</title>
<meta name="description" content="Weekend respite for families &amp; kids.">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Site"},
{"@type":"LocalBusiness","name":"Sunny Respite Co","telephone":"(503) 555-0142",
"address":{"streetAddress":"12 Oak St","addressLocality":"Portland","addressRegion":"OR","postalCode":"97201"}}]}</script>
<style>.x{color:red}</style><script>var junk=1;</script></head>
<body><h1>Sunny Respite</h1><p>We offer overnight respite for children with autism.</p>
<a href="tel:+15035550199">Call</a></body></html>`;
const f = extractPage(html);
assert.equal(f.name, "Sunny Respite Co");
assert.equal(f.phone, "(503) 555-0142");              // JSON-LD wins over tel: link
assert.equal(f.address, "12 Oak St, Portland, OR 97201");
assert.equal(f.description, "Weekend respite for families & kids.");
assert.ok(f.pageText.includes("overnight respite for children with autism"));
assert.ok(!f.pageText.includes("junk") && !f.pageText.includes("color:red"));

const f2 = extractPage(`<title>Little Wheels - Adaptive bikes</title><a href="tel:503-555-0100">x</a><p>${"text ".repeat(30)}</p>`);
assert.equal(f2.name, "Little Wheels");
assert.equal(f2.phone, "503-555-0100");
assert.equal(f2.address, "");

// ── Cleaning the AI draft ──
const cats = [{ value: "respite", label: "Respite Care" }, { value: "equipment", label: "Equipment" }];
const d = cleanDraft({
  name: "Sunny Respite", summary: "They offer respite. Call 503-555-0142 or visit https://sunny.org today.",
  category: "made-up", location: "Oregon", area: "Portland <b>", tags: ["Respite", "respite", "Autism!", "a", "x1", "x2", "x3", "x4"]
}, cats, f);
assert.equal(d.category, "");                         // unknown slug dropped
assert.equal(d.location, "Oregon");
assert.equal(d.area, "Portland b");
assert.ok(!/555|https?:/.test(d.description), d.description); // no phone or link from the AI
assert.deepEqual(d.tags, ["respite", "autism", "x1", "x2", "x3"]);
assert.equal(d.phone, f.phone);                        // phone only ever from the page
assert.equal(cleanDraft({ location: "Atlantis" }, cats, f).location, "");

// ── Handler guards (no network needed) ──
const env = { SEARCH_ORIGINS: "https://preview.thefullestproject.org" };
const req = (origin, body) => new Request("https://w/draft", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
assert.equal((await handleDraft(req("https://evil.example", { url: "a.org" }), env, null, {})).status, 403);
assert.equal((await handleDraft(req("https://preview.thefullestproject.org", { url: "http://localhost" }), env, null, {})).status, 400);

console.log("draft tests passed");
