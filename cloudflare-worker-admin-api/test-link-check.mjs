/**
 * End-to-end tests for the Links tab routes (/link-check, /link-check/decide)
 * against an in-memory fake of the GitHub API. Node stdlib only.
 *
 *   node cloudflare-worker-admin-api/test-link-check.mjs
 */

import assert from "node:assert/strict";
import worker from "./worker.js";

const REPO = "o/r";
let repo, head, pendingTrees, emails;

function reset() {
  repo = new Map();
  head = 1;
  pendingTrees = new Map();
  emails = [];
  const put = (p, v) => repo.set(p, JSON.stringify(v, null, 2));
  put("src/_data/resources/states/VA.json", [
    { name: "Dead Org", website: "https://dead.example/", source: "https://dead.example/", category: ["community"] },
    { name: "Moved Org", website: "https://old.example/", source: "https://src.example/", category: ["community"] },
    { name: "Keeper", website: "https://ok.example/", category: ["community"] }
  ]);
  put("scrapers/blocklist.json", { urls: [], names: [] });
  put("pending/link-check/latest.json", {
    runAt: "2027-01-01T10:00:00Z", totals: {},
    issues: [
      { id: "aaa", kind: "resource", url: "https://dead.example/", verdict: "broken", reason: "Page not found (404)",
        resource: { file: "src/_data/resources/states/VA.json", name: "Dead Org", field: "website" } },
      { id: "bbb", kind: "resource", url: "https://old.example/", verdict: "moved", reason: "Now goes to a different website",
        resource: { file: "src/_data/resources/states/VA.json", name: "Moved Org", field: "website" } },
      { id: "ccc", kind: "resource", url: "https://src.example/", verdict: "broken", reason: "Page not found (404)",
        resource: { file: "src/_data/resources/states/VA.json", name: "Moved Org", field: "source" } },
      { id: "ddd", kind: "page", url: "https://blogref.example/", verdict: "broken", reason: "Page not found (404)", pages: ["/blog/x/"] }
    ]
  });
}

const res = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method || "GET").toUpperCase();
  const base = `https://api.github.com/repos/${REPO}`;
  if (url.startsWith(base + "/contents/")) {
    const p = decodeURIComponent(url.slice((base + "/contents/").length).split("?")[0]);
    if (!repo.has(p)) return res({ message: "Not Found" }, 404);
    return res({ sha: "blob", content: Buffer.from(repo.get(p)).toString("base64") });
  }
  if (url === base + "/git/ref/heads/main") return res({ object: { sha: "c" + head } });
  if (url.startsWith(base + "/git/commits/")) return res({ tree: { sha: "t" + head } });
  if (url === base + "/git/trees" && method === "POST") {
    const body = JSON.parse(init.body);
    const id = "nt" + Math.random();
    pendingTrees.set(id, body.tree);
    return res({ sha: id });
  }
  if (url === base + "/git/commits" && method === "POST") {
    const body = JSON.parse(init.body);
    return res({ sha: "commit:" + body.tree });
  }
  if (url === base + "/git/refs/heads/main" && method === "PATCH") {
    const tree = pendingTrees.get(JSON.parse(init.body).sha.slice(7));
    for (const e of tree) e.sha === null ? repo.delete(e.path) : repo.set(e.path, e.content);
    head++;
    return res({});
  }
  if (url === "https://api.brevo.com/v3/smtp/email") { emails.push(JSON.parse(init.body)); return res({}); }
  // probeUrl on a replacement link
  if (url.includes("typo.example")) throw Object.assign(new Error("dns"), { name: "TypeError" });
  return new Response("ok", { status: 200 });
};

const env = {
  GITHUB_REPO: REPO, GITHUB_TOKEN: "x", ADMIN_KEY: "k", ALLOWED_ORIGIN: "https://thefullestproject.org",
  BREVO_API_KEY: "b", CR_NOTIFY_EMAILS: "team@example.org"
};
const waits = [];
const ctx = { waitUntil: p => waits.push(p) };

async function call(method, path, body) {
  const r = await worker.fetch(new Request("https://w.example" + path, {
    method, headers: { "X-Admin-Key": "k", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  }), env, ctx);
  return { status: r.status, data: await r.json() };
}
const file = p => JSON.parse(repo.get(p));
const VA = "src/_data/resources/states/VA.json";
const DEC = "pending/link-check/decisions.json";

let passed = 0;
const failures = [];
async function test(name, fn) {
  reset();
  try { await fn(); passed++; } catch (err) { failures.push(`${name}\n    ${err.stack}`); }
}

await test("GET returns the report, empty decisions and the people list", async () => {
  const { status, data } = await call("GET", "/link-check");
  assert.equal(status, 200);
  assert.equal(data.report.issues.length, 4);
  assert.deepEqual(data.decisions, {});
  assert.ok(data.people.includes("Nicole"));
});

await test("a decision needs a name", async () => {
  const { status } = await call("POST", "/link-check/decide", { id: "aaa", decision: "fine" });
  assert.equal(status, 400);
});

await test("remove takes the listing out, blocklists it and records who", async () => {
  const { status, data } = await call("POST", "/link-check/decide", { id: "aaa", decision: "remove", by: "Nicole" });
  assert.equal(status, 200, JSON.stringify(data));
  assert.equal(data.applied, "removed");
  assert.deepEqual(file(VA).map(r => r.name), ["Moved Org", "Keeper"]);
  const bl = file("scrapers/blocklist.json");
  assert.deepEqual(bl.names, ["Dead Org"]);
  assert.deepEqual(bl.urls, ["https://dead.example/"]);
  assert.equal(file(DEC).aaa.by, "Nicole");
  assert.equal(file(DEC).aaa.decision, "remove");
});

await test("fixed updates the website, leaves an unrelated source alone, and probes the new link", async () => {
  const { status, data } = await call("POST", "/link-check/decide", { id: "bbb", decision: "fixed", newUrl: "new.example/home", by: "Erin" });
  assert.equal(status, 200, JSON.stringify(data));
  const moved = file(VA).find(r => r.name === "Moved Org");
  assert.equal(moved.website, "https://new.example/home");
  assert.equal(moved.source, "https://src.example/");
  assert.equal(data.newUrlCheck.ok, true);
  assert.equal(file(DEC).bbb.newUrl, "https://new.example/home");
});

await test("fixed on a website also updates a source that was the same link", async () => {
  const { status, data } = await call("POST", "/link-check/decide", { id: "aaa", decision: "fixed", newUrl: "https://alive.example/", by: "Nicole" });
  assert.equal(status, 200, JSON.stringify(data));
  const r = file(VA).find(x => x.name === "Dead Org");
  assert.equal(r.website, "https://alive.example/");
  assert.equal(r.source, "https://alive.example/");
});

await test("a bad replacement link is saved but flagged", async () => {
  const { data } = await call("POST", "/link-check/decide", { id: "bbb", decision: "fixed", newUrl: "https://typo.example/", by: "Nicole" });
  assert.equal(data.newUrlCheck.ok, false);
});

await test("an empty replacement removes just a source link", async () => {
  const { status, data } = await call("POST", "/link-check/decide", { id: "ccc", decision: "fixed", newUrl: "", by: "Nicole" });
  assert.equal(status, 200, JSON.stringify(data));
  const r = file(VA).find(x => x.name === "Moved Org");
  assert.equal(r.source, undefined);
  assert.equal(r.website, "https://old.example/");
});

await test("an empty replacement is refused for a website", async () => {
  const { status } = await call("POST", "/link-check/decide", { id: "bbb", decision: "fixed", newUrl: "", by: "Nicole" });
  assert.equal(status, 400);
});

await test("a link already changed since the check is not overwritten", async () => {
  const rows = file(VA); rows[1].website = "https://someone-else.example/";
  repo.set(VA, JSON.stringify(rows));
  const { status } = await call("POST", "/link-check/decide", { id: "bbb", decision: "fixed", newUrl: "https://new.example/", by: "Nicole" });
  assert.equal(status, 409);
  assert.equal(file(VA)[1].website, "https://someone-else.example/");
});

await test("page links cannot be edited automatically, only marked fixed by hand", async () => {
  assert.equal((await call("POST", "/link-check/decide", { id: "ddd", decision: "remove", by: "Nicole" })).status, 400);
  const ok = await call("POST", "/link-check/decide", { id: "ddd", decision: "handled", by: "Nicole" });
  assert.equal(ok.status, 200);
  assert.equal(file(DEC).ddd.decision, "handled");
});

await test("research needs a note and does not touch the listing", async () => {
  assert.equal((await call("POST", "/link-check/decide", { id: "aaa", decision: "research", by: "Nicole" })).status, 400);
  const before = repo.get(VA);
  const { status } = await call("POST", "/link-check/decide", { id: "aaa", decision: "research", note: "Call them", by: "Nicole" });
  assert.equal(status, 200);
  assert.equal(repo.get(VA), before);
  assert.equal(file(DEC).aaa.note, "Call them");
});

await test("needs a team decision emails the team", async () => {
  waits.length = 0;
  const { status } = await call("POST", "/link-check/decide", { id: "aaa", decision: "decide", note: "Merged with another org?", by: "Erin" });
  assert.equal(status, 200);
  await Promise.all(waits);
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /Dead Org/);
  assert.match(emails[0].htmlContent, /Merged with another org\?/);
  assert.match(emails[0].htmlContent, /#links/);
});

await test("clear undoes a mark but not a live change", async () => {
  await call("POST", "/link-check/decide", { id: "ddd", decision: "fine", by: "Nicole" });
  assert.equal((await call("POST", "/link-check/decide", { id: "ddd", decision: "clear", by: "Nicole" })).status, 200);
  assert.equal(file(DEC).ddd, undefined);
  await call("POST", "/link-check/decide", { id: "aaa", decision: "remove", by: "Nicole" });
  assert.equal((await call("POST", "/link-check/decide", { id: "aaa", decision: "clear", by: "Nicole" })).status, 400);
});

await test("an id no longer in the report is refused", async () => {
  assert.equal((await call("POST", "/link-check/decide", { id: "zzz", decision: "fine", by: "Nicole" })).status, 404);
});

if (failures.length) {
  console.error(`${failures.length} failed, ${passed} passed\n\n` + failures.join("\n\n"));
  process.exit(1);
}
console.log(`All ${passed} link-check tests passed`);
