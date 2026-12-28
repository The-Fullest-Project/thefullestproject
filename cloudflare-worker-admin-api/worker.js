// Inline-editor field allow-list and path resolution. Kept in its own module so
// the Node test suite imports exactly the same table the worker enforces.
import {
  EDITABLE_PAGES, CMS_ENTRY, REASON_TEXT,
  resolveLeaf, cleanValue, enumerateFields, blockLabel
} from "./editable-fields.js";
// AI-assisted resource search (public /search, admin /search-stats).
import {
  handleSearch, handleSearchOutcome, handleSearchStats, handleSearchTest, searchCors
} from "./search.js";
// "Fill in the form for me" on /submit-resource/ (public /draft).
import { handleDraft } from "./draft.js";

/**
 * Cloudflare Worker: tfp-admin-api
 *
 * Backend for the admin review portal (/admin/review/) and the public
 * resource-submission / newsletter intake.
 *
 * Public routes:
 *   POST /submit      — resource form intake → pending/submissions.json
 *                       (+ Formspree notification forward + Brevo thank-you)
 *   POST /newsletter  — newsletter signup → Brevo double-opt-in
 *   POST /search, POST /search/outcome — AI-assisted resource search (search.js)
 *   POST /draft — draft a submission from a website link (draft.js)
 *
 * Admin routes (GitHub OAuth token with push permission, or X-Admin-Key):
 *   GET  /pending     — every pending envelope across the store
 *   POST /approve     — {items:[{id, file, payload?}]} or {all:true, type?}
 *                       (+ Brevo approval thank-you to the submitter)
 *   POST /reject      — {items:[{id, file}], block?:true}
 *   POST /bulk-import — {items:[resource fields], detail?, publish?:false}
 *   GET  /emails      — Brevo contacts proxy (read-only)
 *   GET  /link-check  — monthly link-check report + recorded decisions
 *   POST /link-check/decide — {id, decision, note?, newUrl?, by} record (and for
 *                       "fixed"/"remove" apply) a decision on a reported link
 *
 * Environment (Cloudflare dashboard):
 *   GITHUB_TOKEN              — PAT with repo scope (worker's own commits)
 *   GITHUB_REPO               — "The-Fullest-Project/thefullestproject"
 *   ALLOWED_ORIGIN            — "https://thefullestproject.org"
 *   ADMIN_KEY                 — break-glass admin header for curl use
 *   FORMSPREE_SUBMIT_ID       — xpqywwla (resource submissions)
 *   FORMSPREE_NEWSLETTER_ID   — meeroozw (newsletter signups)
 *   BREVO_API_KEY             — Brevo v3 API key (email features no-op if unset)
 *   BREVO_LIST_ID             — numeric id of the "TFP Community" list
 *   BREVO_THANKYOU_TEMPLATE_ID — transactional template for submitter thank-you
 *   BREVO_DOI_TEMPLATE_ID     — double-opt-in confirmation template
 *   BREVO_DECLINED_TEMPLATE_ID — transactional "we couldn't add it" email, sent
 *                               only when the admin ticks "Email the submitter" on Reject
 *   BREVO_APPROVED_TEMPLATE_ID — transactional template emailed to a submitter
 *                                when their submission is approved (no-op if unset)
 *
 *   CR_NOTIFY_EMAILS          — comma-separated addresses emailed when a change
 *                                request is filed, answered or moves status
 *                                (no-op if unset or Brevo is unconfigured)
 *
 * KV namespaces (wrangler.toml):
 *   SUBMITTER_EMAILS          — private pendingId → submitter email map so the
 *                               approval thank-you can reach the submitter; the
 *                               public repo never stores emails. No-op if unbound.
 */

const SUBMISSIONS_PATH = "pending/submissions.json";
const NEWSLETTER_DRAFTS_PATH = "pending/newsletter-drafts.json";
const SCRAPED_DIR = "pending/scraped";
const BLOCKLIST_PATH = "scrapers/blocklist.json";
const STORIES_PATH = "src/_data/stories.json";
const SPOTLIGHTS_PATH = "src/_data/spotlights.json";
const MAX_STORIES = 6; // mirrors scrapers/sources/positive_stories.py
const MAX_CHANGED_FILES = 40; // stay well under the 50-subrequest cap

const STATE_CODES = {
  "Alabama": "AL", "Alaska": "AK", "Arizona": "AZ", "Arkansas": "AR",
  "California": "CA", "Colorado": "CO", "Connecticut": "CT", "Delaware": "DE",
  "District of Columbia": "DC", "Florida": "FL", "Georgia": "GA", "Hawaii": "HI",
  "Idaho": "ID", "Illinois": "IL", "Indiana": "IN", "Iowa": "IA",
  "Kansas": "KS", "Kentucky": "KY", "Louisiana": "LA", "Maine": "ME",
  "Maryland": "MD", "Massachusetts": "MA", "Michigan": "MI", "Minnesota": "MN",
  "Mississippi": "MS", "Missouri": "MO", "Montana": "MT", "Nebraska": "NE",
  "Nevada": "NV", "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM",
  "New York": "NY", "North Carolina": "NC", "North Dakota": "ND", "Ohio": "OH",
  "Oklahoma": "OK", "Oregon": "OR", "Pennsylvania": "PA", "Rhode Island": "RI",
  "South Carolina": "SC", "South Dakota": "SD", "Tennessee": "TN", "Texas": "TX",
  "Utah": "UT", "Vermont": "VT", "Virginia": "VA", "Washington": "WA",
  "West Virginia": "WV", "Wisconsin": "WI", "Wyoming": "WY"
};

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";

    // AI search is called from the live site, the preview site and localhost,
    // so it answers CORS for its own origin list rather than ALLOWED_ORIGIN.
    if (path === "/search" || path === "/search/outcome") {
      if (request.method === "OPTIONS") {
        return searchCors(env, request, new Response(null, { status: 204 }));
      }
      try {
        const res = path === "/search"
          ? await handleSearch(request, env, ctx, { loadCategories: loadSearchCategories })
          : await handleSearchOutcome(request, env, ctx);
        return searchCors(env, request, res);
      } catch (err) {
        return searchCors(env, request, json({ mode: "fallback", reason: "error" }));
      }
    }

    // Same origin list as search: the submit form is on the live and preview sites.
    if (path === "/draft") {
      if (request.method === "OPTIONS") {
        return searchCors(env, request, new Response(null, { status: 204 }));
      }
      try {
        return searchCors(env, request, await handleDraft(request, env, ctx, { loadCategories: loadSearchCategories }));
      } catch (err) {
        return searchCors(env, request, json({ mode: "unreadable", reason: "error" }));
      }
    }

    if (request.method === "OPTIONS") {
      return cors(env, new Response(null, { status: 204 }));
    }

    try {
      if (request.method === "POST" && path === "/submit") {
        return cors(env, await handleSubmit(request, env, ctx));
      }
      if (request.method === "POST" && path === "/newsletter") {
        return cors(env, await handleNewsletter(request, env, ctx));
      }
      if (path === "/health") {
        return cors(env, json({ status: "ok" }));
      }

      // Inline page editing. Handled before requireAdmin because every route
      // but /session authenticates with a short-lived capability token rather
      // than a GitHub token — the editing tab never holds a repo credential.
      if (path.startsWith("/inline-edit")) {
        if (env.INLINE_EDIT_ENABLED === "0") {
          return cors(env, json({ error: "Not found" }, 404));
        }
        if (!(await inlineEditEnabled(env))) {
          return cors(env, json({ error: "Inline editing is turned off" }, 404));
        }
        const allowed = (env.ALLOWED_ORIGIN || "https://thefullestproject.org")
          .split(",").map(s => s.trim()).filter(Boolean);
        if (!allowed.includes(request.headers.get("Origin") || "")) {
          return cors(env, json({ error: "Bad origin" }, 403));
        }

        if (request.method === "POST" && path === "/inline-edit/session") {
          const a = await requireAdmin(request, env);
          if (a.error) return cors(env, json({ error: a.message }, a.error));
          return cors(env, await handleEditSession(env, a));
        }

        const sess = await requireEditSession(request, env);
        if (sess.error) return cors(env, json({ error: sess.message }, sess.error));

        if (request.method === "GET" && path === "/inline-edit/page") {
          return cors(env, await handleInlinePage(new URL(request.url), env));
        }
        if (request.method === "POST" && path === "/inline-edit/save") {
          return cors(env, await handleInlineSave(await request.json(), env, sess));
        }
        return cors(env, json({ error: "Not found" }, 404));
      }

      // Everything else is admin-only
      const auth = await requireAdmin(request, env);
      if (auth.error) {
        return cors(env, json({ error: auth.message }, auth.error));
      }

      if (request.method === "GET" && path === "/pending") {
        return cors(env, await handlePending(env, { withSubmitters: true }));
      }
      if (request.method === "POST" && path === "/approve") {
        return cors(env, await handleApprove(await request.json(), env, auth, ctx));
      }
      if (request.method === "POST" && path === "/reject") {
        return cors(env, await handleReject(await request.json(), env, auth, ctx));
      }
      if (request.method === "POST" && path === "/bulk-import") {
        return cors(env, await handleBulkImport(await request.json(), env, auth));
      }
      if (request.method === "GET" && path === "/emails") {
        return cors(env, await handleEmails(new URL(request.url), env));
      }
      if (request.method === "GET" && path === "/newsletter-drafts") {
        return cors(env, await handleNewsletterDraftsGet(env));
      }
      if (request.method === "POST" && path === "/newsletter-drafts") {
        return cors(env, await handleNewsletterDraftsPost(await request.json(), env, auth));
      }
      if (request.method === "POST" && path === "/draft-description") {
        return cors(env, await handleDraftDescription(await request.json(), env));
      }
      if (request.method === "GET" && path === "/live-resource") {
        return cors(env, await handleLiveResourceGet(new URL(request.url), env));
      }
      if (request.method === "POST" && path === "/live-resource") {
        return cors(env, await handleLiveResourceSave(await request.json(), env, auth));
      }
      if (request.method === "DELETE" && path === "/live-resource") {
        return cors(env, await handleLiveResourceDelete(new URL(request.url), env, auth));
      }
      if (request.method === "POST" && path === "/merge-resources") {
        return cors(env, await handleMergeResources(await request.json(), env, auth));
      }
      if (request.method === "GET" && path === "/duplicates") {
        return cors(env, await handleDuplicates(new URL(request.url), env));
      }
      if (request.method === "POST" && path === "/duplicates/keep-both") {
        return cors(env, await handleDuplicateKeepBoth(await request.json(), env, auth));
      }
      if (request.method === "DELETE" && path === "/duplicates/keep-both") {
        return cors(env, await handleDuplicateKeepBothUndo(new URL(request.url), env));
      }
      if (request.method === "GET" && path === "/category-groups") {
        return cors(env, await handleCategoryGroups(env));
      }
      if (request.method === "POST" && path === "/category") {
        return cors(env, await handleCreateCategory(await request.json(), env, auth));
      }
      if (request.method === "GET" && path === "/change-requests") {
        return cors(env, await handleChangeRequestsGet(env));
      }
      if (request.method === "POST" && path === "/change-requests") {
        return cors(env, await handleChangeRequestPost(await request.json(), env, auth, ctx));
      }
      if (request.method === "POST" && path === "/change-requests/reply") {
        return cors(env, await handleChangeRequestReply(await request.json(), env, ctx));
      }
      if (request.method === "GET" && path === "/change-requests/file") {
        return cors(env, await handleChangeRequestFile(new URL(request.url), env));
      }
      if (request.method === "DELETE" && path === "/change-requests") {
        return cors(env, await handleChangeRequestDelete(new URL(request.url), env));
      }
      if (request.method === "GET" && path === "/search-stats") {
        return cors(env, await handleSearchStats(new URL(request.url), env));
      }
      if (request.method === "GET" && path === "/link-check") {
        return cors(env, await handleLinkCheckGet(env));
      }
      if (request.method === "POST" && path === "/link-check/decide") {
        return cors(env, await handleLinkCheckDecide(await request.json(), env, auth, ctx));
      }
      if (request.method === "POST" && path === "/search-test") {
        return cors(env, await handleSearchTest(await request.json(), env, ctx,
          { loadCategories: loadSearchCategories }, auth));
      }

      return cors(env, json({ error: "Not found" }, 404));
    } catch (err) {
      return cors(env, json({ error: "Internal error", detail: err.message }, 500));
    }
  }
};

// ─── Auth ────────────────────────────────────────────────────────────────────

async function requireAdmin(request, env) {
  const adminKey = request.headers.get("X-Admin-Key");
  if (adminKey && env.ADMIN_KEY && adminKey === env.ADMIN_KEY) {
    return { ok: true, actor: "admin-key" };
  }

  const header = request.headers.get("Authorization") || "";
  const token = header.replace(/^(token|bearer)\s+/i, "").trim();
  if (!token) {
    return { error: 401, message: "Missing Authorization header" };
  }

  // The repo is public, so reads succeed for anyone — the actual gate is
  // push permission, which GitHub only reports for the authenticated user.
  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "tfp-admin-api"
    }
  });
  if (res.status === 401) {
    return { error: 401, message: "Invalid or expired GitHub token" };
  }
  if (!res.ok) {
    return { error: 403, message: "Could not verify repository access" };
  }
  const repo = await res.json();
  if (!repo.permissions || !repo.permissions.push) {
    return { error: 403, message: "Your GitHub account does not have push access to the site repository" };
  }

  // Best-effort actor name for commit messages
  let actor = "github-admin";
  try {
    const userRes = await fetch("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${token}`, "User-Agent": "tfp-admin-api" }
    });
    if (userRes.ok) actor = (await userRes.json()).login || actor;
  } catch { /* non-fatal */ }

  return { ok: true, actor };
}

// ─── Public: resource submission ─────────────────────────────────────────────

async function handleSubmit(request, env, ctx) {
  const formData = await request.formData();
  const data = Object.fromEntries(formData.entries());

  const required = ["resourceName", "location", "category", "description"];
  const missing = required.filter(f => !data[f]?.trim());
  if (missing.length > 0) {
    return json({ error: `Missing required fields: ${missing.join(", ")}` }, 400);
  }

  const today = new Date().toISOString().split("T")[0];
  const isBookmarklet = data.submissionSource === "quick-submit";
  // Tags arrive comma-separated from the form's tag widget.
  const tags = (data.tags || "").split(",").map(t => t.trim()).filter(Boolean).slice(0, 20);
  // PII rule: submitterEmail / submitterName never enter the envelope (public repo).
  const payload = {
    name: data.resourceName.trim().slice(0, 200),
    category: [data.category.trim()],
    location: data.location.trim(),
    area: (data.area || "").trim(),
    description: data.description.trim(),
    phone: (data.resourcePhone || data.contactInfo || "").trim(),
    email: (data.resourceEmail || "").trim(),
    website: (data.website || "").trim(),
    address: (data.resourceAddress || "").trim(),
    ageRange: "",
    disabilityTypes: [],
    cost: "",
    tags: tags,
    source: (data.website || "").trim() || "website-submission",
    lastScraped: today
  };

  const envelope = {
    id: await pendingId("sub", `submission|${payload.name}|${payload.location}`),
    type: "submission",
    status: "pending",
    origin: {
      type: isBookmarklet ? "quick-submit" : "submission",
      detail: isBookmarklet ? "bookmarklet" : "submit-resource-form",
      submittedAt: new Date().toISOString()
    },
    targetFile: resourceTargetFile(payload.location),
    payload
  };

  const err = await appendSubmission(envelope, env);
  if (err) return err;

  // Formspree notification forward (carries submitterEmail) — fire and forget
  if (env.FORMSPREE_SUBMIT_ID) {
    const body = new FormData();
    for (const [k, v] of Object.entries(data)) body.append(k, v);
    body.append("_pendingId", envelope.id);
    ctx.waitUntil(fetch(`https://formspree.io/f/${env.FORMSPREE_SUBMIT_ID}`, {
      method: "POST", body, headers: { Accept: "application/json" }
    }).catch(() => {}));
  }

  // Brevo: thank the submitter (every submission) — never blocks
  const email = (data.submitterEmail || "").trim();
  if (email) {
    const firstName = (data.submitterName || "").trim().split(/\s+/)[0].slice(0, 40);
    // Ticked "add me to the email list": the form also starts the double opt-in,
    // so the emails swap their join-the-list invitation for a confirm reminder.
    const optedIn = !!data.newsletterOptIn;
    ctx.waitUntil(brevoThankSubmitter(email, env, { firstName, resourceName: payload.name, optedIn }).catch(() => {}));
    // Privately remember who submitted (off-repo, in KV) so an admin approval
    // can email them a thank-you. The public repo never stores emails.
    if (env.SUBMITTER_EMAILS) {
      // JSON {email, firstName}; entries written before Dec 2026 are a bare email.
      ctx.waitUntil(env.SUBMITTER_EMAILS.put(envelope.id, JSON.stringify({ email, firstName, optedIn }), { expirationTtl: 120 * 86400 }).catch(() => {}));
    }
  }

  return json({
    success: true,
    pendingId: envelope.id,
    message: "Thank you! Your resource has been submitted for review and will appear on the site once approved."
  }, 201);
}

async function appendSubmission(envelope, env) {
  // Contents-API read-modify-write with SHA-conflict retry
  for (let attempt = 0; attempt < 3; attempt++) {
    const file = await readRepoFile(env, SUBMISSIONS_PATH);
    const submissions = file ? file.json : [];
    if (submissions.some(e => e.id === envelope.id)) {
      return null; // duplicate submission — treat as success
    }
    submissions.push(envelope);
    const res = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${SUBMISSIONS_PATH}`,
      {
        method: "PUT",
        headers: ghHeaders(env),
        body: JSON.stringify({
          message: `New resource submission: ${envelope.payload.name}`,
          content: b64encode(JSON.stringify(submissions, null, 2)),
          sha: file ? file.sha : undefined,
          committer: { name: "TFP Admin API", email: "worker@thefullestproject.org" }
        })
      }
    );
    if (res.ok) return null;
    if (res.status !== 409 && res.status !== 422) {
      return json({ error: "Failed to save submission", detail: await res.text() }, 502);
    }
    // stale SHA — loop and re-read
  }
  return json({ error: "Failed to save submission after retries" }, 502);
}

// ─── Public: newsletter ──────────────────────────────────────────────────────

async function handleNewsletter(request, env, ctx) {
  const formData = await request.formData();
  const email = (formData.get("email") || "").trim();
  if (!email || !email.includes("@")) {
    return json({ error: "A valid email address is required" }, 400);
  }

  if (env.FORMSPREE_NEWSLETTER_ID) {
    const body = new FormData();
    body.append("email", email);
    ctx.waitUntil(fetch(`https://formspree.io/f/${env.FORMSPREE_NEWSLETTER_ID}`, {
      method: "POST", body, headers: { Accept: "application/json" }
    }).catch(() => {}));
  }

  if (brevoConfigured(env)) {
    try {
      await brevoDoubleOptIn(email, "newsletter-form", env);
    } catch (err) {
      // Formspree still captured the signup; report success to the visitor
      console.log("Brevo DOI failed:", err.message);
    }
  }

  return json({
    success: true,
    message: "Almost there — check your inbox for a confirmation email."
  });
}

// ─── Admin: pending queue ────────────────────────────────────────────────────

async function handlePending(env, opts = {}) {
  const items = [];
  const counts = {};

  const dir = await listRepoDir(env, SCRAPED_DIR);
  const batchFiles = dir.filter(f => f.name.endsWith(".json"));
  for (const f of batchFiles) {
    const file = await readRepoFile(env, f.path);
    if (!file) continue;
    for (const envls of file.json) {
      items.push({ ...envls, file: f.path });
    }
  }

  const submissions = await readRepoFile(env, SUBMISSIONS_PATH);
  if (submissions) {
    for (const envls of submissions.json) {
      items.push({ ...envls, file: SUBMISSIONS_PATH });
    }
  }

  for (const item of items) {
    counts[item.type] = (counts[item.type] || 0) + 1;
  }

  // Admin portal only: attach the submitter's email from the private KV store
  // so reviewers can see who sent it. Never written to the repo.
  if (opts.withSubmitters && env.SUBMITTER_EMAILS) {
    await Promise.all(items.filter(i => i.type === "submission").map(async item => {
      try {
        const stored = await env.SUBMITTER_EMAILS.get(item.id);
        if (!stored) return;
        let email = stored, firstName = "", optedIn = false;
        if (stored.startsWith("{")) ({ email = "", firstName = "", optedIn = false } = JSON.parse(stored));
        if (email) item.submitter = { email, firstName, optedIn: !!optedIn };
      } catch (_) { /* leave it off */ }
    }));
  }

  return json({ items, counts });
}

// ─── Admin: approve ──────────────────────────────────────────────────────────

async function handleApprove(body, env, auth, ctx) {
  const selection = await resolveSelection(body, env);
  if (selection.error) return selection.error;
  const { byFile, overrides, newsletterFlags } = selection;

  const approved = [], failed = [];
  const approvedSubmissions = []; // {id, name} of approved user submissions — for the thank-you email
  const paragraphCache = new Map(); // id -> generated paragraph (survives commit retries)
  const result = await commitWithRetry(env, async () => {
    approved.length = 0; failed.length = 0; approvedSubmissions.length = 0;
    const changes = new Map(); // repo path -> content string | null (delete)
    const liveCache = new Map();

    const readLive = async (path, fallback) => {
      if (!liveCache.has(path)) {
        const file = await readRepoFile(env, path);
        liveCache.set(path, file ? file.json : fallback);
      }
      return liveCache.get(path);
    };

    const today = new Date().toISOString().split("T")[0];
    const approvedSpotlights = [];

    for (const [pendingPath, wanted] of byFile.entries()) {
      const pendingFile = await readRepoFile(env, pendingPath);
      const envelopes = pendingFile ? pendingFile.json : [];
      const remaining = [];

      for (const envl of envelopes) {
        if (!wanted.has(envl.id)) { remaining.push(envl); continue; }
        wanted.delete(envl.id);
        const payload = overrides.get(envl.id) || envl.payload;

        try {
          if (envl.type === "resource" || envl.type === "submission") {
            const target = envl.targetFile || resourceTargetFile(payload.location);
            const live = await readLive(target, []);
            if (live.some(r => r.name === payload.name && r.location === payload.location)) {
              failed.push({ id: envl.id, reason: "already-live" });
            } else {
              delete payload.submitterEmail; // defense in depth — repo is public
              live.push({ ...payload, dateAdded: today, origin: stripTimestamps(envl.origin) });
              changes.set(target, pretty(live));
              approved.push(envl.id);
              if (envl.type === "submission") approvedSubmissions.push({ id: envl.id, name: payload.name, category: (payload.category || [])[0] || "" });

              // Flagged for the newsletter: copy into the drafts store with an
              // AI-drafted (or template) starter paragraph, same atomic commit.
              if (newsletterFlags && newsletterFlags.has(envl.id)) {
                const drafts = await readLive(NEWSLETTER_DRAFTS_PATH, []);
                if (!drafts.some(d => d.sourceId === envl.id)) {
                  if (!paragraphCache.has(envl.id)) {
                    paragraphCache.set(envl.id, await generateParagraph(payload, env));
                  }
                  drafts.push({
                    id: `nld-${today.replace(/-/g, "")}-${envl.id.slice(-8)}`,
                    sourceId: envl.id,
                    type: envl.type,
                    flaggedAt: new Date().toISOString(),
                    payload: { name: payload.name, category: payload.category,
                               location: payload.location, website: payload.website || "",
                               description: payload.description || "" },
                    paragraph: paragraphCache.get(envl.id)
                  });
                  changes.set(NEWSLETTER_DRAFTS_PATH, pretty(drafts));
                }
              }
            }
          } else if (envl.type === "story") {
            const stories = await readLive(STORIES_PATH, []);
            stories.unshift({ ...payload, addedDate: today });
            stories.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
            liveCache.set(STORIES_PATH, stories.slice(0, MAX_STORIES));
            changes.set(STORIES_PATH, pretty(liveCache.get(STORIES_PATH)));
            approved.push(envl.id);
          } else if (envl.type === "spotlight") {
            const spotlights = await readLive(SPOTLIGHTS_PATH, []);
            spotlights.unshift({ ...payload, approvedAt: today });
            approvedSpotlights.push(payload.name);
            spotlights.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
            changes.set(SPOTLIGHTS_PATH, pretty(spotlights));
            approved.push(envl.id);
          } else if (envl.type === "blog") {
            const mdPath = `src/blog/${payload.slug}.md`;
            const exists = await readRepoFile(env, mdPath);
            if (exists) {
              failed.push({ id: envl.id, reason: "slug-exists" });
            } else {
              changes.set(mdPath, renderBlogMarkdown(payload, today));
              approved.push(envl.id);
            }
          } else {
            failed.push({ id: envl.id, reason: `unknown type: ${envl.type}` });
          }
        } catch (err) {
          failed.push({ id: envl.id, reason: err.message });
          remaining.push(envl);
        }
      }

      for (const id of wanted) failed.push({ id, reason: "already-resolved" });
      writePendingChange(changes, pendingPath, remaining);
    }

    // Featured rotation: exactly one featured spotlight — the newest approved
    if (approvedSpotlights.length > 0 && liveCache.has(SPOTLIGHTS_PATH)) {
      const spotlights = liveCache.get(SPOTLIGHTS_PATH);
      let crowned = false;
      for (const s of spotlights) {
        if (!crowned && approvedSpotlights.includes(s.name)) {
          s.featured = true;
          crowned = true;
        } else {
          s.featured = false;
        }
      }
      changes.set(SPOTLIGHTS_PATH, pretty(spotlights));
    }

    return changes;
  }, () => `Approve ${approved.length} item(s) via admin portal (by ${auth.actor})`);

  if (result.error) return result.error;

  // Thank submitters whose items are now live (best-effort, off the response path)
  if (ctx && env.SUBMITTER_EMAILS && approvedSubmissions.length) {
    ctx.waitUntil(notifyApprovedSubmitters(approvedSubmissions, env));
  }

  return json({ approved, failed, commitSha: result.sha });
}

// ─── Admin: reject ───────────────────────────────────────────────────────────

async function handleReject(body, env, auth, ctx) {
  const selection = await resolveSelection(body, env);
  // Optional per-item email to the submitter: items[i].notify + items[i].reason.
  const declineNotes = new Map();
  for (const it of Array.isArray(body.items) ? body.items : []) {
    if (it && it.id && it.notify === true) {
      declineNotes.set(it.id, String(it.reason || "").trim().slice(0, 800));
    }
  }
  const rejectedSubmissions = [];
  if (selection.error) return selection.error;
  const { byFile } = selection;
  const block = body.block !== false; // default: blocklist scraped items

  const rejected = [], blocked = [], failed = [];
  const result = await commitWithRetry(env, async () => {
    rejected.length = 0; blocked.length = 0; failed.length = 0; rejectedSubmissions.length = 0;
    const changes = new Map();

    const blocklistFile = await readRepoFile(env, BLOCKLIST_PATH);
    const blocklist = blocklistFile ? blocklistFile.json : { urls: [], names: [] };
    let blocklistChanged = false;

    for (const [pendingPath, wanted] of byFile.entries()) {
      const pendingFile = await readRepoFile(env, pendingPath);
      const envelopes = pendingFile ? pendingFile.json : [];
      const remaining = [];

      for (const envl of envelopes) {
        if (!wanted.has(envl.id)) { remaining.push(envl); continue; }
        wanted.delete(envl.id);
        rejected.push(envl.id);
        if (envl.type === "submission") {
          const p = envl.payload || {};
          rejectedSubmissions.push({ id: envl.id, name: p.name || "", reason: declineNotes.get(envl.id), notify: declineNotes.has(envl.id) });
        }

        if (block && envl.origin?.type === "scraper") {
          const p = envl.payload || {};
          const url = p.website || p.sourceUrl || p.url || "";
          const name = p.name || p.title || "";
          if (url && !blocklist.urls.includes(url)) {
            blocklist.urls.push(url); blocklistChanged = true;
          }
          if (name && !blocklist.names.includes(name)) {
            blocklist.names.push(name); blocklistChanged = true;
          }
          if (name) blocked.push(name);
        }
      }

      for (const id of wanted) failed.push({ id, reason: "already-resolved" });
      writePendingChange(changes, pendingPath, remaining);
    }

    if (blocklistChanged) changes.set(BLOCKLIST_PATH, pretty(blocklist));
    return changes;
  }, () => `Reject ${rejected.length} item(s) via admin portal (by ${auth.actor})`);

  if (result.error) return result.error;

  // Email submitters who were asked to be told (best-effort, off the response
  // path). Every rejected submission's stored email is deleted either way.
  let emailed = 0;
  if (env.SUBMITTER_EMAILS && rejectedSubmissions.length) {
    emailed = rejectedSubmissions.filter(r => r.notify).length;
    const work = notifyDeclinedSubmitters(rejectedSubmissions, env);
    if (ctx) ctx.waitUntil(work); else await work;
  }
  return json({ rejected, blocked, failed, emailRequested: emailed, emailTemplateSet: !!env.BREVO_DECLINED_TEMPLATE_ID, commitSha: result.sha });
}

// ─── Admin: bulk import ──────────────────────────────────────────────────────

async function handleBulkImport(body, env, auth) {
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0) {
    return json({ error: "items array is required" }, 400);
  }
  if (items.length > 200) {
    return json({ error: "Maximum 200 items per import — split the file" }, 400);
  }

  const detail = (body.detail || "admin-portal").slice(0, 100);
  const today = new Date().toISOString().split("T")[0];
  const errors = [];
  const envelopes = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item.name?.trim() || !item.location?.trim() || !item.category || !item.description?.trim()) {
      errors.push({ row: i + 1, reason: "name, location, category, and description are required" });
      continue;
    }
    const payload = {
      name: item.name.trim().slice(0, 200),
      category: Array.isArray(item.category) ? item.category : [String(item.category).trim()],
      location: item.location.trim(),
      area: (item.area || "").trim(),
      description: item.description.trim(),
      phone: (item.phone || "").trim(),
      website: (item.website || "").trim(),
      address: (item.address || "").trim(),
      ageRange: (item.ageRange || "").trim(),
      disabilityTypes: Array.isArray(item.disabilityTypes) ? item.disabilityTypes : [],
      cost: (item.cost || "").trim(),
      tags: Array.isArray(item.tags) ? item.tags : [],
      source: (item.website || "").trim() || `bulk-import:${detail}`,
      lastScraped: today
    };
    envelopes.push({
      id: await pendingId("sub", `bulk|${payload.name}|${payload.location}|${i}`),
      type: "submission",
      status: "pending",
      origin: { type: "bulk-import", detail, submittedAt: new Date().toISOString() },
      targetFile: resourceTargetFile(payload.location),
      payload
    });
  }

  if (envelopes.length === 0) {
    return json({ accepted: 0, errors }, 400);
  }

  if (body.publish === true) {
    // Direct publish: append straight to live target files in one commit
    const published = [];
    const result = await commitWithRetry(env, async () => {
      published.length = 0;
      const changes = new Map();
      const liveCache = new Map();
      for (const envl of envelopes) {
        const target = envl.targetFile;
        if (!liveCache.has(target)) {
          const file = await readRepoFile(env, target);
          liveCache.set(target, file ? file.json : []);
        }
        const live = liveCache.get(target);
        if (live.some(r => r.name === envl.payload.name && r.location === envl.payload.location)) {
          errors.push({ row: envl.payload.name, reason: "already-live" });
          continue;
        }
        live.push({ ...envl.payload, dateAdded: new Date().toISOString().split("T")[0], origin: stripTimestamps(envl.origin) });
        changes.set(target, pretty(live));
        published.push(envl.payload.name);
      }
      return changes;
    }, () => `Bulk import: publish ${published.length} resource(s) via admin portal (by ${auth.actor})`);
    if (result.error) return result.error;
    return json({ published: published.length, errors, commitSha: result.sha });
  }

  // Default: queue for review like any other submission
  for (const envl of envelopes) {
    const err = await appendSubmission(envl, env);
    if (err) return err;
  }
  return json({ queued: envelopes.map(e => e.id), accepted: envelopes.length, errors });
}

// ─── Admin: Brevo contacts proxy ─────────────────────────────────────────────

async function handleEmails(url, env) {
  if (!brevoConfigured(env)) {
    return json({ total: 0, contacts: [], note: "Brevo is not configured yet" });
  }
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10), 500);
  const offset = parseInt(url.searchParams.get("offset") || "0", 10);

  const res = await fetch(
    `https://api.brevo.com/v3/contacts?limit=${limit}&offset=${offset}&sort=desc`,
    { headers: { "api-key": env.BREVO_API_KEY, Accept: "application/json" } }
  );
  if (!res.ok) {
    return json({ error: "Brevo request failed", detail: await res.text() }, 502);
  }
  const data = await res.json();
  const listId = parseInt(env.BREVO_LIST_ID || "0", 10);
  const contacts = (data.contacts || []).map(c => ({
    email: c.email,
    dateAdded: c.attributes?.DATE_ADDED || (c.createdAt || "").split("T")[0],
    source: c.attributes?.SOURCE || "",
    optIn: c.emailBlacklisted ? "unsubscribed"
      : (c.listIds || []).includes(listId) ? "confirmed"
      : c.attributes?.OPT_IN_STATUS || "unknown"
  }));
  return json({ total: data.count || contacts.length, contacts });
}

// ─── Admin: newsletter drafts ────────────────────────────────────────────────

async function handleNewsletterDraftsGet(env) {
  const file = await readRepoFile(env, NEWSLETTER_DRAFTS_PATH);
  return json({ drafts: file ? file.json : [] });
}

/** POST {id, paragraph} updates a draft's paragraph; {id, remove:true} deletes it. */
async function handleNewsletterDraftsPost(body, env, auth) {
  const id = (body.id || "").trim();
  if (!id) return json({ error: "id is required" }, 400);

  let found = false;
  const result = await commitWithRetry(env, async () => {
    const changes = new Map();
    const file = await readRepoFile(env, NEWSLETTER_DRAFTS_PATH);
    const drafts = file ? file.json : [];
    const idx = drafts.findIndex(d => d.id === id);
    found = idx !== -1;
    if (!found) return changes; // empty = nothing to commit

    if (body.remove === true) {
      drafts.splice(idx, 1);
    } else {
      drafts[idx].paragraph = String(body.paragraph || "").slice(0, 4000);
      drafts[idx].editedAt = new Date().toISOString();
    }
    changes.set(NEWSLETTER_DRAFTS_PATH, pretty(drafts));
    return changes;
  }, () => `${body.remove ? "Remove" : "Edit"} newsletter draft via admin portal (by ${auth.actor})`);

  if (result.error) return result.error;
  if (!found) return json({ error: "Draft not found" }, 404);
  return json({ success: true, commitSha: result.sha });
}

/** Draft a directory description for a resource under review. If the resource
 *  has a website we fetch it and mine its own meta/JSON-LD description for
 *  factual grounding, then have Claude Haiku write 1-2 plain sentences. The
 *  prompt forbids inventing specifics not present in the source material. */
async function handleDraftDescription(body, env) {
  const name = (body.name || "").trim();
  if (!name) return json({ error: "name is required" }, 400);
  const category = Array.isArray(body.category) ? body.category.join(", ") : (body.category || "");
  const location = (body.location || "").trim();
  const area = (body.area || "").trim();
  const website = (body.website || "").trim();

  const siteDescription = await fetchSiteDescription(website);

  if (!env.ANTHROPIC_API_KEY) {
    return json({ description: "", note: "AI drafting needs the ANTHROPIC_API_KEY worker secret." }, 200);
  }

  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 200,
        messages: [{
          role: "user",
          content: `Write a 1-2 sentence directory description of this resource for caregivers of individuals with disabilities. Plain language, factual, no marketing fluff. CRITICAL: only state things supported by the information below — do not invent services, specialties, or claims. If the information is thin, keep it short and general rather than making things up.\n\nName: ${name}\nCategory: ${category}\nLocation: ${[area, location].filter(Boolean).join(", ")}\nWebsite: ${website || "(none)"}\nThe organization's own description: ${siteDescription ? siteDescription.slice(0, 1000) : "(not available)"}`
        }]
      })
    });
    if (!res.ok) return json({ error: `AI request failed (${res.status})` }, 502);
    const data = await res.json();
    const text = (data.content && data.content[0] && data.content[0].text || "").trim();
    return json({ description: text, grounded: Boolean(siteDescription) });
  } catch (err) {
    return json({ error: "AI request failed: " + err.message }, 502);
  }
}

/** Free grounding pass for description drafting: fetch the org's site and
 *  mine its own og:/meta/JSON-LD description. Returns "" on any failure. */
async function fetchSiteDescription(website) {
  if (!/^https?:\/\//.test(website || "")) return "";
  try {
    const res = await fetch(website, {
      headers: { "User-Agent": "TheFullestProjectBot/1.0 (+https://thefullestproject.org/about/)" },
      signal: AbortSignal.timeout(10000)
    });
    const html = (await res.text()).slice(0, 400000);
    const og = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i)
      || html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    if (og) return og[1];
    for (const block of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const data = JSON.parse(block[1]);
        const nodes = Array.isArray(data) ? data : (data["@graph"] || [data]);
        const hit = nodes.find(n => n && n.description);
        if (hit) return String(hit.description);
      } catch { /* keep looking */ }
    }
  } catch { /* site unreachable/bot-walled — caller drafts from fields alone */ }
  return "";
}

/** Starter paragraph for a newsletter-flagged resource: what it is, when to use
 *  it, why it's interesting. Claude Haiku when ANTHROPIC_API_KEY is set; a
 *  serviceable template otherwise. Never throws. */
async function generateParagraph(payload, env) {
  const template = () => {
    const cat = (Array.isArray(payload.category) && payload.category[0]) || "disability services";
    const where = !payload.location || payload.location === "National" ? "nationwide" : `in ${payload.location}`;
    const desc = payload.description ? ` ${payload.description}` : "";
    return `${payload.name} offers ${cat.replace(/-/g, " ")} ${where}.${desc} Learn more at ${payload.website || "their website"}.`;
  };

  if (!env.ANTHROPIC_API_KEY) return template();
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 250,
        messages: [{
          role: "user",
          content: `Write a warm, plain-language 2-3 sentence newsletter blurb for caregivers of individuals with disabilities about this resource. Cover: what it is, when a family might use it, and why it's worth knowing about. No headings, no markdown, no salesy tone.\n\nName: ${payload.name}\nCategory: ${(payload.category || []).join(", ")}\nLocation: ${payload.location || ""}\nDescription: ${payload.description || "(none provided)"}\nWebsite: ${payload.website || "(none)"}`
        }]
      })
    });
    if (!res.ok) return template();
    const data = await res.json();
    const text = data.content && data.content[0] && data.content[0].text;
    return (text || "").trim() || template();
  } catch {
    return template();
  }
}

// ─── Brevo helpers ───────────────────────────────────────────────────────────

function brevoConfigured(env) {
  return Boolean(env.BREVO_API_KEY && env.BREVO_LIST_ID);
}

function brevoHeaders(env) {
  return {
    "api-key": env.BREVO_API_KEY,
    "Content-Type": "application/json",
    Accept: "application/json"
  };
}

async function brevoContactExists(email, env) {
  const res = await fetch(
    `https://api.brevo.com/v3/contacts/${encodeURIComponent(email)}`,
    { headers: brevoHeaders(env) }
  );
  return res.status === 200;
}

/** Thank-you for resource submitters: transactional email sent for every
 *  submission that leaves an email, personalised with FIRSTNAME and
 *  RESOURCE_NAME params (template copy: email-templates/brevo-submission-
 *  thank-you.html). A contact new to us is stored as transactional_only, so
 *  this never adds anyone to the list; list membership needs the double opt-in. */
async function brevoThankSubmitter(email, env, details = {}) {
  if (!brevoConfigured(env) || !env.BREVO_THANKYOU_TEMPLATE_ID) return;

  if (!(await brevoContactExists(email, env))) {
    const today = new Date().toISOString().split("T")[0];
    await fetch("https://api.brevo.com/v3/contacts", {
      method: "POST",
      headers: brevoHeaders(env),
      body: JSON.stringify({
        email,
        attributes: { SOURCE: "resource-submission", DATE_ADDED: today, OPT_IN_STATUS: "transactional_only" },
        updateEnabled: true
      })
    });
  }
  const params = {};
  if (details.firstName) params.FIRSTNAME = details.firstName;
  if (details.resourceName) params.RESOURCE_NAME = details.resourceName;
  params.OPTED_IN = details.optedIn ? "yes" : "no";
  await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: brevoHeaders(env),
    body: JSON.stringify({
      to: [{ email }],
      templateId: parseInt(env.BREVO_THANKYOU_TEMPLATE_ID, 10),
      ...(Object.keys(params).length ? { params } : {})
    })
  });
}

/** After an admin approves submissions, email each submitter a thank-you letting
 *  them know their resource is now live. Looks up the address in the private
 *  SUBMITTER_EMAILS KV map (populated at submit time), sends via a Brevo
 *  transactional template, then clears the mapping. No-ops if KV, Brevo, or the
 *  template id is unset. */
async function notifyApprovedSubmitters(items, env) {
  for (const it of items) {
    try {
      const stored = await env.SUBMITTER_EMAILS.get(it.id);
      if (!stored) continue;
      let email = stored, firstName = "", optedIn = false;
      if (stored.startsWith("{")) {
        try { ({ email = "", firstName = "", optedIn = false } = JSON.parse(stored)); } catch (_) { continue; }
      }
      if (!email) continue;
      await brevoApprovalThankYou(email, {
        resourceName: it.name,
        firstName,
        optedIn,
        url: resourceUrl(it.category, it.name)
      }, env);
      await env.SUBMITTER_EMAILS.delete(it.id);
    } catch (err) {
      console.log("approval email failed for", it.id, err.message);
    }
  }
}

/** Where an approved resource can be seen: its category page, searched for its
 *  name (categoryFilter.js reads ?q=). The directory hub if there's no category. */
function resourceUrl(category, name) {
  const base = "https://thefullestproject.org/resources/";
  const slug = /^[a-z0-9-]+$/.test(category || "") ? category : "";
  if (!slug) return base;
  return `${base}${slug}/` + (name ? `?q=${encodeURIComponent(name)}` : "");
}

/** After an admin rejects website submissions: for those marked notify, email
 *  the submitter a kind "we couldn't add it" note with the admin's reason
 *  (template copy: email-templates/brevo-resource-declined.html). The stored
 *  address is deleted for every rejected submission, emailed or not. */
async function notifyDeclinedSubmitters(items, env) {
  for (const it of items) {
    try {
      const stored = await env.SUBMITTER_EMAILS.get(it.id);
      if (!stored) continue;
      if (it.notify && brevoConfigured(env) && env.BREVO_DECLINED_TEMPLATE_ID) {
        let email = stored, firstName = "", optedIn = false;
        if (stored.startsWith("{")) {
          try { ({ email = "", firstName = "", optedIn = false } = JSON.parse(stored)); } catch (_) { email = ""; }
        }
        if (email) {
          const params = { RESOURCE_NAME: it.name || "your resource", OPTED_IN: optedIn ? "yes" : "no" };
          if (it.reason) params.REASON = it.reason;
          if (firstName) params.FIRSTNAME = firstName;
          const res = await fetch("https://api.brevo.com/v3/smtp/email", {
            method: "POST",
            headers: brevoHeaders(env),
            body: JSON.stringify({ to: [{ email }], templateId: parseInt(env.BREVO_DECLINED_TEMPLATE_ID, 10), params })
          });
          if (!res.ok) console.log("decline email failed for", it.id, res.status);
        }
      }
      await env.SUBMITTER_EMAILS.delete(it.id);
    } catch (err) {
      console.log("decline email failed for", it.id, err.message);
    }
  }
}

/** "Your resource is now live" email (template copy: email-templates/
 *  brevo-resource-live.html). Params: RESOURCE_NAME, FIRSTNAME, RESOURCE_URL. */
async function brevoApprovalThankYou(email, details, env) {
  if (!brevoConfigured(env) || !env.BREVO_APPROVED_TEMPLATE_ID) return;
  const params = {
    RESOURCE_NAME: details.resourceName || "your resource",
    RESOURCE_URL: details.url || "https://thefullestproject.org/resources/",
    OPTED_IN: details.optedIn ? "yes" : "no"
  };
  if (details.firstName) params.FIRSTNAME = details.firstName;
  await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: brevoHeaders(env),
    body: JSON.stringify({
      to: [{ email }],
      templateId: parseInt(env.BREVO_APPROVED_TEMPLATE_ID, 10),
      params
    })
  });
}

/** Newsletter signups: Brevo-native double-opt-in. The contact is only added
 *  to the list when they click the confirmation link Brevo sends. */
async function brevoDoubleOptIn(email, source, env) {
  if (!env.BREVO_DOI_TEMPLATE_ID) return;
  const today = new Date().toISOString().split("T")[0];
  const res = await fetch("https://api.brevo.com/v3/contacts/doubleOptinConfirmation", {
    method: "POST",
    headers: brevoHeaders(env),
    body: JSON.stringify({
      email,
      includeListIds: [parseInt(env.BREVO_LIST_ID, 10)],
      templateId: parseInt(env.BREVO_DOI_TEMPLATE_ID, 10),
      redirectionUrl: "https://thefullestproject.org/subscribed/",
      attributes: { SOURCE: source, DATE_ADDED: today, OPT_IN_STATUS: "pending_doi" }
    })
  });
  if (!res.ok && res.status !== 204) {
    throw new Error(`Brevo DOI ${res.status}: ${await res.text()}`);
  }
}

// ─── Selection (shared by approve/reject) ────────────────────────────────────

/** Normalize {items:[{id, file, payload?, newsletterFlag?}]} or {all:true, type?}
 *  into a Map<pendingFilePath, Set<id>> plus per-id payload overrides and the
 *  set of ids flagged for the newsletter. */
async function resolveSelection(body, env) {
  const byFile = new Map();
  const overrides = new Map();
  const newsletterFlags = new Set();

  if (body.all === true) {
    const pendingRes = await handlePending(env);
    const { items } = await pendingRes.json();
    for (const item of items) {
      if (body.type && item.type !== body.type) continue;
      if (!byFile.has(item.file)) byFile.set(item.file, new Set());
      byFile.get(item.file).add(item.id);
    }
  } else {
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) {
      return { error: json({ error: "items array (or all:true) is required" }, 400) };
    }
    for (const item of items) {
      if (!item.id || !item.file || !item.file.startsWith("pending/")) {
        return { error: json({ error: `Each item needs id and a pending/ file path` }, 400) };
      }
      if (!byFile.has(item.file)) byFile.set(item.file, new Set());
      byFile.get(item.file).add(item.id);
      if (item.payload && typeof item.payload === "object") {
        overrides.set(item.id, item.payload);
      }
      if (item.newsletterFlag === true) {
        newsletterFlags.add(item.id);
      }
    }
  }

  if (byFile.size === 0) {
    return { error: json({ error: "Nothing selected" }, 400) };
  }
  return { byFile, overrides, newsletterFlags };
}

function writePendingChange(changes, pendingPath, remaining) {
  if (remaining.length === 0 && pendingPath !== SUBMISSIONS_PATH) {
    changes.set(pendingPath, null); // delete emptied scraped batch file
  } else {
    changes.set(pendingPath, pretty(remaining));
  }
}

function stripTimestamps(origin) {
  return { type: origin?.type || "unknown", detail: origin?.detail || "" };
}

// ─── Inline page editing ─────────────────────────────────────────────────────

const EDIT_SESSION_TTL = 7200;         // 2 hours
const MAX_INLINE_CHANGES = 25;
const INLINE_FLOOD_WINDOW_MS = 30_000; // one publish per half-minute
let inlineFlagCache = { at: 0, value: null };

/**
 * The feature flag lives in the repo (src/_data/site.json) so one edit turns
 * off BOTH halves: Eleventy stops copying the editor into _site, and this API
 * stops answering. Cached briefly because it costs a GitHub read.
 */
async function inlineEditEnabled(env) {
  const now = Date.now();
  if (inlineFlagCache.value !== null && now - inlineFlagCache.at < 60_000) {
    return inlineFlagCache.value;
  }
  let value = false;
  try {
    const file = await readRepoFile(env, "src/_data/site.json");
    value = !!(file && file.json && file.json.inlineEditor && file.json.inlineEditor.enabled === true);
  } catch {
    value = false; // fail closed
  }
  inlineFlagCache = { at: now, value };
  return value;
}

function editSecret(env) {
  const secret = env.EDIT_SESSION_SECRET;
  if (typeof secret !== "string" || secret.length < 32) return null;
  return secret;
}

function b64urlEncode(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
}

/**
 * Mint a capability token. Its entire vocabulary is "replace text at an
 * allow-listed field on one of three pages, for the next two hours" — it grants
 * nothing on GitHub. Revoke every outstanding session by rotating
 * EDIT_SESSION_SECRET in the Cloudflare dashboard; no deploy needed.
 */
async function mintEditSession(env, actor) {
  const secret = editSecret(env);
  if (!secret) return null;
  const iat = Math.floor(Date.now() / 1000);
  const payload = { v: 1, sub: actor, iat, exp: iat + EDIT_SESSION_TTL };
  const encoded = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(encoded));
  return { token: `tfpe_${encoded}.${b64urlEncode(new Uint8Array(sig))}`, expiresAt: payload.exp };
}

async function requireEditSession(request, env) {
  const secret = editSecret(env);
  if (!secret) return { error: 500, message: "Editing is not configured" };

  const raw = request.headers.get("X-Edit-Session") || "";
  if (!raw.startsWith("tfpe_")) return { error: 401, message: "Sign in to edit pages" };

  const [encoded, sig] = raw.slice(5).split(".");
  if (!encoded || !sig) return { error: 401, message: "Sign in to edit pages" };

  let valid = false;
  try {
    // Verify over the ENCODED payload, so there is no canonicalisation
    // ambiguity, and via subtle.verify rather than comparing base64 strings.
    valid = await crypto.subtle.verify(
      "HMAC", await hmacKey(secret), b64urlDecode(sig), new TextEncoder().encode(encoded)
    );
  } catch {
    valid = false;
  }
  if (!valid) return { error: 401, message: "Your editing session has expired — sign in again" };

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(encoded)));
  } catch {
    return { error: 401, message: "Your editing session has expired — sign in again" };
  }
  if (!payload || payload.v !== 1 || typeof payload.exp !== "number") {
    return { error: 401, message: "Your editing session has expired — sign in again" };
  }
  if (payload.exp < Math.floor(Date.now() / 1000)) {
    return { error: 401, message: "Your editing session has expired — sign in again" };
  }
  return { ok: true, actor: payload.sub || "unknown" };
}

async function handleEditSession(env, auth) {
  // An X-Admin-Key caller is not a named human, and every inline edit is
  // attributed by name in its commit message.
  if (auth.actor === "admin-key") {
    return json({ error: "Sign in with GitHub to edit pages." }, 403);
  }
  const minted = await mintEditSession(env, auth.actor);
  if (!minted) return json({ error: "Editing is not configured" }, 500);

  return json({
    session: minted.token,
    expiresAt: minted.expiresAt,
    actor: auth.actor,
    pages: { "/": "homepage", "/about/": "about", "/get-involved/": "getInvolved" }
  });
}

/**
 * The model. Every editable value the client is allowed to touch, read from
 * HEAD by the worker's own token — the browser never talks to api.github.com.
 * Because the client makes editable only what this enumerates, the client and
 * server allow-lists cannot drift: there is only one.
 */
async function handleInlinePage(url, env) {
  const page = url.searchParams.get("page") || "";
  const file = EDITABLE_PAGES[page];
  if (!file) return json({ error: "Unknown page" }, 400);

  const refRes = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}/git/ref/heads/main`,
    { headers: ghHeaders(env) }
  );
  if (!refRes.ok) return json({ error: "Failed to read branch ref" }, 502);
  const headSha = (await refRes.json()).object.sha;

  const doc = await readRepoFile(env, file, headSha);
  if (!doc) return json({ error: "Page data not found" }, 404);

  const blocks = doc.json.blocks || [];
  return json({
    page,
    headSha,
    cmsEntry: CMS_ENTRY[page],
    fields: enumerateFields(blocks),
    blocks: blocks.map((b, i) => ({
      index: i, id: b.id || "", type: b.type,
      label: blockLabel(b, i), visible: b.visible !== false
    }))
  });
}

/**
 * Apply a batch of text changes as ONE commit.
 *
 * The client never sends a document — only a list of leaves with the value each
 * one is expected to currently hold. Every leaf is re-verified against a fresh
 * read pinned to the head being committed on, so a concurrent Decap edit to a
 * different field merges invisibly, while a concurrent edit to the SAME field
 * is reported honestly instead of clobbered.
 */
async function handleInlineSave(body, env, sess) {
  const file = EDITABLE_PAGES[body && body.page];
  if (!file) return json({ error: "Unknown page" }, 400);

  const requested = Array.isArray(body.changes) ? body.changes : null;
  if (!requested || requested.length === 0) {
    return json({ error: "No changes supplied" }, 400);
  }
  if (requested.length > MAX_INLINE_CHANGES) {
    return json({ error: `Too many changes at once (max ${MAX_INLINE_CHANGES})` }, 400);
  }
  for (const c of requested) {
    if (!Number.isInteger(c.blockIndex) || c.blockIndex < 0 || c.blockIndex >= 200) {
      return json({ error: "Bad section reference" }, 400);
    }
    if (c.blockId && (typeof c.blockId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(c.blockId))) {
      return json({ error: "Bad section reference" }, 400);
    }
    if (typeof c.field !== "string" || typeof c.value !== "string" || typeof c.expected !== "string") {
      return json({ error: "Bad change" }, 400);
    }
  }

  // Flood guard: one inline publish per 30s, so a burst cannot pile up in the
  // Pages deploy queue that the weekly scrape shares.
  const recent = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}/commits?sha=main&per_page=1`,
    { headers: ghHeaders(env) }
  );
  if (recent.ok) {
    const [top] = await recent.json();
    const when = top && top.commit && top.commit.committer && Date.parse(top.commit.committer.date);
    if (top && /^Inline edit:/.test(top.commit.message || "") && when && Date.now() - when < INLINE_FLOOD_WINDOW_MS) {
      const wait = Math.ceil((INLINE_FLOOD_WINDOW_MS - (Date.now() - when)) / 1000);
      return json({ error: "Just a moment — the last change is still publishing.", retryAfterSeconds: wait }, 429);
    }
  }

  let applied = [];
  let conflicts = [];

  const result = await commitWithRetry(env, async (headSha) => {
    applied = [];
    conflicts = [];
    const changes = new Map();

    const current = await readRepoFile(env, file, headSha);
    if (!current) return changes;
    const doc = current.json;

    for (const c of requested) {
      const block = (doc.blocks || [])[c.blockIndex];
      if (!block) { conflicts.push({ ...c, reason: "section-moved" }); continue; }
      if (c.blockId && block.id && block.id !== c.blockId) {
        conflicts.push({ ...c, reason: "section-moved" }); continue;
      }
      const slot = resolveLeaf(block, block.type, c.field);
      if (slot.error) { conflicts.push({ ...c, reason: slot.error }); continue; }
      if (slot.current !== c.expected) {
        conflicts.push({ ...c, reason: "changed-elsewhere", current: slot.current }); continue;
      }
      const cleaned = cleanValue(c.value, slot.rule.max);
      if (cleaned.error) { conflicts.push({ ...c, reason: cleaned.error }); continue; }

      slot.parent[slot.key] = cleaned.value;
      applied.push({ blockIndex: c.blockIndex, field: c.field });
    }

    if (applied.length === 0) return changes;
    // Trailing newline matters: Decap writes one, and omitting it would produce
    // permanent one-line diff churn against the tool this must coexist with.
    changes.set(file, pretty(doc) + "\n");
    return changes;
  }, () => `Inline edit: ${body.page} — ${applied.map(a => `${a.blockIndex}.${a.field}`).join(", ")} (by ${sess.actor})`);

  if (result.error) return result.error;

  if (applied.length === 0) {
    return json({
      ok: false, commitSha: null, applied: [],
      conflicts: conflicts.map(withReasonText)
    }, 409);
  }
  return json({
    ok: true, commitSha: result.sha, applied,
    conflicts: conflicts.map(withReasonText)
  });
}

function withReasonText(c) {
  return {
    blockIndex: c.blockIndex, blockId: c.blockId || "", field: c.field,
    reason: c.reason, message: REASON_TEXT[c.reason] || "That change could not be saved.",
    ...(c.current !== undefined ? { current: c.current } : {})
  };
}

// ─── Git data API: one atomic commit, conflict-safe ──────────────────────────

/** buildChanges() re-reads every file it touches and returns
 *  Map<path, content|null>. On a concurrent-commit conflict the whole build
 *  is re-run against the new head, so mutations re-apply cleanly. */
async function commitWithRetry(env, buildChanges, message, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    // The ref and base tree are read BEFORE buildChanges so the sha can be
    // passed in and any file read pinned to it. Reading them afterwards left a
    // window where a blob fetched from the cache-backed /contents endpoint
    // belonged to an older commit than base_tree — the resulting commit is a
    // legal fast-forward, so the PATCH succeeds and someone else's edit to a
    // different field in the same file is silently reverted with no 409.
    const refRes = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/git/ref/heads/main`,
      { headers: ghHeaders(env) }
    );
    if (!refRes.ok) {
      return { error: json({ error: "Failed to read branch ref", detail: await refRes.text() }, 502) };
    }
    const headSha = (await refRes.json()).object.sha;

    const commitRes = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/git/commits/${headSha}`,
      { headers: ghHeaders(env) }
    );
    if (!commitRes.ok) {
      return { error: json({ error: "Failed to read head commit" }, 502) };
    }
    const baseTree = (await commitRes.json()).tree.sha;

    const changes = await buildChanges(headSha);
    if (changes.size === 0) {
      return { sha: null }; // nothing to commit (e.g. everything already-resolved)
    }
    if (changes.size > MAX_CHANGED_FILES) {
      return { error: json({ error: `Too many files in one batch (${changes.size} > ${MAX_CHANGED_FILES}) — split the selection` }, 400) };
    }

    const tree = [...changes.entries()].map(([path, content]) =>
      content === null
        ? { path, mode: "100644", type: "blob", sha: null }
        : { path, mode: "100644", type: "blob", content }
    );

    const treeRes = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/git/trees`,
      { method: "POST", headers: ghHeaders(env), body: JSON.stringify({ base_tree: baseTree, tree }) }
    );
    if (!treeRes.ok) {
      return { error: json({ error: "Failed to build git tree", detail: await treeRes.text() }, 502) };
    }
    const newTree = (await treeRes.json()).sha;

    const newCommitRes = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/git/commits`,
      {
        method: "POST", headers: ghHeaders(env),
        body: JSON.stringify({
          message: typeof message === "function" ? message() : message,
          tree: newTree,
          parents: [headSha],
          author: { name: "TFP Admin API", email: "worker@thefullestproject.org" }
        })
      }
    );
    if (!newCommitRes.ok) {
      return { error: json({ error: "Failed to create commit" }, 502) };
    }
    const newSha = (await newCommitRes.json()).sha;

    const patchRes = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/git/refs/heads/main`,
      { method: "PATCH", headers: ghHeaders(env), body: JSON.stringify({ sha: newSha }) }
    );
    if (patchRes.ok) {
      return { sha: newSha };
    }
    if (patchRes.status !== 422 && patchRes.status !== 409) {
      return { error: json({ error: "Failed to update branch", detail: await patchRes.text() }, 502) };
    }
    // Non-fast-forward: someone committed mid-flight. Loop — buildChanges()
    // re-reads everything against the new head and re-applies.
  }
  return { error: json({ error: "Could not commit after retries — the repository is busy, try again" }, 409) };
}

// ─── GitHub content helpers ──────────────────────────────────────────────────

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "tfp-admin-api",
    "Content-Type": "application/json"
  };
}

/**
 * Read a file from the repo. Pass `ref` (a commit sha) to pin the read — the
 * /contents endpoint is cache-backed, and an unpinned read can return a blob
 * from a different commit than the one the tree is built on. Existing callers
 * omit it and are unaffected.
 */
async function readRepoFile(env, path, ref) {
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  const res = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}${query}`,
    { headers: ghHeaders(env) }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub read failed for ${path}: ${res.status}`);
  const data = await res.json();
  const text = b64decode(data.content);
  return { json: JSON.parse(text), sha: data.sha, text };
}

/** The category list AI search may choose from, read from main. */
async function loadSearchCategories(env) {
  const file = await readRepoFile(env, "src/_data/categories.json");
  return file ? file.json : [];
}

async function listRepoDir(env, path) {
  const res = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`,
    { headers: ghHeaders(env) }
  );
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`GitHub list failed for ${path}: ${res.status}`);
  return (await res.json()).map(f => ({ name: f.name, path: f.path }));
}

// ─── Content rendering ───────────────────────────────────────────────────────

/** Canonical blog post generator — ported from scrapers/sources/blog_content.py
 *  create_blog_post(); keep the two in sync if the template changes. */
function renderBlogMarkdown(article, approvedAt) {
  const titleEscaped = article.title.replace(/"/g, '\\"');
  const categorySlug = article.category.toLowerCase().replace(/ /g, "-");
  return `---
layout: layouts/post.njk
title: "${titleEscaped}"
date: ${article.date}
author: "via ${article.source}"
category: "${article.category}"
excerpt: "Curated from ${article.source} — read the original article for the full story."
sourceUrl: "${article.url}"
autoGenerated: true
approvedAt: ${approvedAt}
tags:
  - curated
  - ${categorySlug}
---

*This article was curated from [${article.source}](${article.url}). Visit the original source for the full story.*

## ${article.title}

This article from ${article.source} covers topics relevant to the disability community, including ${article.category.toLowerCase()}. We've highlighted it here because we believe it offers valuable information for caregivers and families.

[Read the full article at ${article.source}](${article.url})

---

*Know of a great article or resource we should feature? [Submit it here](/submit-resource/) or use our [Quick Submit tool](/quick-submit/).*
`;
}

function resourceTargetFile(location) {
  if (!location || location === "National") return "src/_data/resources/national.json";
  // Region names route to their state file (regions live in the `area` field)
  if (location === "Northern Virginia") return "src/_data/resources/states/VA.json";
  if (location === "Portland" || location === "Portland, OR") return "src/_data/resources/states/OR.json";
  const code = STATE_CODES[location];
  return code ? `src/_data/resources/states/${code}.json` : "src/_data/resources/national.json";
}

// ─── Small utilities ─────────────────────────────────────────────────────────

async function pendingId(prefix, keyString) {
  const today = new Date().toISOString().split("T")[0].replace(/-/g, "");
  const hash = Array.from(new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keyString))
  )).map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 8);
  return `${prefix}-${today}-${hash}`;
}

function pretty(obj) {
  return JSON.stringify(obj, null, 2);
}

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function b64decode(b64) {
  const bytes = Uint8Array.from(atob(b64.replace(/\n/g, "")), c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * ALLOWED_ORIGIN may be a comma-separated list (production plus, temporarily, a
 * localhost origin for manual smoke testing). Access-Control-Allow-Origin only
 * accepts ONE value, so echo the caller's origin when it is on the list and
 * fall back to the first entry otherwise.
 */
function cors(env, response, request) {
  const allowed = (env.ALLOWED_ORIGIN || "https://thefullestproject.org")
    .split(",").map(s => s.trim()).filter(Boolean);
  const requested = request && request.headers.get("Origin");
  const origin = requested && allowed.includes(requested) ? requested : allowed[0];

  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Admin-Key, X-Edit-Session");
  return new Response(response.body, { status: response.status, headers });
}

// ─── Editing live resources (C1) ─────────────────────────────────────────────

/**
 * Read one already-published resource so it can be edited.
 *
 * The portal finds candidates through the site's own /search-index.json, which
 * is cheap and cached; only the single file holding the chosen resource is read
 * from GitHub here. Reading all 52 state files to run a search would burn the
 * API rate limit for no benefit.
 *
 * GET /live-resource?file=src/_data/resources/states/VA.json&name=Arc%20of%20NoVA
 */
async function handleLiveResourceGet(url, env) {
  const file = url.searchParams.get("file") || "";
  const name = url.searchParams.get("name") || "";
  if (!isResourceFile(file)) return json({ error: "Unknown resource file" }, 400);
  if (!name) return json({ error: "Missing name" }, 400);

  const repoFile = await readRepoFile(env, file);
  if (!repoFile) return json({ error: "File not found" }, 404);

  const index = repoFile.json.findIndex(r => r.name === name);
  if (index === -1) return json({ error: "Resource not found in that file" }, 404);

  return json({ file, index, resource: repoFile.json[index] });
}

/**
 * Save an edit to a live resource.
 *
 * `originalName` identifies the record, so a rename still finds it. The whole
 * record is replaced with the submitted payload, except dateAdded and origin,
 * which are provenance and are never editable from the portal.
 */
async function handleLiveResourceSave(body, env, auth) {
  const { file, originalName, resource } = body || {};
  if (!isResourceFile(file)) return json({ error: "Unknown resource file" }, 400);
  if (!originalName || !resource || !resource.name) {
    return json({ error: "Missing originalName or resource" }, 400);
  }
  if (!Array.isArray(resource.category) || resource.category.length === 0) {
    return json({ error: "A resource needs at least one category" }, 400);
  }

  let found = false;
  const result = await commitWithRetry(env, async (headSha) => {
    const changes = new Map();
    const repoFile = await readRepoFile(env, file, headSha);
    if (!repoFile) return changes;

    const rows = repoFile.json;
    const index = rows.findIndex(r => r.name === originalName);
    if (index === -1) return changes;

    const previous = rows[index];
    // Provenance is not editable — a reviewer correcting a phone number must
    // not be able to rewrite where the entry came from or when it was added.
    rows[index] = {
      ...resource,
      dateAdded: previous.dateAdded,
      origin: previous.origin
    };
    delete rows[index].submitterEmail; // the repo is public
    found = true;
    changes.set(file, pretty(rows));
    return changes;
  }, `Edit ${originalName} via admin portal (by ${auth.actor})`);

  if (result.error) return result.error;
  if (!found) return json({ error: "Resource not found — it may have been renamed or removed" }, 404);
  return json({ ok: true, name: resource.name });
}

function isResourceFile(file) {
  return typeof file === "string" &&
    /^src\/_data\/resources\/(national\.json|states\/[A-Z]{2}\.json)$/.test(file);
}

// ─── Duplicate detection (C3, C4) ────────────────────────────────────────────

/** Bare domain, so http/https, www and trailing paths all collapse together. */
function domainOf(website) {
  if (!website) return "";
  return String(website)
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split(/[/?#]/)[0]
    .trim();
}

/** Digits only, last 10 — strips +1, spaces, brackets and dashes. */
function phoneKey(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : "";
}

/** Lowercased, punctuation and leading "the" removed, so "The Arc" == "Arc". */
function nameKey(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^the /, "");
}

/** Meaningful words in an organisation name, for similarity comparison. */
const NAME_STOPWORDS = new Set([
  "the", "of", "and", "for", "a", "an", "at", "in", "on", "inc", "llc", "ltd",
  "corp", "co", "dr", "doctor", "mr", "mrs", "ms", "pllc", "pc", "pa", "md"
]);

function nameTokens(name) {
  return new Set(
    nameKey(name).split(" ").filter(w => w && !NAME_STOPWORDS.has(w))
  );
}

/**
 * How much of the shorter name is contained in the longer one, 0–1.
 *
 * Containment rather than overlap, because the common real duplicate is one
 * record being the other plus a suffix: "Special Olympics Rhode Island" and
 * "Special Olympics Rhode Island - Unified & Adaptive Sports".
 */
function nameContainment(a, b) {
  const ta = nameTokens(a), tb = nameTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared++;
  return shared / Math.min(ta.size, tb.size);
}

// Below this, two names that merely share a clinic's contact details are
// different organisations. Tuned against the live directory: at 0.5 every pair
// of doctors at one practice matched, which was 700+ false pairs.
const NAME_MATCH_THRESHOLD = 0.75;

/** A web address without protocol, www, query, anchor or trailing slash. */
function pageKey(website) {
  if (!website) return "";
  return String(website)
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split(/[?#]/)[0]
    .replace(/\/+$/, "")
    .trim();
}

/**
 * Whether two records look like the same organisation, and how sure we are.
 * Returns null when they don't, else { signals, confidence } with confidence
 * "likely" or "possible".
 *
 * A shared website, phone or address is never sufficient on its own — a
 * practice lists each of its clinicians with the same three. The names have to
 * agree too, and a similar name is not enough on its own either.
 *
 * Nicole found the first version flagging pairs such as "Children's National
 * Hospital" / "National Children's Museum" and two Alamo Drafthouse branches.
 * Two rules came from that:
 *   - A near match on the name alone is never reported.
 *   - When each name has words the other lacks ("One Loudoun" / "Woodbridge"),
 *     the records are sibling branches or programmes, not the same entry,
 *     unless they point at exactly the same page.
 */
function duplicateSignals(a, b) {
  const nameA = nameKey(a.name), nameB = nameKey(b.name);
  const identical = Boolean(nameA) && nameA === nameB;
  if (!identical && nameContainment(a.name, b.name) < NAME_MATCH_THRESHOLD) return null;

  const tokensA = nameTokens(a.name), tokensB = nameTokens(b.name);
  const [shorter, longer] = tokensA.size <= tokensB.size ? [tokensA, tokensB] : [tokensB, tokensA];
  const contained = [...shorter].every(w => longer.has(w));

  const domainA = domainOf(a.website), domainB = domainOf(b.website);
  const pageA = pageKey(a.website), pageB = pageKey(b.website);
  const samePage = Boolean(pageA) && pageA === pageB;
  const sameSite = Boolean(domainA) && domainA === domainB;
  const phoneA = phoneKey(a.phone), phoneB = phoneKey(b.phone);
  const samePhone = Boolean(phoneA) && phoneA === phoneB;
  const addrA = nameKey(a.address), addrB = nameKey(b.address);
  const sameAddress = Boolean(addrA) && addrA === addrB;

  const signals = [identical ? "identical name" : "near-identical name"];
  if (samePage) signals.push("same web page");
  else if (sameSite) signals.push("same website");
  if (samePhone) signals.push("same phone");
  if (sameAddress) signals.push("same address");

  const strong = samePage || samePhone || sameAddress;
  if (identical) return { signals, confidence: strong || sameSite ? "likely" : "possible" };
  // Names that differ only by something in brackets, such as an acronym or
  // "(formerly DSUSA)": the same organisation, so any shared detail counts.
  if (sameApartFromBrackets(a.name, b.name)) {
    return strong || sameSite ? { signals, confidence: "likely" } : null;
  }
  // Otherwise the same site alone is not enough: a parent organisation and
  // its own programme pages share one ("Autism Speaks" and its dental toolkit).
  if (!strong || !contained) return null;
  // One name is the other plus extra words. With a one-word name ("The Arc")
  // that also fits every programme of that organisation, so it stays a maybe.
  return { signals, confidence: shorter.size >= 2 ? "likely" : "possible" };
}

function sameApartFromBrackets(a, b) {
  const core = name => nameKey(String(name || "").replace(/\([^)]*\)/g, " "));
  const coreA = core(a);
  return Boolean(coreA) && coreA === core(b);
}

/**
 * GET /duplicates — suspected duplicates across the live directory.
 *
 * Two findings, because they need different handling:
 *   pairs    — records that look like the same organisation listed twice.
 *              Merge one into the other.
 *   clusters — three or more records sharing one website. Usually a practice
 *              or a county listing programmes individually, which may be fine;
 *              reported as ONE row per website rather than every pair, so a
 *              17-listing council site isn't 136 lines of noise.
 *
 * Reads the build-time index at /api/duplicate-index.json rather than the 52
 * resource files: Cloudflare caps a Worker invocation at 50 subrequests, and
 * reading every state file exceeded it as soon as the check went national.
 *
 * Comparison stays within a file (one state, or national) — chapters of
 * national charities legitimately share a name across states.
 */
async function handleDuplicates(url, env) {
  const site = (env.SITE_URL || "https://thefullestproject.org").replace(/\/$/, "");
  const res = await fetch(`${site}/api/duplicate-index.json`, {
    headers: { "User-Agent": "tfp-admin-api" }
  });
  if (!res.ok) {
    return json({ error: "Could not read the resource index", detail: `HTTP ${res.status}` }, 502);
  }
  const all = await res.json();

  const only = url.searchParams.get("file");
  if (only && !isResourceFile(only)) return json({ error: "Unknown resource file" }, 400);

  const byFile = new Map();
  for (const r of all) {
    if (only && r.file !== only) continue;
    if (!byFile.has(r.file)) byFile.set(r.file, []);
    byFile.get(r.file).push(r);
  }

  const pairs = [];
  const clusters = [];

  for (const [file, rows] of byFile) {
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const match = duplicateSignals(rows[i], rows[j]);
        if (match) {
          pairs.push({ file, signals: match.signals, confidence: match.confidence,
            a: slimResource(rows[i]), b: slimResource(rows[j]) });
        }
      }
    }

    const byDomain = new Map();
    for (const r of rows) {
      const d = domainOf(r.website);
      if (!d) continue;
      if (!byDomain.has(d)) byDomain.set(d, []);
      byDomain.get(d).push(r);
    }
    for (const [domain, group] of byDomain) {
      if (group.length >= 3) {
        clusters.push({ file, domain, count: group.length, resources: group.map(slimResource) });
      }
    }
  }

  const keptKeys = env.CHANGE_REQUESTS ? await listCrReplyKeys(env, DUP_KEPT_PREFIX) : [];
  const keptBoth = new Set(keptKeys);
  const kept = [];
  for (const key of keptKeys) {
    const raw = await env.CHANGE_REQUESTS.get(key);
    if (raw) kept.push({ key, ...JSON.parse(raw) });
  }
  kept.sort((x, y) => String(y.keptAt).localeCompare(String(x.keptAt)));

  const flagged = [];
  for (const pair of pairs) {
    if (!keptBoth.has(await duplicatePairKey(pair.file, pair.a.name, pair.b.name))) flagged.push(pair);
  }

  const rank = p => (p.confidence === "likely" ? 0 : 1);
  flagged.sort((x, y) => rank(x) - rank(y) || y.signals.length - x.signals.length);
  clusters.sort((x, y) => y.count - x.count);
  return json({
    checked: byFile.size,
    pairCount: flagged.length,
    clusterCount: clusters.length,
    pairs: flagged,
    clusters,
    kept
  });
}

// A pair reviewers said are genuinely two listings. Keyed on both names in
// either order, so renaming a listing lets the check flag it afresh.
const DUP_KEPT_PREFIX = "dupkept-";

async function duplicatePairKey(file, nameA, nameB) {
  const names = [nameA, nameB].map(n => String(n).trim().toLowerCase()).sort();
  const bytes = new TextEncoder().encode(JSON.stringify([file, ...names]));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, "0")).join("");
  return `${DUP_KEPT_PREFIX}${hex.slice(0, 40)}`;
}

/** POST /duplicates/keep-both — stops flagging a pair. Changes neither listing. */
async function handleDuplicateKeepBoth(body, env, auth) {
  if (!env.CHANGE_REQUESTS) {
    return json({ error: "The change log store is not set up yet." }, 503);
  }
  const { file, nameA, nameB } = body || {};
  if (!isResourceFile(file)) return json({ error: "Unknown resource file" }, 400);
  if (!nameA || !nameB) return json({ error: "Both listing names are needed" }, 400);
  const key = await duplicatePairKey(file, nameA, nameB);
  await env.CHANGE_REQUESTS.put(key, JSON.stringify({
    file, nameA, nameB, keptBy: auth.actor, keptAt: new Date().toISOString()
  }));
  return json({ ok: true, key });
}

/** DELETE /duplicates/keep-both?key=... — the pair can be flagged again. */
async function handleDuplicateKeepBothUndo(url, env) {
  if (!env.CHANGE_REQUESTS) {
    return json({ error: "The change log store is not set up yet." }, 503);
  }
  const key = url.searchParams.get("key") || "";
  if (!key.startsWith(DUP_KEPT_PREFIX)) return json({ error: "Unknown pair" }, 400);
  await env.CHANGE_REQUESTS.delete(key);
  return json({ ok: true });
}

function slimResource(r) {
  return {
    name: r.name, location: r.location, area: r.area || "",
    website: r.website || "", phone: r.phone || "",
    address: r.address || "", category: r.category || [],
    file: r.file || ""
  };
}

// ─── Creating a category from the review queue (C2) ──────────────────────────

const CATEGORIES_PATH = "src/_data/categories.json";
const CATEGORY_GROUPS_PATH = "src/_data/categoryGroupDefs.json";

/** "Adaptive Toys" -> "adaptive-toys". */
function slugify(label) {
  return String(label || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/**
 * POST /category  { label, group }
 *
 * Writes categories.json AND categoryGroupDefs.json in ONE commit. They cannot
 * be allowed to drift: src/_data/categoryGroups.js throws at build time if a
 * category belongs to no group, so adding a category without placing it in one
 * would take the whole site build down on the next deploy.
 */
async function handleCreateCategory(body, env, auth) {
  const label = String((body && body.label) || "").trim();
  const group = String((body && body.group) || "").trim();
  if (!label) return json({ error: "A category needs a name" }, 400);
  if (!group) return json({ error: "Pick which group it belongs in" }, 400);

  const value = slugify(label);
  if (!value) return json({ error: "That name has no letters or numbers in it" }, 400);

  let conflict = null;
  let unknownGroup = false;

  const result = await commitWithRetry(env, async (headSha) => {
    const changes = new Map();
    const catsFile = await readRepoFile(env, CATEGORIES_PATH, headSha);
    const groupsFile = await readRepoFile(env, CATEGORY_GROUPS_PATH, headSha);
    if (!catsFile || !groupsFile) return changes;

    const categories = catsFile.json;
    const groups = groupsFile.json;

    // Guard the LABEL as well as the slug: "Therapy Providers" slugifies to
    // therapy-providers, which does not clash with the existing `therapy`, so a
    // slug-only check happily created a second category with an identical name.
    const sameSlug = categories.find(c => c.value === value);
    const sameLabel = categories.find(
      c => c.label.trim().toLowerCase() === label.toLowerCase()
    );
    if (sameSlug || sameLabel) {
      conflict = (sameSlug || sameLabel).label;
      return changes;
    }
    const target = groups.find(g => g.name === group);
    if (!target) { unknownGroup = true; return changes; }

    categories.push({ value, label });
    categories.sort((a, b) => a.label.localeCompare(b.label));
    target.slugs.push(value);

    changes.set(CATEGORIES_PATH, pretty(categories));
    changes.set(CATEGORY_GROUPS_PATH, pretty(groups));
    return changes;
  }, `Add category "${label}" via admin portal (by ${auth.actor})`);

  if (result.error) return result.error;
  if (conflict) return json({ error: `That category already exists as "${conflict}"` }, 409);
  if (unknownGroup) return json({ error: `No such group: ${group}` }, 400);
  return json({ ok: true, value, label, group });
}

/** GET /category-groups — the group names, for the "which group?" picker. */
async function handleCategoryGroups(env) {
  const file = await readRepoFile(env, CATEGORY_GROUPS_PATH);
  if (!file) return json({ error: "Group definitions not found" }, 404);
  return json({ groups: file.json.map(g => ({ name: g.name, blurb: g.blurb })) });
}

// ─── Change-request log (C5) ─────────────────────────────────────────────────

/**
 * Nicole's requirement: visible only to people in the review portal, never to
 * the community or the public. That rules out the repo — it is public on
 * GitHub — so these live in a private Cloudflare KV namespace instead. The
 * endpoints no-op gracefully if the binding is missing, the same way the Brevo
 * calls do, so an un-provisioned worker still runs.
 */
const CR_STATUSES = ["filed", "question", "planned", "building", "done", "declined"];
const CR_STATUS_LABELS = {
  filed: "Filed", question: "Needs your input", planned: "Planned",
  building: "Being built", done: "Done", declined: "Not doing"
};
// Everyone on the team signs in to the portal through the one shared GitHub
// account, so the login cannot say who asked. The form asks instead.
const CR_PEOPLE = ["Nicole", "Erin", "Shelley", "Patrick"];
// Responses get a KV key each rather than an array on the request. KV reads can
// be up to a minute stale between locations, so read-append-write on one record
// could silently drop a reply; separate keys cannot collide.
const CR_REPLY_PREFIX = "reply-";
// Long enough for a finished piece of work posted into the thread.
const CR_REPLY_MAX = 20000;
// A response can also go to one team mailbox outside CR_NOTIFY_EMAILS.
const CR_EMAIL_DOMAIN = "@thefullestproject.org";
// Files attached to a response, kept in KV as base64 so they stay private.
const CR_FILE_PREFIX = "crfile-";
const CR_FILE_MAX_BYTES = 5 * 1024 * 1024;
// How each allowed type's base64 begins: "%PDF-", and the "PK" of a zip.
const CR_FILE_MAGIC = { pdf: "JVBERi0", docx: "UEsDB" };

/** Returns { name, data, size } for a valid PDF or Word file, or { error }. */
function cleanCrAttachment(attachment) {
  const name = String(attachment.name || "").replace(/[^\w .()-]/g, "_").slice(0, 120);
  const data = String(attachment.data || "");
  const magic = CR_FILE_MAGIC[name.split(".").pop().toLowerCase()];
  if (!magic || !data.startsWith(magic)) {
    return { error: "Only PDF or Word (.docx) files can be attached" };
  }
  const size = Math.floor(data.length * 3 / 4);
  if (size > CR_FILE_MAX_BYTES) return { error: "That file is over the 5 MB limit" };
  return { name, data, size };
}

async function listCrReplyKeys(env, prefix) {
  const names = [];
  let cursor;
  do {
    const page = await env.CHANGE_REQUESTS.list({ prefix, cursor, limit: 1000 });
    page.keys.forEach(k => names.push(k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names;
}

async function handleChangeRequestsGet(env) {
  if (!env.CHANGE_REQUESTS) {
    return json({ requests: [], people: CR_PEOPLE, unavailable: "The change log store is not set up yet." });
  }
  const list = await env.CHANGE_REQUESTS.list({ prefix: "cr-", limit: 1000 });
  const requests = [];
  for (const key of list.keys) {
    const raw = await env.CHANGE_REQUESTS.get(key.name);
    if (raw) {
      try { requests.push({ ...JSON.parse(raw), replies: [] }); } catch { /* skip a corrupt row */ }
    }
  }
  const byId = new Map(requests.map(r => [r.id, r]));
  for (const name of await listCrReplyKeys(env, CR_REPLY_PREFIX)) {
    const raw = await env.CHANGE_REQUESTS.get(name);
    if (!raw) continue;
    try {
      const reply = JSON.parse(raw);
      const parent = byId.get(reply.requestId);
      if (parent) parent.replies.push(reply);
    } catch { /* skip a corrupt row */ }
  }
  requests.forEach(r => r.replies.sort((a, b) => String(a.at).localeCompare(String(b.at))));
  // Newest first; done and declined sink below everything still open.
  const openFirst = r => (r.status === "done" || r.status === "declined") ? 1 : 0;
  requests.sort((a, b) =>
    openFirst(a) - openFirst(b) || String(b.createdAt).localeCompare(String(a.createdAt))
  );
  return json({ requests, people: CR_PEOPLE });
}

function cleanPerson(name) {
  const n = String(name || "").trim();
  return CR_PEOPLE.includes(n) ? n : "";
}

async function handleChangeRequestPost(body, env, auth, ctx) {
  if (!env.CHANGE_REQUESTS) {
    return json({ error: "The change log store is not set up yet." }, 503);
  }
  const { id, title, detail, page, status, note, askedBy, repliedBy } = body || {};

  if (id) {
    const raw = await env.CHANGE_REQUESTS.get(id);
    if (!raw) return json({ error: "No such request" }, 404);
    const existing = JSON.parse(raw);
    if (status && !CR_STATUSES.includes(status)) {
      return json({ error: `Status must be one of: ${CR_STATUSES.join(", ")}` }, 400);
    }
    const now = new Date().toISOString();
    const noteChanged = note !== undefined && String(note).slice(0, 2000) !== (existing.note || "");
    const updated = {
      ...existing,
      status: status || existing.status,
      askedBy: cleanPerson(askedBy) || existing.askedBy || "",
      note: note !== undefined ? String(note).slice(0, 2000) : existing.note,
      updatedAt: now,
      updatedBy: auth.actor
    };
    if (noteChanged) {
      updated.noteBy = cleanPerson(repliedBy) || existing.noteBy || "";
      updated.noteAt = now;
    }
    await env.CHANGE_REQUESTS.put(id, JSON.stringify(updated));
    if (noteChanged || updated.status !== existing.status) {
      ctx.waitUntil(notifyChangeRequest("updated", updated, existing, env).catch(err =>
        console.log("change-request email failed:", err.message)));
    }
    return json({ ok: true, request: updated });
  }

  const cleanTitle = String(title || "").trim();
  if (!cleanTitle) return json({ error: "A request needs a short title" }, 400);

  const now = new Date();
  const newId = `cr-${now.toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 8)}`;
  const request = {
    id: newId,
    title: cleanTitle.slice(0, 200),
    detail: String(detail || "").slice(0, 4000),
    page: String(page || "").slice(0, 300),
    askedBy: cleanPerson(askedBy),
    status: "filed",
    note: "",
    createdAt: now.toISOString(),
    createdBy: auth.actor,
    updatedAt: now.toISOString(),
    updatedBy: auth.actor
  };
  await env.CHANGE_REQUESTS.put(newId, JSON.stringify(request));
  ctx.waitUntil(notifyChangeRequest("filed", request, null, env).catch(err =>
    console.log("change-request email failed:", err.message)));
  return json({ ok: true, request });
}

/**
 * POST /change-requests/reply — adds one response to a request's thread. Never
 * writes the request record, so the Next Steps note cannot be disturbed.
 */
async function handleChangeRequestReply(body, env, ctx) {
  if (!env.CHANGE_REQUESTS) {
    return json({ error: "The change log store is not set up yet." }, 503);
  }
  const { id, text, by, emailTo, attachment } = body || {};
  const cleanText = String(text || "").trim().slice(0, CR_REPLY_MAX);
  const person = cleanPerson(by);
  const extraTo = String(emailTo || "").trim().toLowerCase();
  if (!id) return json({ error: "Missing id" }, 400);
  if (!cleanText) return json({ error: "A response needs some text" }, 400);
  if (!person) return json({ error: "Choose who is responding" }, 400);
  if (extraTo && !(/^[^\s@]+@/.test(extraTo) && extraTo.endsWith(CR_EMAIL_DOMAIN))) {
    return json({ error: `emailTo must be a ${CR_EMAIL_DOMAIN} address` }, 400);
  }
  const file = attachment ? cleanCrAttachment(attachment) : null;
  if (file && file.error) return json({ error: file.error }, 400);

  const raw = await env.CHANGE_REQUESTS.get(id);
  if (!raw) return json({ error: "No such request" }, 404);

  const at = new Date().toISOString();
  const key = `${CR_REPLY_PREFIX}${id}-${at}-${crypto.randomUUID().slice(0, 8)}`;
  const reply = { id: key, requestId: id, by: person, text: cleanText, at };
  if (file) {
    const fileKey = `${CR_FILE_PREFIX}${id}-${crypto.randomUUID().slice(0, 8)}`;
    await env.CHANGE_REQUESTS.put(fileKey, JSON.stringify({ name: file.name, data: file.data }));
    reply.attachment = { key: fileKey, name: file.name, size: file.size };
  }
  await env.CHANGE_REQUESTS.put(key, JSON.stringify(reply));
  const sending = notifyChangeRequest("reply", JSON.parse(raw), null, env, reply, extraTo, file);
  if (extraTo) {
    // The caller named a recipient, so it needs to know whether this went.
    const emailed = await sending.catch(err => {
      console.log("change-request email failed:", err.message);
      return false;
    });
    return json({ ok: true, reply, emailed: emailed === true });
  }
  ctx.waitUntil(sending.catch(err =>
    console.log("change-request email failed:", err.message)));
  return json({ ok: true, reply });
}

/** GET /change-requests/file?key=... — one attached PDF, as base64. */
async function handleChangeRequestFile(url, env) {
  if (!env.CHANGE_REQUESTS) {
    return json({ error: "The change log store is not set up yet." }, 503);
  }
  const key = url.searchParams.get("key") || "";
  if (!key.startsWith(CR_FILE_PREFIX)) return json({ error: "Unknown file" }, 400);
  const raw = await env.CHANGE_REQUESTS.get(key);
  if (!raw) return json({ error: "That file is no longer available" }, 404);
  return json(JSON.parse(raw));
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/**
 * Emails the team when a request is filed, answered, or changes status, so
 * nobody has to keep checking the tab. Plain Brevo transactional mail with
 * inline HTML — no template to maintain. The request text goes only to the
 * addresses in CR_NOTIFY_EMAILS, never anywhere public.
 */
async function notifyChangeRequest(kind, r, before, env, reply, extraTo, file) {
  if (!env.BREVO_API_KEY || !env.CR_NOTIFY_EMAILS) return;
  const addresses = String(env.CR_NOTIFY_EMAILS).split(",").map(e => e.trim()).filter(Boolean);
  if (extraTo && !addresses.some(a => a.toLowerCase() === extraTo)) addresses.push(extraTo);
  const to = addresses.map(email => ({ email }));
  if (!to.length) return;

  const who = r.askedBy || "Someone";
  const status = CR_STATUS_LABELS[r.status] || r.status;
  let subject, lead;
  if (kind === "filed") {
    subject = `New request: ${r.title}`;
    lead = `${who} filed a new request.`;
  } else if (kind === "reply") {
    subject = `Response on: ${r.title}`;
    lead = `${escapeHtml(reply.by)} responded.`;
  } else if (before && r.status !== before.status) {
    subject = `${status}: ${r.title}`;
    lead = `Moved from <b>${escapeHtml(CR_STATUS_LABELS[before.status] || before.status)}</b> to <b>${escapeHtml(status)}</b>.`;
  } else {
    subject = `Next steps on: ${r.title}`;
    lead = `${escapeHtml(r.noteBy || "The team")} updated the next steps.`;
  }

  const rows = [
    `<p style="margin:0 0 12px">${kind === "filed" ? escapeHtml(lead) : lead}</p>`,
    `<p style="margin:0 0 4px;font-size:18px"><b>${escapeHtml(r.title)}</b></p>`,
    `<p style="margin:0 0 12px;color:#666">Asked by ${escapeHtml(who)} &middot; status: ${escapeHtml(status)}</p>`
  ];
  if (r.detail) rows.push(`<p style="margin:0 0 12px;white-space:pre-wrap">${escapeHtml(r.detail)}</p>`);
  if (reply) {
    rows.push(`<div style="border-left:4px solid #D77E5E;padding:8px 12px;margin:0 0 12px;background:#FBF3EF">` +
      `<p style="margin:0 0 4px;font-size:12px;color:#B5603F"><b>Response from ${escapeHtml(reply.by)}</b></p>` +
      `<p style="margin:0;white-space:pre-wrap">${escapeHtml(reply.text)}</p></div>`);
  }
  if (r.note) {
    rows.push(`<div style="border-left:4px solid #3A668C;padding:8px 12px;margin:0 0 12px;background:#F2F6FA">` +
      `<p style="margin:0 0 4px;font-size:12px;color:#3A668C"><b>Next steps${r.noteBy ? " from " + escapeHtml(r.noteBy) : ""}</b></p>` +
      `<p style="margin:0;white-space:pre-wrap">${escapeHtml(r.note)}</p></div>`);
  }
  rows.push(`<p style="margin:16px 0 0"><a href="https://thefullestproject.org/admin/review/#requests">Open the Requests tab</a></p>`);

  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: brevoHeaders(env),
    body: JSON.stringify({
      sender: { name: "The Fullest Project", email: env.CR_SENDER_EMAIL || "hello@thefullestproject.org" },
      to,
      subject: subject.slice(0, 150),
      htmlContent: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222">${rows.join("")}</div>`,
      ...(file ? { attachment: [{ name: file.name, content: file.data }] } : {})
    })
  });
  if (!res.ok) throw new Error(`Brevo ${res.status}: ${await res.text()}`);
  return true;
}

/** DELETE /change-requests?id=... — for a request filed by mistake. */
async function handleChangeRequestDelete(url, env) {
  if (!env.CHANGE_REQUESTS) {
    return json({ error: "The change log store is not set up yet." }, 503);
  }
  const id = url.searchParams.get("id");
  if (!id) return json({ error: "Missing id" }, 400);
  const raw = await env.CHANGE_REQUESTS.get(id);
  if (!raw) return json({ error: "No such request" }, 404);
  const threadKeys = [
    ...await listCrReplyKeys(env, `${CR_REPLY_PREFIX}${id}-`),
    ...await listCrReplyKeys(env, `${CR_FILE_PREFIX}${id}-`)
  ];
  for (const name of threadKeys) {
    await env.CHANGE_REQUESTS.delete(name);
  }
  await env.CHANGE_REQUESTS.delete(id);
  return json({ ok: true, id });
}

// ─── Removing and merging live resources ─────────────────────────────────────

/**
 * DELETE /live-resource?file=...&name=...
 *
 * Takes a published resource off the site. Reviewers could already edit a live
 * record but had no way to remove one — a closed organisation or a duplicate
 * meant messaging Patrick.
 */
async function handleLiveResourceDelete(url, env, auth) {
  const file = url.searchParams.get("file") || "";
  const name = url.searchParams.get("name") || "";
  if (!isResourceFile(file)) return json({ error: "Unknown resource file" }, 400);
  if (!name) return json({ error: "Missing name" }, 400);

  let found = false;
  const result = await commitWithRetry(env, async (headSha) => {
    const changes = new Map();
    const repoFile = await readRepoFile(env, file, headSha);
    if (!repoFile) return changes;

    const rows = repoFile.json;
    const kept = rows.filter(r => r.name !== name);
    if (kept.length === rows.length) return changes;

    found = true;
    changes.set(file, pretty(kept));
    return changes;
  }, `Remove ${name} via admin portal (by ${auth.actor})`);

  if (result.error) return result.error;
  if (!found) return json({ error: "Resource not found — it may already have been removed" }, 404);
  return json({ ok: true, removed: name });
}

/**
 * POST /merge-resources  { file, keepName, removeName, resource? }
 *
 * Collapses a duplicate pair into one record, in a SINGLE commit — two separate
 * calls could leave the directory with neither entry if the second one failed.
 *
 * Fields the kept record leaves blank are filled from the one being removed, so
 * merging "FACT Oregon" into "FACT Oregon (Family and Community Together)" does
 * not throw away a phone number that only the loser had. Anything already set
 * on the kept record wins. Pass `resource` to override the result outright when
 * the reviewer has edited it by hand.
 *
 * dateAdded keeps the EARLIER of the two: the organisation has been in the
 * directory since the first of them was added, and provenance should say so.
 */
const MERGEABLE_FIELDS = [
  "description", "phone", "website", "address", "area",
  "ageRange", "cost", "source", "lastScraped"
];

async function handleMergeResources(body, env, auth) {
  const { file, keepName, removeName, resource } = body || {};
  if (!isResourceFile(file)) return json({ error: "Unknown resource file" }, 400);
  if (!keepName || !removeName) return json({ error: "Missing keepName or removeName" }, 400);
  if (keepName === removeName) return json({ error: "Those are the same record" }, 400);

  let missing = null;
  let merged = null;

  const result = await commitWithRetry(env, async (headSha) => {
    const changes = new Map();
    const repoFile = await readRepoFile(env, file, headSha);
    if (!repoFile) return changes;

    const rows = repoFile.json;
    const keepIndex = rows.findIndex(r => r.name === keepName);
    const loser = rows.find(r => r.name === removeName);
    if (keepIndex === -1) { missing = keepName; return changes; }
    if (!loser) { missing = removeName; return changes; }

    const keeper = rows[keepIndex];
    const combined = { ...keeper };

    for (const field of MERGEABLE_FIELDS) {
      if (!String(combined[field] || "").trim() && String(loser[field] || "").trim()) {
        combined[field] = loser[field];
      }
    }
    // Union the list fields so a category or tag only on the loser survives.
    for (const field of ["category", "tags", "disabilityTypes"]) {
      const a = Array.isArray(keeper[field]) ? keeper[field] : [];
      const b = Array.isArray(loser[field]) ? loser[field] : [];
      const union = [...new Set([...a, ...b])];
      if (union.length) combined[field] = union;
    }
    if (loser.dateAdded && (!combined.dateAdded || loser.dateAdded < combined.dateAdded)) {
      combined.dateAdded = loser.dateAdded;
    }

    // A hand-edited override still cannot rewrite provenance.
    const final = resource
      ? { ...resource, dateAdded: combined.dateAdded, origin: keeper.origin }
      : combined;
    delete final.submitterEmail; // the repo is public

    const next = rows
      .filter(r => r.name !== removeName)
      .map(r => (r.name === keepName ? final : r));

    merged = final;
    changes.set(file, pretty(next));
    return changes;
  }, `Merge ${removeName} into ${keepName} via admin portal (by ${auth.actor})`);

  if (result.error) return result.error;
  if (missing) return json({ error: `Could not find "${missing}" — it may already have been merged` }, 404);
  if (!merged) return json({ error: "Nothing was merged" }, 500);
  return json({ ok: true, kept: merged.name, removed: removeName, resource: merged });
}

// ─── Monthly link check ──────────────────────────────────────────────────────

/**
 * The monthly GitHub Action (scripts/check-links.js) writes the report to
 * latest.json; only this worker writes decisions.json. Disjoint writers, as
 * with the rest of pending/, so the Action's commit and a portal decision
 * never conflict.
 *
 * Decisions:
 *   fixed    — replace the link with newUrl (resource links are edited live;
 *              an empty newUrl on a non-website field removes just that link)
 *   remove   — remove the listing and blocklist it so scrapers never re-add it
 *   fine     — the link works; the checker hides it for 180 days
 *   research — someone is looking into it (note says what)
 *   decide   — needs a team decision; emails CR_NOTIFY_EMAILS so it is not
 *              left waiting for someone to happen to open the tab
 *   handled  — a link inside a page or post, fixed by hand
 *   clear    — undo a research/decide/fine/handled mark
 */
const LINK_REPORT_PATH = "pending/link-check/latest.json";
const LINK_DECISIONS_PATH = "pending/link-check/decisions.json";
const LINK_DECISIONS = ["fixed", "remove", "fine", "research", "decide", "handled", "clear"];
const LINK_DECISION_LABELS = {
  fixed: "Link updated", remove: "Listing removed", fine: "Link is fine",
  research: "Needs research", decide: "Needs a team decision",
  handled: "Fixed by hand", clear: "Mark cleared"
};

async function handleLinkCheckGet(env) {
  const [report, decisions] = await Promise.all([
    readRepoFile(env, LINK_REPORT_PATH),
    readRepoFile(env, LINK_DECISIONS_PATH)
  ]);
  return json({
    report: report ? report.json : null,
    decisions: decisions ? decisions.json : {},
    people: CR_PEOPLE
  });
}

function getLinkField(entry, field) {
  if (field.startsWith("socials.")) return entry.socials ? entry.socials[field.slice(8)] : undefined;
  return entry[field];
}

function setLinkField(entry, field, value) {
  if (field.startsWith("socials.")) {
    const key = field.slice(8);
    entry.socials = entry.socials || {};
    if (value) entry.socials[key] = value; else delete entry.socials[key];
    return;
  }
  if (value) entry[field] = value; else delete entry[field];
}

/** A quick look at a replacement link, so a typo is caught before anyone relies on it. */
async function probeUrl(url) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; TFP link check)" },
      signal: AbortSignal.timeout(10000)
    });
    return { status: res.status, ok: res.status < 400 || [401, 403, 429].includes(res.status), finalUrl: res.url };
  } catch (err) {
    return { status: null, ok: false, error: err.name || "error" };
  }
}

async function handleLinkCheckDecide(body, env, auth, ctx) {
  const id = String(body?.id || "");
  const decision = String(body?.decision || "");
  const note = String(body?.note || "").trim().slice(0, 1000);
  const by = cleanPerson(body?.by);
  if (!id || !LINK_DECISIONS.includes(decision)) return json({ error: "Unknown decision" }, 400);
  if (!by) return json({ error: "Choose your name first, so the team knows who decided" }, 400);
  if ((decision === "research" || decision === "decide") && !note) {
    return json({ error: "Add a short note saying what needs looking into" }, 400);
  }

  let newUrl = "";
  if (decision === "fixed") {
    newUrl = String(body?.newUrl || "").trim();
    if (newUrl && !/^https?:\/\//i.test(newUrl)) newUrl = "https://" + newUrl;
    if (newUrl) {
      try { newUrl = new URL(newUrl).href; } catch (e) { return json({ error: "That doesn't look like a web address" }, 400); }
    }
  }
  const newUrlCheck = newUrl ? await probeUrl(newUrl) : null;

  let issue = null, problem = null, applied = "", record = null;
  const result = await commitWithRetry(env, async (headSha) => {
    problem = null; applied = ""; record = null;
    const changes = new Map();

    const report = await readRepoFile(env, LINK_REPORT_PATH, headSha);
    issue = (report?.json?.issues || []).find(i => i.id === id) || null;
    if (!issue) {
      problem = json({ error: "That link is no longer in the report — the monthly check may have run again. Reload the tab." }, 404);
      return changes;
    }
    const decFile = await readRepoFile(env, LINK_DECISIONS_PATH, headSha);
    const decisions = decFile ? decFile.json : {};
    const r = issue.resource;

    if (decision === "fixed" || decision === "remove") {
      if (issue.kind !== "resource" || !r || !isResourceFile(r.file)) {
        problem = json({ error: "This link is inside a page or post, so it has to be changed there. Fix it, then choose \"Fixed by hand\"." }, 400);
        return changes;
      }
      if (decision === "fixed" && !newUrl && r.field === "website") {
        problem = json({ error: "Enter the new web address" }, 400);
        return changes;
      }
      const file = await readRepoFile(env, r.file, headSha);
      const rows = file ? file.json : [];
      const index = rows.findIndex(x => x.name === r.name);
      if (index === -1) {
        problem = json({ error: `"${r.name}" is no longer in the directory — it may have been renamed or removed already.` }, 404);
        return changes;
      }

      if (decision === "fixed") {
        const entry = rows[index];
        const current = getLinkField(entry, r.field);
        if (current !== issue.url) {
          problem = json({ error: `This link was already changed to ${current || "nothing"} since the check ran.` }, 409);
          return changes;
        }
        setLinkField(entry, r.field, newUrl);
        if (r.field === "website" && entry.source === issue.url) entry.source = newUrl;
        applied = newUrl ? "updated" : "link-removed";
      } else {
        rows.splice(index, 1);
        const bl = await readRepoFile(env, BLOCKLIST_PATH, headSha);
        const blocklist = bl ? bl.json : { urls: [], names: [] };
        let changed = false;
        if (!blocklist.names.includes(r.name)) { blocklist.names.push(r.name); changed = true; }
        if (r.field === "website" && !blocklist.urls.includes(issue.url)) { blocklist.urls.push(issue.url); changed = true; }
        if (changed) {
          blocklist.names.sort(); blocklist.urls.sort();
          changes.set(BLOCKLIST_PATH, pretty(blocklist) + "\n");
        }
        applied = "removed";
      }
      changes.set(r.file, pretty(rows));
    }

    if (decision === "clear") {
      const prev = decisions[id];
      if (prev && (prev.decision === "fixed" || prev.decision === "remove")) {
        problem = json({ error: "That change is already live on the site. Use Edit Live to change it back." }, 400);
        return changes;
      }
      delete decisions[id];
    } else {
      record = {
        decision, by, at: new Date().toISOString(), url: issue.url, kind: issue.kind,
        ...(note ? { note } : {}),
        ...(decision === "fixed" ? { newUrl } : {}),
        ...(applied ? { applied } : {}),
        ...(r ? { name: r.name, file: r.file, field: r.field } : {})
      };
      decisions[id] = record;
    }
    changes.set(LINK_DECISIONS_PATH, pretty(decisions) + "\n");
    return changes;
  }, () => `Link check: ${LINK_DECISION_LABELS[decision]} — ${issue?.resource?.name || issue?.url || id} via admin portal (by ${by})`);

  if (problem) return problem;
  if (result.error) return result.error;

  if (decision === "decide" && ctx) {
    ctx.waitUntil(notifyLinkDecision(issue, record, env).catch(() => {}));
  }
  return json({ ok: true, id, decision: record, applied, newUrlCheck, commitSha: result.sha });
}

/** "Needs a team decision" emails the team, so the hand-off doesn't rely on someone checking the tab. */
async function notifyLinkDecision(issue, record, env) {
  if (!env.BREVO_API_KEY || !env.CR_NOTIFY_EMAILS || !record) return;
  const to = String(env.CR_NOTIFY_EMAILS).split(",").map(e => e.trim()).filter(Boolean).map(email => ({ email }));
  if (!to.length) return;
  const what = issue.resource ? issue.resource.name : issue.url;
  const html = [
    `<p style="margin:0 0 12px">${escapeHtml(record.by)} flagged a link for a team decision.</p>`,
    `<p style="margin:0 0 4px;font-size:18px"><b>${escapeHtml(what)}</b></p>`,
    `<p style="margin:0 0 12px;color:#666">${escapeHtml(issue.reason || "")}<br>${escapeHtml(issue.url)}</p>`,
    `<div style="border-left:4px solid #3A668C;padding:8px 12px;margin:0 0 12px;background:#F2F6FA;white-space:pre-wrap">${escapeHtml(record.note || "")}</div>`,
    `<p style="margin:16px 0 0"><a href="https://thefullestproject.org/admin/review/#links">Open the Links tab</a></p>`
  ].join("");
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: brevoHeaders(env),
    body: JSON.stringify({
      sender: { name: "The Fullest Project", email: env.CR_SENDER_EMAIL || "hello@thefullestproject.org" },
      to,
      subject: `Link needs a decision: ${what}`.slice(0, 150),
      htmlContent: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222">${html}</div>`
    })
  });
  if (!res.ok) throw new Error(`Brevo ${res.status}: ${await res.text()}`);
}
