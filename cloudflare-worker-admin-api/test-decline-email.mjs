/**
 * Tests for the "we couldn't add it" email on /reject: a reason typed in the
 * Review Queue reaches the submitter only when the admin asks, and the stored
 * address is deleted for every rejected submission. Node stdlib only.
 *
 *   node cloudflare-worker-admin-api/test-decline-email.mjs
 */

import assert from "node:assert/strict";
import worker from "./worker.js";

const REPO = "o/r";
let repo, head, pendingTrees, emails, kv;

function reset() {
  repo = new Map(); head = 1; pendingTrees = new Map(); emails = [];
  const put = (p, v) => repo.set(p, JSON.stringify(v, null, 2));
  put("scrapers/blocklist.json", { urls: [], names: [] });
  put("pending/submissions.json", [
    { id: "sub-1", type: "submission", status: "pending", origin: { type: "submission", detail: "submit-resource-form" },
      targetFile: "src/_data/resources/states/VA.json", payload: { name: "Kind Org", category: ["community"] } },
    { id: "sub-2", type: "submission", status: "pending", origin: { type: "submission", detail: "submit-resource-form" },
      targetFile: "src/_data/resources/states/VA.json", payload: { name: "Spam Org", category: ["other"] } },
    { id: "sub-3", type: "submission", status: "pending", origin: { type: "submission", detail: "submit-resource-form" },
      targetFile: "src/_data/resources/states/VA.json", payload: { name: "Keep Me", category: ["community"] } }
  ]);
  kv = new Map([
    ["sub-1", JSON.stringify({ email: "a@example.org", firstName: "Ann", optedIn: false })],
    ["sub-2", JSON.stringify({ email: "spam@example.org", firstName: "", optedIn: false })],
    ["sub-3", JSON.stringify({ email: "c@example.org", firstName: "Cy", optedIn: true })]
  ]);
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
    const id = "nt" + Math.random(); pendingTrees.set(id, JSON.parse(init.body).tree); return res({ sha: id });
  }
  if (url === base + "/git/commits" && method === "POST") return res({ sha: "commit:" + JSON.parse(init.body).tree });
  if (url === base + "/git/refs/heads/main" && method === "PATCH") {
    for (const e of pendingTrees.get(JSON.parse(init.body).sha.slice(7))) e.sha === null ? repo.delete(e.path) : repo.set(e.path, e.content);
    head++; return res({});
  }
  if (url === "https://api.brevo.com/v3/smtp/email") { emails.push(JSON.parse(init.body)); return res({}); }
  return new Response("ok", { status: 200 });
};

const baseEnv = () => ({
  GITHUB_REPO: REPO, GITHUB_TOKEN: "x", ADMIN_KEY: "k", ALLOWED_ORIGIN: "https://thefullestproject.org",
  BREVO_API_KEY: "b", BREVO_LIST_ID: "2", BREVO_DECLINED_TEMPLATE_ID: "7",
  SUBMITTER_EMAILS: { get: async k => kv.get(k) ?? null, delete: async k => { kv.delete(k); }, put: async (k, v) => { kv.set(k, v); } }
});

async function reject(items, env = baseEnv()) {
  const waits = [];
  const r = await worker.fetch(new Request("https://w.example/reject", {
    method: "POST", headers: { "X-Admin-Key": "k", "Content-Type": "application/json" }, body: JSON.stringify({ items })
  }), env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  return { status: r.status, data: await r.json() };
}
const F = "pending/submissions.json";

let passed = 0; const failures = [];
async function test(name, fn) { reset(); try { await fn(); passed++; } catch (e) { failures.push(`${name}\n    ${e.stack}`); } }

await test("reject with notify emails the reason, name and first name", async () => {
  const { status, data } = await reject([{ id: "sub-1", file: F, notify: true, reason: "It's already listed in our directory." }]);
  assert.equal(status, 200, JSON.stringify(data));
  assert.equal(data.emailRequested, 1);
  assert.equal(data.emailTemplateSet, true);
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0].to, [{ email: "a@example.org" }]);
  assert.equal(emails[0].templateId, 7);
  assert.equal(emails[0].params.REASON, "It's already listed in our directory.");
  assert.equal(emails[0].params.RESOURCE_NAME, "Kind Org");
  assert.equal(emails[0].params.FIRSTNAME, "Ann");
  assert.equal(kv.has("sub-1"), false, "stored address deleted");
  assert.deepEqual(JSON.parse(repo.get(F)).map(e => e.id), ["sub-2", "sub-3"]);
});

await test("reject without notify sends nothing but still deletes the stored address", async () => {
  const { data } = await reject([{ id: "sub-2", file: F }]);
  assert.equal(data.emailRequested, 0);
  assert.equal(emails.length, 0);
  assert.equal(kv.has("sub-2"), false);
  assert.equal(kv.has("sub-3"), true, "untouched submissions keep their address");
});

await test("mixed batch: only the notified one is emailed", async () => {
  await reject([{ id: "sub-1", file: F, notify: true, reason: "Out of scope." }, { id: "sub-2", file: F }]);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to[0].email, "a@example.org");
  assert.equal(kv.size, 1);
});

await test("no template id: no email, address kept deleted, response says so", async () => {
  const env = baseEnv(); delete env.BREVO_DECLINED_TEMPLATE_ID;
  const { data } = await reject([{ id: "sub-1", file: F, notify: true, reason: "x" }], env);
  assert.equal(data.emailTemplateSet, false);
  assert.equal(emails.length, 0);
  assert.equal(kv.has("sub-1"), false);
});

await test("reason is capped at 800 characters", async () => {
  await reject([{ id: "sub-1", file: F, notify: true, reason: "a".repeat(2000) }]);
  assert.equal(emails[0].params.REASON.length, 800);
});

await test("GET /pending shows each submission's stored email to admins", async () => {
  repo.set("pending/scraped/.keep.json", "[]");
  const fetchDir = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.endsWith("/contents/pending/scraped")) return res([]);
    return fetchDir(input, init);
  };
  kv.delete("sub-2");
  try {
    const r = await worker.fetch(new Request("https://w.example/pending", { headers: { "X-Admin-Key": "k" } }), baseEnv(), { waitUntil() {} });
    const data = await r.json();
    const by = Object.fromEntries(data.items.map(i => [i.id, i.submitter]));
    assert.deepEqual(by["sub-1"], { email: "a@example.org", firstName: "Ann", optedIn: false });
    assert.equal(by["sub-2"], undefined, "no stored email, no submitter");
    assert.equal(by["sub-3"].optedIn, true);
    assert.ok(!repo.get(F).includes("@"), "emails never written to the repo");
  } finally { globalThis.fetch = fetchDir; }
});

await test("GET /pending without a key is refused", async () => {
  const r = await worker.fetch(new Request("https://w.example/pending"), baseEnv(), { waitUntil() {} });
  assert.equal(r.status, 401);
});

console.log(`${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log(failures.join("\n\n")); process.exit(1); }
