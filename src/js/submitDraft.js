// "Fill in the form for me" on /submit-resource/ (preview, 8 Dec 2026).
//
// The person pastes a website link; the tfp-admin-api worker's /draft reads
// that page and returns a draft (name, summary, category, location, tags, and
// phone/address when the page publishes them). We fill the form with it and
// the person checks it before submitting. The form stays hidden until they
// have a draft or choose to fill it in themselves, so the page starts with one
// box instead of eleven.
//
// Skipped for the creator form (?type=creator) and the Quick Submit
// bookmarklet (?prefill=1), which arrive with their own details. Without
// JavaScript the step never appears and the normal form works as before.
//
// Bot check: the same invisible Cloudflare Turnstile widget as the AI search.
// If it fails, the worker still returns the free page facts (no AI summary).
document.addEventListener('DOMContentLoaded', function () {
  var step = document.getElementById('draft-step');
  var form = document.getElementById('resource-form');
  if (!step || !form) return;
  var params = new URLSearchParams(window.location.search);
  if (params.get('type') === 'creator' || params.get('prefill')) return;

  var WORKER = step.getAttribute('data-worker') || '';
  var SITEKEY = step.getAttribute('data-sitekey') || '';
  var urlInput = document.getElementById('draft-url');
  var btn = document.getElementById('draft-btn');
  var status = document.getElementById('draft-status');
  var skip = document.getElementById('draft-skip');
  var note = document.getElementById('draft-note');
  var noteExtra = document.getElementById('draft-note-extra');
  var turnstileBox = document.getElementById('draft-turnstile');
  function $(id) { return document.getElementById(id); }

  step.hidden = false;
  form.hidden = true;

  function showForm(focusId) {
    form.hidden = false;
    skip.hidden = true;
    var el = focusId && $(focusId);
    if (el) el.focus();
  }

  skip.addEventListener('click', function () {
    if (urlInput.value.trim()) $('resource-website').value = normalise(urlInput.value);
    status.textContent = '';
    showForm('resource-name');
  });

  function normalise(u) {
    u = u.trim();
    return u && !/^https?:\/\//i.test(u) ? 'https://' + u : u;
  }

  // ── Turnstile (same pattern as js/aiSearch.js) ────────────────────────────
  var turnstileLoad = null, widgetId = null, waiting = null;
  function botError(code) { var e = new Error('Bot check: ' + code); e.botCode = String(code); return e; }
  function loadTurnstile() {
    if (!turnstileLoad) {
      turnstileLoad = new Promise(function (resolve, reject) {
        window.tfpDraftTurnstileReady = resolve;
        var s = document.createElement('script');
        s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=tfpDraftTurnstileReady';
        s.async = true;
        s.onerror = function () { turnstileLoad = null; reject(botError('script-load')); };
        document.head.appendChild(s);
      });
    }
    return turnstileLoad;
  }
  function getToken() {
    if (!SITEKEY) return Promise.reject(botError('no-sitekey'));
    return loadTurnstile().then(function () {
      return new Promise(function (resolve, reject) {
        waiting = { resolve: resolve, reject: reject };
        var timer = setTimeout(function () { if (waiting) { waiting.reject(botError('timeout')); waiting = null; } }, 30000);
        function settle(fn, v) { clearTimeout(timer); if (waiting) { waiting[fn](v); waiting = null; } }
        try {
          if (widgetId === null) {
            widgetId = window.turnstile.render(turnstileBox, {
              sitekey: SITEKEY, execution: 'execute', appearance: 'interaction-only',
              callback: function (t) { settle('resolve', t); },
              'error-callback': function (c) { settle('reject', botError(c || 'error')); return true; },
              'expired-callback': function () { window.turnstile.reset(widgetId); }
            });
          } else {
            window.turnstile.reset(widgetId);
          }
          window.turnstile.execute(widgetId);
        } catch (e) { settle('reject', botError('render')); }
      });
    });
  }
  urlInput.addEventListener('focus', function () { loadTurnstile().catch(function () {}); }, { once: true });

  // ── Filling the form ──────────────────────────────────────────────────────
  function setValue(id, value) {
    var el = $(id);
    if (!el || !value) return false;
    if (el.tagName === 'SELECT') {
      var ok = Array.prototype.some.call(el.options, function (o) { return o.value === value; });
      if (!ok) return false;
    }
    el.value = value;
    return true;
  }

  function fill(draft, link, mode, relevant) {
    setValue('resource-website', link);
    setValue('resource-name', draft.name);
    setValue('resource-description', draft.description);
    setValue('resource-location', draft.location);
    setValue('resource-area', draft.area);
    setValue('resource-category', draft.category);
    var contact = setValue('resource-phone', draft.phone);
    contact = setValue('resource-address', draft.address) || contact;
    if (contact) $('resource-contact').open = true;
    // Tags go through the tag widget so they show as chips.
    var tagInput = $('tag-input'), tagAdd = $('tag-add');
    if (tagInput && tagAdd) {
      (draft.tags || []).forEach(function (t) { tagInput.value = t; tagAdd.click(); });
      tagInput.value = '';
    }

    var extra = [];
    if (mode === 'basic') extra.push('We could only pick up the basics this time, so please add a short description of what they offer.');
    if (!draft.category) extra.push('Please choose the category that fits best.');
    if (!draft.location) extra.push('Please choose where they are based, or "National".');
    if (relevant === false) extra.push('This website doesn’t look disability-focused to us. That’s fine if you know it helps families; tell us how in the description.');
    noteExtra.textContent = extra.join(' ');
    note.hidden = false;
    showForm();
    note.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function run() {
    var link = normalise(urlInput.value);
    if (!link) { status.textContent = 'Paste a website address first, like https://www.example.org'; urlInput.focus(); return; }
    if (!WORKER || WORKER.indexOf('http') !== 0) { status.textContent = ''; skip.click(); return; }
    btn.disabled = true;
    btn.textContent = 'Reading the website…';
    status.textContent = 'This usually takes about 10 seconds.';

    getToken()
      .then(function (t) { return { token: t }; }, function (e) { return { token: '', botError: e.botCode || 'error' }; })
      .then(function (bot) {
        var body = { url: link, token: bot.token };
        if (bot.botError) body.botError = bot.botError;
        return fetch(WORKER, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
          .then(function (res) { return res.json().then(function (data) { return { ok: res.ok, status: res.status, data: data }; }); });
      })
      .then(function (r) {
        if (!r.ok) {
          status.textContent = (r.data && r.data.error) || 'Something went wrong. Please fill in the form yourself.';
          if (r.status !== 400) skip.click();
          return;
        }
        if (r.data.mode === 'unreadable') {
          status.textContent = 'We couldn’t read that website, so please fill in the form below. We’ve added the link for you.';
          setValue('resource-website', link);
          showForm('resource-name');
          return;
        }
        status.textContent = '';
        fill(r.data.draft || {}, link, r.data.mode, r.data.relevant);
      })
      .catch(function () {
        status.textContent = 'We couldn’t reach our helper just now, so please fill in the form below.';
        setValue('resource-website', link);
        showForm('resource-name');
      })
      .then(function () {
        btn.disabled = false;
        btn.textContent = 'Fill in the form for me';
      });
  }

  btn.addEventListener('click', run);
  urlInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); run(); } });

  // Arriving from the paste-a-website box on the homepage or Get Involved
  // (components/link-start.njk): start drafting straight away.
  var startUrl = (params.get('url') || '').trim();
  if (startUrl) {
    urlInput.value = startUrl;
    run();
  }
});
