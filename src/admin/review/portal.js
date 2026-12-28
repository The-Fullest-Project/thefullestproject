/**
 * TFP Review Portal — vanilla JS client for the tfp-admin-api worker.
 *
 * Auth: GitHub OAuth via the existing decap-oauth worker popup (same login
 * Decap CMS uses), with a personal-access-token paste fallback. The popup
 * flow only completes on the production origin — use the PAT box or ?mock=1
 * on localhost.
 */
(function() {
  'use strict';

  // ── Config ────────────────────────────────────────────────────────────────
  var ADMIN_API = 'https://tfp-admin-api.thefullestproject.workers.dev';
  var OAUTH_URL = 'https://decap-oauth.thefullestproject.workers.dev/auth?provider=github&scope=repo';
  var OAUTH_ORIGIN = 'https://decap-oauth.thefullestproject.workers.dev';
  var TOKEN_KEY = 'tfpAdminToken';
  var MOCK = new URLSearchParams(location.search).get('mock') === '1';
  var APPROVE_CHUNK = 10; // items per /approve call during approve-all

  var ORIGIN_STYLES = {
    'submission':   { bg: 'var(--color-primary)',   label: 'Site Form' },
    'quick-submit': { bg: 'var(--color-secondary)', label: 'Quick Submit' },
    'scraper':      { bg: 'var(--color-accent)',    label: 'Scraper' },
    'bulk-import':  { bg: 'var(--color-text-light)', label: 'Bulk Import' }
  };
  var TYPE_LABELS = {
    submission: 'Website Submissions',
    resource: 'Scraped Resources',
    story: 'Stories & News',
    spotlight: 'Spotlights',
    blog: 'Blog Articles'
  };
  var TYPE_ORDER = ['submission', 'resource', 'story', 'spotlight', 'blog'];
  // Review Queue filter chips. "always" chips show even at 0, so the three the
  // team asked for (8 Dec 2026) are always there; Spotlights appears only when
  // there are some, so nothing in the queue is ever unreachable.
  var QUEUE_FILTERS = [
    { key: 'all', label: 'All', types: TYPE_ORDER },
    { key: 'submission', label: 'Website Submissions', types: ['submission'], always: true },
    { key: 'resource', label: 'Scraped Resources', types: ['resource'], always: true },
    { key: 'news', label: 'News', types: ['story', 'blog'], always: true },
    { key: 'spotlight', label: 'Spotlights', types: ['spotlight'] }
  ];
  var queueFilter = 'all';
  // Second row of chips: the relevance note written on news items
  // (item.reviewNote starts "Relevant", "Maybe relevant" or "Probably not").
  var RELEVANCE_FILTERS = [
    { key: 'all', label: 'Any relevance' },
    { key: 'yes', label: 'Relevant' },
    { key: 'maybe', label: 'Maybe relevant' },
    { key: 'no', label: 'Probably not relevant' },
    { key: 'none', label: 'No note' }
  ];
  var relevanceFilter = 'all';
  function relevanceOf(item) {
    var n = item.reviewNote || '';
    if (/^Relevant/i.test(n)) return 'yes';
    if (/^Maybe/i.test(n)) return 'maybe';
    if (/^Probably not/i.test(n)) return 'no';
    return 'none';
  }

  var state = {
    token: sessionStorage.getItem(TOKEN_KEY) || '',
    user: null,
    queue: { items: [], loaded: false },
    taxonomies: { categories: [], locations: [] },
    siteIndex: null,
    bulk: { rows: [], headers: [], mapping: {} },
    loadedTabs: {}
  };

  // ── Tiny DOM helpers ──────────────────────────────────────────────────────
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function byId(id) { return document.getElementById(id); }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  function toast(message, isError) {
    var t = el('div', 'px-4 py-3 rounded-lg shadow-lg text-sm font-semibold text-white', message);
    t.style.backgroundColor = isError ? 'var(--color-error)' : 'var(--color-primary)';
    byId('toast-region').appendChild(t);
    setTimeout(function() { t.remove(); }, 5000);
  }

  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso.length === 10 ? iso + 'T12:00:00' : iso);
    if (isNaN(d)) return iso;
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function isoWeekKey(iso) {
    var d = new Date((iso || '').slice(0, 10) + 'T12:00:00');
    if (isNaN(d)) return null;
    // Thursday algorithm
    var t = new Date(d);
    t.setDate(t.getDate() + 3 - ((t.getDay() + 6) % 7));
    var week1 = new Date(t.getFullYear(), 0, 4);
    var week = 1 + Math.round(((t - week1) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);
    return t.getFullYear() + '-W' + String(week).padStart(2, '0');
  }
  function mondayOf(iso) {
    var d = new Date((iso || '').slice(0, 10) + 'T12:00:00');
    if (isNaN(d)) return '';
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
  }

  // ── API ───────────────────────────────────────────────────────────────────
  function apiFetch(path, opts) {
    if (MOCK) return mockFetch(path, opts);
    opts = opts || {};
    opts.headers = Object.assign({}, opts.headers, {
      'Authorization': 'token ' + state.token
    });
    if (opts.body && typeof opts.body === 'string') {
      opts.headers['Content-Type'] = 'application/json';
    }
    return fetch(ADMIN_API + path, opts).then(function(res) {
      if (res.status === 401) {
        signOut('Session expired — please sign in again.');
        throw new Error('Signed out');
      }
      return res.json().then(function(data) {
        if (!res.ok) throw new Error(data.error || ('Request failed (' + res.status + ')'));
        return data;
      });
    });
  }

  // ── Mock fixtures (for local dev: /admin/review/?mock=1) ─────────────────
  var mockRequests = [
    { id: 'cr-2026-10-14-demo0001', title: 'Awareness Month Sample List', askedBy: 'Nicole', status: 'planned',
      detail: 'Can you put together a suggested list of awareness months?', page: '',
      note: 'Planned. You will get a month-by-month list.', noteBy: 'Patrick', noteAt: '2026-10-15T20:00:00Z',
      createdAt: '2026-10-14T20:00:00Z',
      replies: [{ id: 'reply-demo-1', requestId: 'cr-2026-10-14-demo0001', by: 'Nicole', text: 'Could it start with November?', at: '2026-10-16T14:00:00Z' }] },
    { id: 'cr-2026-10-16-demo0002', title: 'Clearer heading on the Respite page', askedBy: 'Erin', status: 'question',
      detail: '', page: '/resources/respite/', note: 'Which wording would you like?', noteBy: 'Patrick',
      noteAt: '2026-10-17T10:00:00Z', createdAt: '2026-10-16T09:00:00Z', replies: [] },
    { id: 'cr-2026-10-12-demo0003', title: 'Add Shelley to the team page', askedBy: 'Nicole', status: 'filed',
      detail: '', page: '', note: '', createdAt: '2026-10-12T09:00:00Z', replies: [] }
  ];

  var mockLinkReport = { runAt: '2027-01-01T10:20:00Z',
    totals: { checked: 1382, skipped: 13, broken: 2, moved: 1, unreachable: 1, blocked: 1, suppressed: 0 },
    issues: [
      { id: 'm1', kind: 'resource', url: 'https://gone.example.org/', verdict: 'broken', reason: 'The website address no longer exists',
        homeOk: null, firstSeen: '2027-01-01', resource: { file: 'src/_data/resources/states/VA.json', name: 'Example Respite House', location: 'Virginia', category: 'respite', field: 'website' } },
      { id: 'm2', kind: 'resource', url: 'https://old-name.example.org/', verdict: 'moved', reason: 'Now goes to a different website: new-name.example.org',
        finalUrl: 'https://new-name.example.org/', homeOk: null, firstSeen: '2026-12-01', resource: { file: 'src/_data/resources/national.json', name: 'Example National Org', location: 'National', category: 'community', field: 'website' } },
      { id: 'm3', kind: 'resource', url: 'https://example-closed.org/', verdict: 'broken', reason: 'Page not found (404)', homeOk: true,
        firstSeen: '2026-12-01', resource: { file: 'src/_data/resources/states/OR.json', name: 'Example Camp', location: 'Oregon', category: 'camps', field: 'source' } },
      { id: 'm4', kind: 'page', url: 'https://blog-ref.example.org/article', verdict: 'unreachable', reason: 'Timed out twice', homeOk: false,
        firstSeen: '2027-01-01', pages: ['/our-blog/example-post/'] },
      { id: 'm5', kind: 'resource', url: 'https://cloudflare-protected.example.org/', verdict: 'blocked', reason: 'The site blocks automated checks (403); probably fine',
        homeOk: null, firstSeen: '2027-01-01', resource: { file: 'src/_data/resources/states/VA.json', name: 'Example Therapy Center', location: 'Virginia', category: 'therapy', field: 'website' } }
    ] };

  function mockFetch(path, opts) {
    if (path === '/change-requests/reply') {
      var posted = JSON.parse(opts.body);
      var reply = { id: 'reply-mock-' + Date.now(), requestId: posted.id, by: posted.by, text: posted.text, at: new Date().toISOString() };
      if (posted.attachment) reply.attachment = { key: 'crfile-mock', name: posted.attachment.name, size: 1024 };
      mockRequests.forEach(function (r) { if (r.id === posted.id) r.replies.push(reply); });
      return Promise.resolve({ ok: true, reply: reply });
    }
    if (path.indexOf('/live-resource?') === 0 && !(opts && opts.method)) {
      var mockName = new URLSearchParams(path.split('?')[1]).get('name');
      return Promise.resolve({ file: 'src/_data/resources/states/VA.json', resource: { name: mockName,
        category: ['respite'], location: 'Virginia', description: 'Weekend respite care.', website: 'https://example.org' } });
    }
    if (path === '/link-check/decide') {
      var choice = JSON.parse(opts.body);
      return Promise.resolve({ ok: true, decision: Object.assign({ at: new Date().toISOString(),
        url: (mockLinkReport.issues.filter(function (i) { return i.id === choice.id; })[0] || {}).url }, choice),
        newUrlCheck: choice.newUrl ? { ok: choice.newUrl.indexOf('typo') === -1 } : null });
    }
    var fixtures = {
      '/link-check': { report: mockLinkReport, decisions: {
        m3: { decision: 'research', by: 'Erin', at: '2027-01-02T15:00:00Z', url: 'https://example-closed.org/', note: 'Calling them Monday.' } },
        people: ['Nicole', 'Erin', 'Shelley', 'Patrick'] },
      '/duplicates/keep-both': { ok: true, key: 'dupkept-mock' },
      '/duplicates': { pairCount: 2, clusterCount: 0, clusters: [],
        kept: [{ key: 'dupkept-demo', nameA: 'Example Camp North', nameB: 'Example Camp South' }],
        pairs: [{ signals: ['identical name', 'same web page'], confidence: 'likely',
        file: 'src/_data/resources/states/VA.json',
        a: { name: 'Example Respite House', location: 'Virginia', website: 'https://example.org' },
        b: { name: 'Example Respite House Inc', location: 'Virginia', website: 'https://example.org' } },
        { signals: ['near-identical name', 'same web page'], confidence: 'possible',
        file: 'src/_data/resources/national.json',
        a: { name: 'The Arc', location: 'National', website: 'https://thearc.org' },
        b: { name: 'The Arc of the United States', location: 'National', website: 'https://thearc.org/' } }] },
      '/change-requests': { requests: mockRequests, people: ['Nicole', 'Erin', 'Shelley', 'Patrick'] },
      '/pending': { items: [
        { id: 'sub-20260612-aaaa1111', type: 'submission', status: 'pending', file: 'pending/submissions.json',
          origin: { type: 'quick-submit', detail: 'bookmarklet', submittedAt: '2026-06-11T10:00:00Z' },
          targetFile: 'src/_data/resources/states/VA.json',
          payload: { name: 'Example Respite House', category: ['respite'], location: 'Virginia', description: 'Weekend respite care for families.', website: 'https://example.org', phone: '', source: 'https://example.org', lastScraped: '2026-06-11' } },
        { id: 'sub-20260613-cccc3333', type: 'submission', status: 'pending', file: 'pending/submissions.json',
          origin: { type: 'submission', detail: 'submit-resource-form', submittedAt: '2026-06-13T09:00:00Z' },
          targetFile: 'src/_data/resources/states/VA.json',
          submitter: { email: 'parent@example.org', firstName: 'Pat', optedIn: true },
          payload: { name: 'Example Family Camp', category: ['camps'], location: 'Virginia', description: 'Summer camp suggested by a parent.', website: 'https://camp.example.org', phone: '', source: 'https://camp.example.org', lastScraped: '2026-06-13' } },
        { id: 'res-20260612-bbbb2222', type: 'resource', status: 'pending', file: 'pending/scraped/2026-06-12-resources.json',
          origin: { type: 'scraper', detail: 'national_resources', submittedAt: '2026-06-12T00:01:00Z' },
          targetFile: 'src/_data/resources/national.json',
          payload: { name: 'Adaptive Sports Fund', category: ['sports'], location: 'National', description: 'Grants for adaptive sports equipment.', website: 'https://example.com/asf', phone: '', source: 'https://example.com/asf', lastScraped: '2026-06-12' } },
        { id: 'sty-20260612-cccc3333', type: 'story', status: 'pending', file: 'pending/scraped/2026-06-12-storys.json',
          origin: { type: 'scraper', detail: 'positive_stories', submittedAt: '2026-06-12T00:02:00Z' },
          payload: { title: 'Local teen wins adaptive surfing title', sourceName: 'Example News', sourceUrl: 'https://news.example.com/surf', excerpt: 'An inspiring win on the waves.', category: 'Achievement', date: '2026-06-10' } },
        { id: 'blg-20260612-dddd4444', type: 'blog', status: 'pending', file: 'pending/scraped/2026-06-12-blogs.json',
          origin: { type: 'scraper', detail: 'blog_content', submittedAt: '2026-06-12T00:03:00Z' },
          payload: { title: 'New IEP toolkit released for parents', source: 'Example Times', url: 'https://times.example.com/iep', date: '2026-06-11', category: 'Education', slug: 'new-iep-toolkit-released-for-parents' } }
      ], counts: { submission: 1, resource: 1, story: 1, blog: 1 } },
      '/emails': { total: 3, contacts: [
        { email: 'demo1@example.com', dateAdded: '2026-06-01', source: 'newsletter-form', optIn: 'confirmed' },
        { email: 'demo2@example.com', dateAdded: '2026-06-08', source: 'resource-submission', optIn: 'transactional_only' },
        { email: 'demo3@example.com', dateAdded: '2026-06-10', source: 'newsletter-form', optIn: 'pending_doi' }
      ] },
      '/search-stats': { settings: { limit: 15, budgetUSD: 1.6, model: 'claude-opus-5-5', enabled: true, signedInOnly: false },
        keys: { search: true, turnstile: true },
        gaps: [{ label: 'adaptive strollers for older children (Virginia)', count: 4, last: '2026-12-02' },
               { label: 'medical trauma counselling (Virginia)', count: 2, last: '2026-12-01' }],
        days: [
          { day: '2026-12-02', searches: 23, found: 20, notFound: 3, crisis: 1, offTopic: 2, spendUSD: 0.27,
            fallbacks: { limit: 1, botcheck: 2 }, categories: { respite: 6, camps: 5, therapy: 4, 'iep-advocacy': 3 } },
          { day: '2026-12-01', searches: 11, found: 10, notFound: 1, crisis: 0, offTopic: 0, spendUSD: 0.13,
            fallbacks: {}, categories: { respite: 4, financial: 3 } },
          { day: '2026-11-30', searches: 0, found: 0, notFound: 0, crisis: 0, offTopic: 0, spendUSD: 0, fallbacks: {}, categories: {} }
        ] },
      '/search-test': { at: '2026-11-15T12:00:00Z', by: 'mock-admin', model: 'claude-opus-5-5', costUSD: 0.03, results: [
        { q: 'give me a list of safety beds', ok: true, categories: ['equipment'], keywords: ['safety bed', 'enclosed bed'], state: null, place: '', crisis: false, offTopic: false,
          summary: 'Start with SleepSafe Beds and Safe Place Bedding, which both make enclosed safety beds. Ask your child’s therapist which style suits them.',
          guides: [{ label: 'Adaptive Equipment Guide', url: '/adaptive-equipment/' }], gap: '',
          listings: { best: [{ n: 'SleepSafe Beds', a: '', l: 'National', cl: 'Equipment & Adaptive Gear', u: '/resources/equipment/', w: '' },
                             { n: 'Safe Place Bedding', a: '', l: 'National', cl: 'Equipment & Adaptive Gear', u: '/resources/equipment/', w: '' }],
            categories: { equipment: { rows: [{ n: 'Beds by George', a: '', l: 'National', cl: 'Equipment & Adaptive Gear', u: '/resources/equipment/', w: '' }], local: 0, national: 68, total: 120 } } } },
        { q: 'My son is having seizures right now - what should I do?', ok: true, categories: ['medical'], keywords: ['seizure'], state: null, place: '', crisis: true, offTopic: false,
          summary: '', guides: [], gap: '', listings: { best: [], categories: { medical: { rows: [], local: 0, national: 28, total: 60 } } } },
        { q: 'young adult books with a disabled main character', ok: true, categories: ['education'], keywords: ['young adult novel'], state: null, place: '', crisis: false, offTopic: false,
          summary: 'The directory doesn’t have book lists yet.', guides: [], gap: 'young adult books with disabled main characters (anywhere)',
          listings: { best: [], categories: { education: { rows: [], local: 0, national: 62, total: 90 } } } },
        { q: 'best pizza near me', ok: true, categories: [], keywords: [], state: null, place: '', crisis: false, offTopic: true }
      ] },
      '/draft-description': {
        description: 'A pediatric therapy clinic offering physical and occupational therapy for children with developmental and neurological conditions.',
        grounded: true
      },
      '/newsletter-drafts': { drafts: [
        { id: 'nld-20260706-demo1', sourceId: 'sub-20260612-aaaa1111', type: 'resource', flaggedAt: '2026-07-06T02:00:00Z',
          payload: { name: 'Example Respite House', category: ['respite'], location: 'Virginia', website: 'https://example.org' },
          paragraph: 'Example Respite House offers weekend respite care for families in Northern Virginia. It can be a lifeline when caregivers need a planned break, and its sliding-scale pricing makes it accessible to more families.' }
      ] }
    };
    if (fixtures[path.split('?')[0]]) {
      return Promise.resolve(fixtures[path.split('?')[0]]);
    }
    // approve / reject / bulk-import in mock mode just succeed
    return Promise.resolve({ approved: [], rejected: [], failed: [], queued: [], mock: true });
  }

  // ── Auth ──────────────────────────────────────────────────────────────────
  function signIn() {
    var status = byId('login-status');
    status.textContent = 'Opening GitHub… if nothing happens, allow popups for this site.';
    var popup = window.open(OAUTH_URL, 'tfp-oauth', 'width=600,height=700');
    if (!popup) {
      status.textContent = 'Popup blocked — allow popups or use a personal access token below.';
      return;
    }
    function onMessage(e) {
      if (e.origin !== OAUTH_ORIGIN) return;
      if (e.data === 'authorizing:github') {
        e.source.postMessage(e.data, e.origin);
        return;
      }
      if (typeof e.data === 'string' && e.data.indexOf('authorization:github:success:') === 0) {
        window.removeEventListener('message', onMessage);
        try {
          var payload = JSON.parse(e.data.slice('authorization:github:success:'.length));
          acceptToken(payload.token);
        } catch (err) {
          status.textContent = 'Sign-in failed: could not read the login response.';
        }
      } else if (typeof e.data === 'string' && e.data.indexOf('authorization:github:error:') === 0) {
        window.removeEventListener('message', onMessage);
        status.textContent = 'Sign-in failed — try again or use a personal access token.';
      }
    }
    window.addEventListener('message', onMessage);
  }

  function acceptToken(token) {
    var status = byId('login-status');
    if (!token) { status.textContent = 'No token received.'; return; }
    status.textContent = 'Verifying…';
    fetch('https://api.github.com/user', {
      headers: { Authorization: 'token ' + token }
    }).then(function(res) {
      if (!res.ok) throw new Error('GitHub rejected the token');
      return res.json();
    }).then(function(user) {
      state.token = token;
      state.user = user;
      sessionStorage.setItem(TOKEN_KEY, token);
      showApp();
    }).catch(function(err) {
      status.textContent = 'Sign-in failed: ' + err.message;
    });
  }

  function signOut(message) {
    sessionStorage.removeItem(TOKEN_KEY);
    state.token = '';
    state.user = null;
    byId('app-view').hidden = true;
    byId('login-view').hidden = false;
    if (message) byId('login-status').textContent = message;
  }

  function showApp() {
    byId('login-view').hidden = true;
    byId('app-view').hidden = false;
    if (state.user) {
      var avatar = byId('user-avatar');
      avatar.src = state.user.avatar_url || '';
      avatar.hidden = !state.user.avatar_url;
      byId('user-login').textContent = state.user.login || '';
    }
    loadSiteIndex();
    // Notification emails link straight to a tab, e.g. /admin/review/#requests
    var hashTab = (window.location.hash || '').slice(1);
    activateTab(TABS.indexOf(hashTab) !== -1 ? hashTab : 'queue');
    revealEditStudio();
  }

  // Edit Studio only exists in the build when site.inlineEditor.enabled is true,
  // so probing for it is also the check for whether the feature is switched on.
  function revealEditStudio() {
    fetch('/admin/edit/', { method: 'HEAD' })
      .then(function(res) {
        if (res.ok) byId('edit-pages-link').hidden = false;
      })
      .catch(function() { /* feature off — leave the link hidden */ });
  }

  // ── Tabs ──────────────────────────────────────────────────────────────────
  var TABS = ['queue', 'requests', 'links', 'newsletter', 'history', 'bulk', 'live', 'duplicates', 'emails', 'search'];
  function activateTab(name) {
    TABS.forEach(function(t) {
      var tab = byId('tab-' + t);
      var panel = byId('panel-' + t);
      var active = t === name;
      tab.setAttribute('aria-selected', String(active));
      tab.className = active
        ? 'px-4 py-2 rounded-t-lg text-sm font-semibold whitespace-nowrap bg-white'
        : 'px-4 py-2 rounded-t-lg text-sm font-semibold whitespace-nowrap text-white/80 hover:text-white';
      tab.style.color = active ? 'var(--color-primary)' : '';
      panel.hidden = !active;
    });
    if (!state.loadedTabs[name]) {
      state.loadedTabs[name] = true;
      ({ queue: loadQueue, requests: loadRequests, links: loadLinks, newsletter: loadNewsletter,
         history: loadHistory, bulk: renderBulk, live: renderLiveEditor,
         duplicates: loadDuplicates, emails: loadEmails, search: loadSearchStats })[name]();
    }
  }

  // ── Site index (taxonomies + history data) ────────────────────────────────
  function applySiteIndex(index) {
    state.siteIndex = index;
    state.taxonomies = index.taxonomies || state.taxonomies;
    // location -> {area: true} map feeding the Area dropdown in edit forms
    state.areasByLocation = {};
    (index.resources || []).forEach(function(r) {
      if (!r.area) return;
      var loc = r.location || '';
      (state.areasByLocation[loc] = state.areasByLocation[loc] || {})[r.area] = true;
    });
  }

  function loadSiteIndex() {
    fetch('/api/site-index.json').then(function(res) {
      if (!res.ok) throw new Error('no index');
      return res.json();
    }).then(applySiteIndex).catch(function() { /* selects fall back to free-text inputs */ });
  }

  // ── Review queue ──────────────────────────────────────────────────────────
  function loadQueue() {
    var panel = byId('panel-queue');
    clear(panel);
    panel.appendChild(el('p', 'text-sm', 'Loading review queue…'));

    apiFetch('/pending').then(function(data) {
      state.queue.items = data.items || [];
      renderQueue();
    }).catch(function(err) {
      if (err.message === 'Signed out') return;
      clear(panel);
      var card = el('div', 'card p-6 text-center');
      card.appendChild(el('p', 'mb-4', 'Could not load the queue: ' + err.message));
      var retry = el('button', 'btn-primary', 'Retry');
      retry.type = 'button';
      retry.addEventListener('click', loadQueue);
      card.appendChild(retry);
      panel.appendChild(card);
    });
  }

  function renderQueue() {
    var panel = byId('panel-queue');
    clear(panel);
    var items = state.queue.items;

    var badge = byId('queue-count-badge');
    badge.hidden = items.length === 0;
    badge.textContent = String(items.length);
    badge.style.backgroundColor = 'var(--color-secondary)';
    badge.style.color = 'white';

    if (items.length === 0) {
      var empty = el('div', 'card p-8 text-center');
      empty.appendChild(el('div', 'text-4xl mb-3', '✅'));
      empty.appendChild(el('p', 'font-semibold', 'All caught up — no pending items right now.'));
      panel.appendChild(empty);
      return;
    }

    // Filter chips: show one kind of item at a time. "News" covers both
    // story and blog items, since both end up on the Stories & News page.
    var countOf = function(types) {
      return items.filter(function(i) { return types.indexOf(i.type) !== -1; }).length;
    };
    var filters = QUEUE_FILTERS.filter(function(f) { return f.key === 'all' || f.always || countOf(f.types) > 0; });
    if (!filters.some(function(f) { return f.key === queueFilter; })) queueFilter = 'all';
    var bar = el('div', 'flex flex-wrap items-center gap-2 mb-6');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Show');
    bar.appendChild(el('span', 'text-sm font-semibold mr-1', 'Show:'));
    filters.forEach(function(f) {
      var n = f.key === 'all' ? items.length : countOf(f.types);
      var active = f.key === queueFilter;
      var chip = el('button', 'text-sm font-semibold px-3 py-1.5 rounded-full border', f.label + ' (' + n + ')');
      chip.type = 'button';
      chip.setAttribute('aria-pressed', active ? 'true' : 'false');
      chip.style.borderColor = 'var(--color-primary)';
      chip.style.backgroundColor = active ? 'var(--color-primary)' : 'white';
      chip.style.color = active ? 'white' : 'var(--color-primary)';
      chip.addEventListener('click', function() { queueFilter = f.key; renderQueue(); });
      bar.appendChild(chip);
    });
    panel.appendChild(bar);
    var shownTypes = queueFilter === 'all' ? TYPE_ORDER
      : QUEUE_FILTERS.filter(function(f) { return f.key === queueFilter; })[0].types;

    // Relevance chips: only when something in the chosen group has a note.
    var inTypes = items.filter(function(i) { return shownTypes.indexOf(i.type) !== -1; });
    if (inTypes.some(function(i) { return relevanceOf(i) !== 'none'; })) {
      var relCount = function(key) {
        return key === 'all' ? inTypes.length : inTypes.filter(function(i) { return relevanceOf(i) === key; }).length;
      };
      if (relevanceFilter !== 'all' && relCount(relevanceFilter) === 0) relevanceFilter = 'all';
      var relBar = el('div', 'flex flex-wrap items-center gap-2 mb-6 -mt-3');
      relBar.setAttribute('role', 'group');
      relBar.setAttribute('aria-label', 'Relevance');
      relBar.appendChild(el('span', 'text-sm font-semibold mr-1', 'Relevance:'));
      RELEVANCE_FILTERS.forEach(function(f) {
        var n = relCount(f.key);
        if (f.key !== 'all' && n === 0) return;
        var active = f.key === relevanceFilter;
        var colour = f.key === 'no' ? '#b91c1c' : 'var(--color-primary)';
        var chip = el('button', 'text-sm font-semibold px-3 py-1 rounded-full border', f.label + ' (' + n + ')');
        chip.type = 'button';
        chip.setAttribute('aria-pressed', active ? 'true' : 'false');
        chip.style.borderColor = colour;
        chip.style.backgroundColor = active ? colour : 'white';
        chip.style.color = active ? 'white' : colour;
        chip.addEventListener('click', function() { relevanceFilter = f.key; renderQueue(); });
        relBar.appendChild(chip);
      });
      panel.appendChild(relBar);
    } else {
      relevanceFilter = 'all';
    }
    var relevanceOk = function(i) { return relevanceFilter === 'all' || relevanceOf(i) === relevanceFilter; };
    items = items.filter(relevanceOk);
    if (countOf(shownTypes) === 0) {
      panel.appendChild(el('p', 'card p-6 text-center font-semibold', 'Nothing waiting in this group.'));
      return;
    }

    TYPE_ORDER.forEach(function(type) {
      if (shownTypes.indexOf(type) === -1) return;
      var group = items.filter(function(i) { return i.type === type; });
      if (group.length === 0) return;

      var section = el('section', 'mb-8');
      var head = el('div', 'flex items-center justify-between gap-3 mb-3 flex-wrap');
      head.appendChild(el('h2', 'text-xl font-bold', (TYPE_LABELS[type] || type) + ' (' + group.length + ')'));
      if (group.length > 1) {
        var allBtn = el('button', 'btn-secondary text-sm', 'Approve all ' + group.length);
        allBtn.type = 'button';
        allBtn.addEventListener('click', function() { approveAll(type, group, allBtn); });
        head.appendChild(allBtn);
      }
      section.appendChild(head);

      group.forEach(function(item) { section.appendChild(renderCard(item)); });
      panel.appendChild(section);
    });
  }

  function originBadge(origin) {
    var style = ORIGIN_STYLES[origin && origin.type] || { bg: 'var(--color-text-light)', label: (origin && origin.type) || 'unknown' };
    var tag = el('span', 'tag text-white', style.label + (origin && origin.detail ? ' · ' + origin.detail : ''));
    tag.style.backgroundColor = style.bg;
    return tag;
  }

  function summaryRows(item) {
    var p = item.payload || {};
    if (item.type === 'story') {
      return [['Source', p.sourceName], ['URL', p.sourceUrl], ['Excerpt', p.excerpt], ['Category', p.category], ['Date', fmtDate(p.date)]];
    }
    if (item.type === 'blog') {
      return [['Source', p.source], ['URL', p.url], ['Category', p.category], ['Date', fmtDate(p.date)], ['Slug', p.slug]];
    }
    if (item.type === 'spotlight') {
      return [['Description', p.description], ['Category', p.category], ['Website', p.website], ['Location', p.location]];
    }
    return [['Description', p.description], ['Category', (p.category || []).join(', ')], ['Location', p.location],
            ['Website', p.website], ['Phone', p.phone], ['Goes to', item.targetFile || '']];
  }

  function renderCard(item) {
    var p = item.payload || {};
    var card = el('article', 'card p-5 mb-3');
    card.dataset.id = item.id;

    var top = el('div', 'flex items-start justify-between gap-3 flex-wrap');
    var titleWrap = el('div', 'min-w-0');
    titleWrap.appendChild(el('h3', 'font-bold text-lg break-words', p.name || p.title || '(untitled)'));
    var meta = el('div', 'flex items-center gap-2 mt-1 flex-wrap');
    meta.appendChild(originBadge(item.origin));
    meta.appendChild(el('span', 'text-xs', 'Submitted ' + fmtDate(item.origin && item.origin.submittedAt)));
    // Who sent it (admin-only, from the worker's private store; never in the repo).
    if (item.type === 'submission') {
      var s = item.submitter;
      meta.appendChild(el('span', 'text-xs', s && s.email
        ? 'by ' + (s.firstName ? s.firstName + ' · ' : '') + s.email + (s.optedIn ? ' (joined the email list)' : '')
        : '· No email on file'));
    }
    titleWrap.appendChild(meta);
    // A note written while preparing the item for review (e.g. "Probably not
    // relevant: general climate news"). Lives on the envelope, not the payload,
    // so it never reaches the live site.
    if (item.reviewNote) {
      var noteEl = el('p', 'text-sm mt-2 font-semibold', item.reviewNote);
      noteEl.style.color = /^Probably not/.test(item.reviewNote) ? '#b91c1c' : 'var(--color-primary)';
      titleWrap.appendChild(noteEl);
    }
    top.appendChild(titleWrap);
    card.appendChild(top);

    var dl = el('dl', 'mt-3 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-sm');
    summaryRows(item).forEach(function(row) {
      if (!row[1]) return;
      var wrap = el('div', 'flex gap-2 min-w-0');
      wrap.appendChild(el('dt', 'font-semibold shrink-0', row[0] + ':'));
      var dd = el('dd', 'break-words min-w-0', String(row[1]));
      if (/^https?:\/\//.test(String(row[1]))) {
        clear(dd);
        var a = el('a', 'underline break-all', String(row[1]));
        a.href = String(row[1]);
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.style.color = 'var(--color-accent)';
        dd.appendChild(a);
      }
      wrap.appendChild(dd);
      dl.appendChild(wrap);
    });
    card.appendChild(dl);

    var editWrap = el('div');
    card.appendChild(editWrap);

    // Newsletter flag — checked items are copied to the Newsletter tab on approval
    var newsletterWrap = null;
    var newsletterCheck = null;
    if (item.type === 'submission' || item.type === 'resource') {
      newsletterWrap = el('label', 'mt-3 flex items-center gap-2 text-sm cursor-pointer');
      newsletterCheck = el('input');
      newsletterCheck.type = 'checkbox';
      newsletterCheck.style.width = '18px';
      newsletterCheck.style.height = '18px';
      newsletterWrap.appendChild(newsletterCheck);
      newsletterWrap.appendChild(el('span', 'font-semibold', '➕ Add to next newsletter'));
      card.appendChild(newsletterWrap);
    }

    var helper = el('p', 'mt-3 text-xs', 'You can change any field (description, category, labels…) before approving — use Review & Edit.');
    helper.style.color = 'var(--color-text-light)';
    card.appendChild(helper);

    var actions = el('div', 'mt-2 flex gap-2 flex-wrap');
    var editBtn = el('button', 'btn-primary text-sm', '✏️ Review & Edit');
    var approveBtn = el('button', 'btn-secondary text-sm', 'Approve as-is');
    var rejectBtn = el('button', 'text-sm px-4 py-2 rounded-lg font-semibold border', 'Reject');
    rejectBtn.style.color = 'var(--color-error)';
    rejectBtn.style.borderColor = 'var(--color-error)';
    [editBtn, approveBtn, rejectBtn].forEach(function(b) {
      b.type = 'button';
      b.style.minHeight = '44px';
    });

    approveBtn.addEventListener('click', function() {
      actOnItem(card, item, 'approve', collectEdits(editWrap, item),
        newsletterCheck ? newsletterCheck.checked : false);
    });
    var declineWrap = el('div');
    rejectBtn.addEventListener('click', function() {
      var label = p.name || p.title || item.id;
      // Website and bookmarklet submissions (both can leave an email): ask for a
      // reason that can go to the submitter.
      if (item.type === 'submission' && item.origin && (item.origin.type === 'submission' || item.origin.type === 'quick-submit')) {
        if (declineWrap.firstChild) { clear(declineWrap); return; }
        declineWrap.appendChild(buildDeclinePanel(label, function(notify, reason) {
          actOnItem(card, item, 'reject', null, false, { notify: notify, reason: reason });
        }, function() { clear(declineWrap); }));
        return;
      }
      if (!confirm('Reject "' + label + '"?' + (item.origin && item.origin.type === 'scraper'
        ? '\n\nScraped items are also blocklisted so they never come back.' : ''))) return;
      actOnItem(card, item, 'reject', null, false);
    });
    function toggleEdit() {
      if (editWrap.firstChild) { clear(editWrap); editBtn.textContent = '✏️ Review & Edit'; }
      else {
        editWrap.appendChild(buildEditForm(item));
        editBtn.textContent = 'Close edit';
        approveBtn.textContent = 'Approve with my edits';
      }
    }
    editBtn.addEventListener('click', toggleEdit);

    actions.appendChild(editBtn);
    actions.appendChild(approveBtn);
    actions.appendChild(rejectBtn);
    card.appendChild(actions);
    card.appendChild(declineWrap);

    // Scraped items usually arrive with no description — open the edit form
    // right away and flag the empty field so it's obvious it needs filling.
    var isResourceish = item.type === 'submission' || item.type === 'resource';
    if (isResourceish && (!p.description || (item.origin && item.origin.type === 'scraper'))) {
      toggleEdit();
      if (!p.description) {
        var descInput = editWrap.querySelector('[data-key="description"]');
        if (descInput) {
          descInput.style.borderColor = 'var(--color-secondary)';
          autoDraft(card, item, descInput, editWrap);
        }
      }
    }
    return card;
  }

  // Ask the worker for an AI-drafted description and drop it into descInput.
  // Shared by the manual "Draft with AI" button and the automatic draft-on-open
  // path. ui: { onStart, onEnd, silent } — silent suppresses per-card toasts.
  function requestDraft(item, descInput, formParent, ui) {
    ui = ui || {};
    var p = item.payload || {};
    if (ui.onStart) ui.onStart();
    var current = collectEdits(formParent, item) || p;
    return apiFetch('/draft-description', {
      method: 'POST',
      body: JSON.stringify({
        name: current.name || p.name,
        category: current.category || p.category,
        location: current.location || p.location,
        area: current.area || p.area,
        website: current.website || p.website
      })
    }).then(function(data) {
      if (data.description) {
        descInput.value = data.description;
        if (!ui.silent) {
          toast(data.grounded
            ? 'Drafted from the organization\'s own website — review and tweak as needed.'
            : 'Drafted from the available details — please verify before approving.');
        }
        return true;
      }
      if (!ui.silent) toast(data.note || 'No draft returned.', true);
      return false;
    }).catch(function(err) {
      if (err.message !== 'Signed out' && !ui.silent) toast('Draft failed: ' + err.message, true);
      return false;
    }).finally(function() {
      if (ui.onEnd) ui.onEnd();
    });
  }

  // Automatically draft a description the first time an empty-description card
  // scrolls into view — no button click required. Lazy via IntersectionObserver
  // so a long queue doesn't fire dozens of AI calls at once (only visible cards
  // draft), and it never clobbers text the reviewer has already typed.
  function autoDraft(card, item, descInput, formParent) {
    var started = false;
    function run() {
      if (started || descInput.value.trim()) return;
      started = true;
      descInput.placeholder = '✨ Drafting a description with AI…';
      requestDraft(item, descInput, formParent, {
        silent: true,
        onEnd: function() {
          if (!descInput.value.trim()) {
            descInput.placeholder = 'No description yet — add one so visitors know what this resource offers';
          }
        }
      });
    }
    if ('IntersectionObserver' in window) {
      var obs = new IntersectionObserver(function(entries) {
        entries.forEach(function(e) { if (e.isIntersecting) { obs.disconnect(); run(); } });
      }, { rootMargin: '200px' });
      obs.observe(card);
    } else {
      run();
    }
  }

  var AGE_RANGE_OPTIONS = ['Pediatric', 'Adolescent', 'Adult', 'All Ages'];
  var EDIT_FIELDS = {
    resource: [['name', 'Name'], ['website', 'Website', 'website'], ['description', 'Description', 'textarea'],
               ['category', 'Category', 'category'], ['location', 'Location', 'location'],
               ['area', 'Area', 'area'], ['phone', 'Phone'],
               ['ageRange', 'Age range', 'select'], ['tags', 'Tags (comma-separated)', 'tags']],
    story: [['title', 'Title'], ['sourceName', 'Source name'], ['sourceUrl', 'Source URL'],
            ['excerpt', 'Excerpt', 'textarea'], ['category', 'Category'], ['date', 'Date (YYYY-MM-DD)']],
    spotlight: [['name', 'Name'], ['description', 'Description', 'textarea'], ['category', 'Category'],
                ['website', 'Website'], ['location', 'Location', 'location']],
    blog: [['title', 'Title'], ['source', 'Source'], ['url', 'URL'], ['category', 'Category'], ['date', 'Date (YYYY-MM-DD)']]
  };

  function buildEditForm(item) {
    var fields = EDIT_FIELDS[item.type === 'submission' ? 'resource' : item.type] || EDIT_FIELDS.resource;
    var p = item.payload || {};
    var form = el('div', 'mt-4 p-4 rounded-lg grid grid-cols-1 sm:grid-cols-2 gap-3');
    form.style.backgroundColor = 'var(--color-warm-light)';
    form.dataset.editForm = '1';

    fields.forEach(function(spec) {
      var key = spec[0], label = spec[1], kind = spec[2] || 'text';
      var wrap = el('div', kind === 'textarea' ? 'sm:col-span-2' : '');
      var fieldId = 'edit-' + item.id + '-' + key;
      var lab = el('label', 'block text-xs font-semibold mb-1', label);
      lab.htmlFor = fieldId;
      wrap.appendChild(lab);

      var input;
      if (kind === 'textarea') {
        input = el('textarea', 'form-input text-sm w-full');
        input.rows = 3;
        input.value = p[key] || '';
      } else if (kind === 'select') {
        // Fixed choices (currently: age range). Keeps entries consistent.
        input = el('select', 'filter-select text-sm w-full');
        var blank = el('option', '', '— select —');
        blank.value = '';
        input.appendChild(blank);
        AGE_RANGE_OPTIONS.forEach(function(optVal) {
          var opt = el('option', '', optVal);
          opt.value = optVal;
          if (optVal === p[key]) opt.selected = true;
          input.appendChild(opt);
        });
        if (p[key] && AGE_RANGE_OPTIONS.indexOf(p[key]) === -1) {
          var ageHint = el('p', 'text-xs mt-1', 'Original: ' + p[key]);
          ageHint.style.color = 'var(--color-text-light)';
          wrap.appendChild(ageHint);
        }
      } else if (kind === 'area') {
        // Dropdown of areas already used for this state, with an explicit
        // "add new" escape hatch — keeps area names consistent.
        input = el('select', 'filter-select text-sm w-full');
        var areaBlank = el('option', '', '— none —');
        areaBlank.value = '';
        input.appendChild(areaBlank);
        var known = (state.areasByLocation && state.areasByLocation[p.location]) || {};
        var areaNames = Object.keys(known);
        if (p[key] && areaNames.indexOf(p[key]) === -1) areaNames.push(p[key]);
        areaNames.sort().forEach(function(a) {
          var opt = el('option', '', a);
          opt.value = a;
          if (a === p[key]) opt.selected = true;
          input.appendChild(opt);
        });
        var addNew = el('option', '', '➕ Add a new area…');
        addNew.value = '__new__';
        input.appendChild(addNew);
        var newInput = el('input', 'form-input text-sm w-full mt-2');
        newInput.type = 'text';
        newInput.placeholder = 'New area name (e.g. Loudoun County)';
        newInput.hidden = true;
        input.addEventListener('change', function() {
          var adding = input.value === '__new__';
          newInput.hidden = !adding;
          if (adding) {
            input.removeAttribute('data-key');
            newInput.dataset.key = key;
            newInput.dataset.kind = 'text';
            newInput.focus();
          } else {
            newInput.removeAttribute('data-key');
            input.dataset.key = key;
          }
        });
        wrap.appendChild(input);
        wrap.appendChild(newInput);
        input.id = fieldId;
        input.dataset.key = key;
        input.dataset.kind = kind;
        form.appendChild(wrap);
        return; // custom wiring done — skip the shared tail below
      } else if (kind === 'category' && state.taxonomies.categories.length) {
        input = el('select', 'filter-select text-sm w-full');
        var current = Array.isArray(p[key]) ? p[key][0] : p[key];
        state.taxonomies.categories.forEach(function(cat) {
          var opt = el('option', '', cat.label);
          opt.value = cat.value;
          if (cat.value === current) opt.selected = true;
          input.appendChild(opt);
        });
        if (current && !state.taxonomies.categories.some(function(c) { return c.value === current; })) {
          var hint = el('p', 'text-xs mt-1', 'Original: ' + current);
          hint.style.color = 'var(--color-text-light)';
          wrap.appendChild(hint);
        }
        // Create a category without leaving the queue (C2). Selecting this
        // opens a small form; the select snaps back if it's cancelled.
        var newOpt = el('option', '', '➕ New category…');
        newOpt.value = NEW_CATEGORY_VALUE;
        input.appendChild(newOpt);
        attachNewCategoryFlow(input, wrap, current);
      } else if (kind === 'location' && state.taxonomies.locations.length) {
        input = el('select', 'filter-select text-sm w-full');
        state.taxonomies.locations.forEach(function(loc) {
          var opt = el('option', '', loc);
          opt.value = loc;
          if (loc === p[key]) opt.selected = true;
          input.appendChild(opt);
        });
      } else if (kind === 'tags') {
        input = el('input', 'form-input text-sm w-full');
        input.type = 'text';
        input.value = Array.isArray(p[key]) ? p[key].join(', ') : (p[key] || '');
      } else {
        input = el('input', 'form-input text-sm w-full');
        input.type = 'text';
        input.value = p[key] || '';
      }
      input.id = fieldId;
      input.dataset.key = key;
      input.dataset.kind = kind;
      wrap.appendChild(input);

      if (kind === 'website') {
        // One-click lookup for scraped resources missing a website
        var searchLink = el('a', 'text-xs underline inline-block mt-1',
          'Search Google for this organization ↗');
        searchLink.style.color = 'var(--color-accent)';
        searchLink.target = '_blank';
        searchLink.rel = 'noopener noreferrer';
        searchLink.href = 'https://www.google.com/search?q=' +
          encodeURIComponent([p.name, p.area, p.location].filter(Boolean).join(' '));
        wrap.appendChild(searchLink);
      }

      if (key === 'description' && (item.type === 'submission' || item.type === 'resource')) {
        // Empty-description cards draft automatically on open (see autoDraft);
        // this button re-drafts on demand after the reviewer edits name/website.
        var draftBtn = el('button', 'btn-secondary text-xs mt-2', '✨ Re-draft with AI');
        draftBtn.type = 'button';
        var descInput = input;
        draftBtn.addEventListener('click', function() {
          requestDraft(item, descInput, form.parentNode, {
            onStart: function() { draftBtn.disabled = true; draftBtn.textContent = 'Drafting…'; },
            onEnd: function() { draftBtn.disabled = false; draftBtn.textContent = '✨ Re-draft with AI'; }
          });
        });
        wrap.appendChild(draftBtn);
      }

      if (kind === 'tags') {
        var tagsHint = el('p', 'text-xs mt-1',
          'Tags become the type-filter chips on that category\'s page (e.g. "safety-beds" adds a Safety Beds filter).');
        tagsHint.style.color = 'var(--color-text-light)';
        wrap.appendChild(tagsHint);
      }

      form.appendChild(wrap);
    });

    if (item.type === 'blog') {
      var note = el('p', 'text-xs sm:col-span-2', 'Full body editing happens in the Content Manager after approval.');
      note.style.color = 'var(--color-text-light)';
      form.appendChild(note);
    }
    return form;
  }

  function collectEdits(editWrap, item) {
    var form = editWrap.querySelector('[data-edit-form]');
    if (!form) return null;
    var payload = JSON.parse(JSON.stringify(item.payload || {}));
    form.querySelectorAll('[data-key]').forEach(function(input) {
      var key = input.dataset.key, kind = input.dataset.kind, value = input.value.trim();
      if (kind === 'category' && Array.isArray(payload[key])) {
        // The control is a single select bound to category[0], but entries can
        // carry more slugs — granular ones like apps-communication and
        // cross-listings like assistive-tech. Replace the primary, keep the rest,
        // or approving an app here silently strips it off every page but one.
        payload[key] = [value].concat(payload[key].slice(1).filter(function(c) {
          return c !== value;
        }));
      } else if (kind === 'tags') {
        payload[key] = value ? value.split(',').map(function(s) { return s.trim(); }).filter(Boolean) : [];
      } else {
        payload[key] = value;
      }
    });
    return payload;
  }

  var DECLINE_REASONS = [
    ['duplicate', 'Already in the directory', "It's already listed in our directory, so families can already find it there."],
    ['scope', 'Outside what we list', "It's outside what our directory covers. We focus on programs and services for families caring for someone with a disability."],
    ['details', "Couldn't confirm details", "We couldn't confirm enough details about it, such as a working website or contact information. If you can send us a link, we'd be glad to take another look."],
    ['closed', 'No longer running', "As far as we can tell, it's no longer running."],
    ['other', 'Other (write your own)', '']
  ];

  /** Reject panel for website submissions: pick or write a reason, and choose
   *  whether the submitter gets the "we couldn't add it" email with it. */
  function buildDeclinePanel(label, onReject, onCancel) {
    var box = el('div', 'mt-3 p-4 rounded-lg border');
    box.style.borderColor = 'var(--color-error)';
    box.appendChild(el('p', 'font-semibold mb-2', 'Reject "' + label + '"'));

    var selLabel = el('label', 'block text-sm font-semibold mb-1', 'Reason');
    var sel = el('select', 'filter-select w-full');
    sel.id = 'decline-reason-' + Math.random().toString(36).slice(2, 8);
    selLabel.htmlFor = sel.id;
    DECLINE_REASONS.forEach(function(r) {
      var o = el('option', '', r[1]); o.value = r[0]; sel.appendChild(o);
    });
    box.appendChild(selLabel);
    box.appendChild(sel);

    var txtLabel = el('label', 'block text-sm font-semibold mt-3 mb-1', 'What the email will say (you can change it)');
    var txt = el('textarea', 'form-input w-full');
    txt.rows = 3;
    txt.id = sel.id + '-text';
    txtLabel.htmlFor = txt.id;
    txt.value = DECLINE_REASONS[0][2];
    sel.addEventListener('change', function() {
      var r = DECLINE_REASONS.find(function(x) { return x[0] === sel.value; });
      txt.value = r ? r[2] : '';
      if (sel.value === 'other') txt.focus();
    });
    box.appendChild(txtLabel);
    box.appendChild(txt);

    var notifyWrap = el('label', 'mt-3 flex items-center gap-2 text-sm cursor-pointer');
    var notify = el('input');
    notify.type = 'checkbox';
    notify.checked = true;
    notify.style.width = '18px';
    notify.style.height = '18px';
    notifyWrap.appendChild(notify);
    notifyWrap.appendChild(el('span', 'font-semibold', 'Email the submitter (if they left an email)'));
    box.appendChild(notifyWrap);
    var hint = el('p', 'text-xs mt-1', 'Untick for spam or test submissions.');
    hint.style.color = 'var(--color-text-light)';
    box.appendChild(hint);

    var row = el('div', 'mt-3 flex gap-2 flex-wrap');
    var go = el('button', 'text-sm px-4 py-2 rounded-lg font-semibold text-white', 'Reject');
    go.style.background = 'var(--color-error)';
    var cancel = el('button', 'text-sm px-4 py-2 rounded-lg font-semibold border', 'Cancel');
    [go, cancel].forEach(function(b) { b.type = 'button'; b.style.minHeight = '44px'; });
    function syncLabel() { go.textContent = notify.checked ? 'Reject and email' : 'Reject without email'; }
    notify.addEventListener('change', syncLabel);
    syncLabel();
    go.addEventListener('click', function() {
      var reason = txt.value.trim();
      if (notify.checked && !reason) { toast('Write a reason for the email, or untick "Email the submitter".', true); txt.focus(); return; }
      onReject(notify.checked, reason);
    });
    cancel.addEventListener('click', onCancel);
    row.appendChild(go);
    row.appendChild(cancel);
    box.appendChild(row);
    return box;
  }

  function actOnItem(card, item, action, editedPayload, newsletterFlag, decline) {
    card.style.opacity = '0.5';
    card.querySelectorAll('button').forEach(function(b) { b.disabled = true; });

    var body = { items: [{ id: item.id, file: item.file }] };
    if (editedPayload) body.items[0].payload = editedPayload;
    if (newsletterFlag && action === 'approve') body.items[0].newsletterFlag = true;
    if (decline && action === 'reject' && decline.notify) {
      body.items[0].notify = true;
      body.items[0].reason = decline.reason;
    }

    apiFetch('/' + action, { method: 'POST', body: JSON.stringify(body) }).then(function(data) {
      var failure = (data.failed || []).find(function(f) { return f.id === item.id; });
      if (failure && action === 'approve') {
        throw new Error(failure.reason);
      }
      state.queue.items = state.queue.items.filter(function(i) { return i.id !== item.id; });
      renderQueue();
      state.loadedTabs.newsletter = false; // refresh drafts next time the tab opens
      toast(action === 'approve'
        ? (newsletterFlag
            ? 'Approved and flagged for the newsletter — see the Newsletter tab.'
            : 'Approved — live on the site in a few minutes.')
        : 'Rejected' + ((data.blocked || []).length ? ' and blocklisted.' : '.') +
          (decline && decline.notify
            ? (data.emailTemplateSet !== true && !data.mock
                ? ' No email sent: the “couldn’t add it” Brevo template isn’t set up yet.'
                : ' The submitter will get an email, if they left one.')
            : ''));
    }).catch(function(err) {
      if (err.message === 'Signed out') return;
      card.style.opacity = '';
      card.querySelectorAll('button').forEach(function(b) { b.disabled = false; });
      toast((action === 'approve' ? 'Approve' : 'Reject') + ' failed: ' + err.message, true);
    });
  }

  function approveAll(type, group, button) {
    if (!confirm('Approve all ' + group.length + ' ' + (TYPE_LABELS[type] || type).toLowerCase() + '? They will publish to the live site.')) return;
    button.disabled = true;
    var chunks = [];
    for (var i = 0; i < group.length; i += APPROVE_CHUNK) chunks.push(group.slice(i, i + APPROVE_CHUNK));

    var done = 0, failures = [];
    function next() {
      if (chunks.length === 0) {
        loadQueue();
        toast(failures.length === 0
          ? 'Approved all ' + done + ' items — live in a few minutes.'
          : 'Approved ' + done + '; ' + failures.length + ' failed (' + failures.map(function(f) { return f.reason; }).join(', ') + ')',
          failures.length > 0);
        return;
      }
      var chunk = chunks.shift();
      button.textContent = 'Approving ' + (done + chunk.length) + ' of ' + group.length + '…';
      apiFetch('/approve', {
        method: 'POST',
        body: JSON.stringify({ items: chunk.map(function(i) { return { id: i.id, file: i.file }; }) })
      }).then(function(data) {
        done += (data.approved || []).length;
        failures = failures.concat(data.failed || []);
        next();
      }).catch(function(err) {
        if (err.message === 'Signed out') return;
        failures.push({ reason: err.message });
        next();
      });
    }
    next();
  }

  // ── History ───────────────────────────────────────────────────────────────
  function loadHistory() {
    var panel = byId('panel-history');
    clear(panel);
    panel.appendChild(el('p', 'text-sm', 'Loading…'));

    fetch('/api/site-index.json').then(function(res) {
      if (!res.ok) throw new Error('site index not available');
      return res.json();
    }).then(function(index) {
      applySiteIndex(index);
      renderHistory(index);
    }).catch(function(err) {
      clear(panel);
      panel.appendChild(el('p', 'card p-6', 'Could not load history: ' + err.message));
    });
  }

  function renderHistory(index) {
    var panel = byId('panel-history');
    clear(panel);

    var note = el('p', 'text-xs mb-4', 'Data as of the last site deploy (' + fmtDate(index.generated) + '). Newly approved items appear after the next deploy finishes.');
    note.style.color = 'var(--color-text-light)';
    panel.appendChild(note);

    // Collect dated entries: [weekKey, kind, label, originKey, dateIso]
    var entries = [];
    (index.resources || []).forEach(function(r) {
      var d = r.dateAdded || r.lastScraped;
      var o = r.origin ? (r.origin.detail === 'legacy-backfill' ? 'scraper (pre-tracking)' : r.origin.type) : 'scraper (pre-tracking)';
      entries.push({ date: d, kind: 'resource', label: r.name + ' (' + r.location + ')', origin: o });
    });
    (index.stories || []).forEach(function(s) {
      entries.push({ date: s.addedDate || s.date, kind: 'story', label: s.title, origin: 'scraper' });
    });
    (index.spotlights || []).forEach(function(s) {
      entries.push({ date: s.approvedAt || s.date, kind: 'spotlight', label: s.name, origin: 'scraper' });
    });
    (index.blog || []).forEach(function(b) {
      entries.push({ date: b.date, kind: 'blog', label: b.title, origin: b.autoGenerated ? 'scraper' : 'editor' });
    });

    var byWeek = {};
    entries.forEach(function(entry) {
      var key = isoWeekKey(entry.date);
      if (!key) return;
      (byWeek[key] = byWeek[key] || []).push(entry);
    });

    var weeks = Object.keys(byWeek).sort().reverse().slice(0, 8);
    if (weeks.length === 0) {
      panel.appendChild(el('p', 'card p-6', 'No dated content found yet.'));
      return;
    }

    weeks.forEach(function(weekKey) {
      var weekEntries = byWeek[weekKey];
      var monday = mondayOf(weekEntries[0].date);
      var section = el('section', 'card p-5 mb-4');
      var head = el('div', 'flex items-center justify-between gap-3 flex-wrap mb-2');
      head.appendChild(el('h2', 'text-lg font-bold', 'Week of ' + fmtDate(monday)));
      head.appendChild(el('span', 'text-sm', weekEntries.length + ' added'));
      section.appendChild(head);

      // Origin breakdown chips — the "where is information coming from" view
      var originCounts = {};
      weekEntries.forEach(function(entry) {
        originCounts[entry.origin] = (originCounts[entry.origin] || 0) + 1;
      });
      var chips = el('div', 'flex gap-2 flex-wrap mb-3');
      Object.keys(originCounts).sort().forEach(function(origin) {
        var style = ORIGIN_STYLES[origin] || { bg: 'var(--color-text-light)', label: origin };
        var chip = el('span', 'tag text-white', (style.label || origin) + ': ' + originCounts[origin]);
        chip.style.backgroundColor = style.bg;
        chips.appendChild(chip);
      });
      section.appendChild(chips);

      var details = el('details');
      details.appendChild(el('summary', 'text-sm cursor-pointer font-semibold', 'Show items'));
      var list = el('ul', 'mt-2 text-sm space-y-1');
      weekEntries.slice(0, 100).forEach(function(entry) {
        list.appendChild(el('li', 'break-words', '[' + entry.kind + '] ' + entry.label + ' — ' + entry.origin));
      });
      if (weekEntries.length > 100) {
        list.appendChild(el('li', 'font-semibold', '… and ' + (weekEntries.length - 100) + ' more'));
      }
      details.appendChild(list);
      section.appendChild(details);
      panel.appendChild(section);
    });
  }

  // ── Bulk import ───────────────────────────────────────────────────────────
  var BULK_TARGETS = ['name', 'website', 'description', 'category', 'location', 'area', 'phone', 'cost', 'ageRange', 'tags', '(skip)'];
  var BULK_AUTOMAP = [
    [/name|org|title/i, 'name'], [/url|web|site|link/i, 'website'], [/desc|about|summary/i, 'description'],
    [/categ|type/i, 'category'], [/state|location|region/i, 'location'], [/area|city|county/i, 'area'],
    [/phone|tel/i, 'phone'], [/cost|price|fee/i, 'cost'], [/age/i, 'ageRange'], [/tag/i, 'tags']
  ];

  function renderBulk() {
    var panel = byId('panel-bulk');
    clear(panel);

    var card = el('div', 'card p-6 mb-4');
    card.appendChild(el('h2', 'text-xl font-bold mb-2', 'Bulk Import Resources'));
    card.appendChild(el('p', 'text-sm mb-4', 'Upload a CSV (first row = column headers) or paste rows below, map the columns, fix any flagged values, then queue everything for review.'));

    var fileLabel = el('label', 'block text-sm font-semibold mb-1', 'CSV file');
    fileLabel.htmlFor = 'bulk-file';
    var fileInput = el('input', 'form-input text-sm mb-4 w-full');
    fileInput.type = 'file';
    fileInput.id = 'bulk-file';
    fileInput.accept = '.csv,text/csv';

    var pasteLabel = el('label', 'block text-sm font-semibold mb-1', 'Or paste CSV text');
    pasteLabel.htmlFor = 'bulk-paste';
    var paste = el('textarea', 'form-input text-sm w-full');
    paste.id = 'bulk-paste';
    paste.rows = 5;
    paste.placeholder = 'name,website,category,location,description\nExample Org,https://example.org,respite,Virginia,Weekend respite care';

    var parseBtn = el('button', 'btn-primary text-sm mt-3', 'Parse');
    parseBtn.type = 'button';

    card.appendChild(fileLabel);
    card.appendChild(fileInput);
    card.appendChild(pasteLabel);
    card.appendChild(paste);
    card.appendChild(parseBtn);
    panel.appendChild(card);

    var resultWrap = el('div');
    resultWrap.id = 'bulk-result';
    panel.appendChild(resultWrap);

    function handleParsed(results) {
      if (!results.data || results.data.length === 0) {
        toast('No rows found in that CSV.', true);
        return;
      }
      state.bulk.headers = results.meta.fields || [];
      state.bulk.rows = results.data;
      state.bulk.mapping = {};
      state.bulk.headers.forEach(function(h) {
        var hit = BULK_AUTOMAP.find(function(m) { return m[0].test(h); });
        state.bulk.mapping[h] = hit ? hit[1] : '(skip)';
      });
      renderBulkPreview(resultWrap);
    }

    parseBtn.addEventListener('click', function() {
      var file = fileInput.files && fileInput.files[0];
      if (file) {
        Papa.parse(file, { header: true, skipEmptyLines: true, complete: handleParsed });
      } else if (paste.value.trim()) {
        Papa.parse(paste.value.trim(), { header: true, skipEmptyLines: true, complete: handleParsed });
      } else {
        toast('Choose a CSV file or paste CSV text first.', true);
      }
    });
  }

  function mapRow(row) {
    var item = {};
    state.bulk.headers.forEach(function(h) {
      var target = state.bulk.mapping[h];
      if (!target || target === '(skip)') return;
      var value = (row[h] || '').trim();
      if (target === 'tags') {
        item.tags = value ? value.split(/[;,]/).map(function(s) { return s.trim(); }).filter(Boolean) : [];
      } else {
        item[target] = value;
      }
    });
    return item;
  }

  function validateItem(item) {
    var problems = [];
    if (!item.name) problems.push('missing name');
    if (!item.description) problems.push('missing description');
    if (!item.location) problems.push('missing location');
    else if (state.taxonomies.locations.length && state.taxonomies.locations.indexOf(item.location) === -1) {
      problems.push('unknown location "' + item.location + '"');
    }
    if (!item.category) problems.push('missing category');
    else if (state.taxonomies.categories.length && !state.taxonomies.categories.some(function(c) { return c.value === item.category; })) {
      problems.push('unknown category "' + item.category + '"');
    }
    if (item.website && !/^https?:\/\//.test(item.website)) problems.push('website is not a URL');
    return problems;
  }

  function renderBulkPreview(wrap) {
    clear(wrap);
    var card = el('div', 'card p-6');
    card.appendChild(el('h3', 'text-lg font-bold mb-3', 'Map columns (' + state.bulk.rows.length + ' rows)'));

    var mapGrid = el('div', 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 mb-4');
    state.bulk.headers.forEach(function(h) {
      var wrap2 = el('div');
      var lab = el('label', 'block text-xs font-semibold mb-1', h);
      var sel = el('select', 'filter-select text-sm w-full');
      lab.htmlFor = sel.id = 'map-' + h.replace(/\W+/g, '-');
      BULK_TARGETS.forEach(function(t) {
        var opt = el('option', '', t);
        opt.value = t;
        if (state.bulk.mapping[h] === t) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener('change', function() {
        state.bulk.mapping[h] = sel.value;
        renderBulkPreview(wrap);
      });
      wrap2.appendChild(lab);
      wrap2.appendChild(sel);
      mapGrid.appendChild(wrap2);
    });
    card.appendChild(mapGrid);

    var items = state.bulk.rows.map(mapRow);
    var allProblems = items.map(validateItem);
    var badCount = allProblems.filter(function(p) { return p.length > 0; }).length;

    var tableWrap = el('div', 'overflow-x-auto mb-4');
    var table = el('table', 'w-full text-sm');
    var thead = el('thead');
    var headRow = el('tr');
    ['#', 'name', 'category', 'location', 'website', 'issues'].forEach(function(h) {
      headRow.appendChild(el('th', 'text-left p-2 font-semibold border-b', h));
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = el('tbody');
    items.slice(0, 20).forEach(function(item, i) {
      var tr = el('tr', allProblems[i].length ? '' : '');
      if (allProblems[i].length) tr.style.backgroundColor = '#fef2f2';
      tr.appendChild(el('td', 'p-2 border-b', String(i + 1)));
      tr.appendChild(el('td', 'p-2 border-b', item.name || ''));
      tr.appendChild(el('td', 'p-2 border-b', item.category || ''));
      tr.appendChild(el('td', 'p-2 border-b', item.location || ''));
      tr.appendChild(el('td', 'p-2 border-b break-all', item.website || ''));
      var issueCell = el('td', 'p-2 border-b text-xs', allProblems[i].join('; '));
      issueCell.style.color = 'var(--color-error)';
      tr.appendChild(issueCell);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    if (items.length > 20) {
      tableWrap.appendChild(el('p', 'text-xs', 'Showing first 20 of ' + items.length + ' rows.'));
    }
    card.appendChild(tableWrap);

    var publishWrap = el('label', 'flex items-center gap-2 text-sm mb-4');
    var publishToggle = el('input');
    publishToggle.type = 'checkbox';
    publishWrap.appendChild(publishToggle);
    publishWrap.appendChild(el('span', '', 'Publish immediately (skip the review queue)'));
    card.appendChild(publishWrap);

    var submitBtn = el('button', 'btn-primary', badCount > 0
      ? 'Fix ' + badCount + ' row(s) before importing'
      : 'Import ' + items.length + ' resources');
    submitBtn.type = 'button';
    submitBtn.disabled = badCount > 0;
    submitBtn.addEventListener('click', function() {
      var publish = publishToggle.checked;
      var confirmMsg = publish
        ? 'PUBLISH ' + items.length + ' resources DIRECTLY to the live site (no review)? This cannot be batch-undone.'
        : 'Queue ' + items.length + ' resources for review?';
      if (!confirm(confirmMsg)) return;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Importing…';
      apiFetch('/bulk-import', {
        method: 'POST',
        body: JSON.stringify({ items: items, detail: 'csv-import', publish: publish })
      }).then(function(data) {
        toast(publish
          ? 'Published ' + (data.published || 0) + ' resources.'
          : 'Queued ' + (data.accepted || 0) + ' resources for review.');
        if ((data.errors || []).length) {
          toast((data.errors.length) + ' rows were skipped (' + data.errors[0].reason + '…)', true);
        }
        clear(wrap);
        state.loadedTabs.queue = false; // refresh the queue next time it opens
      }).catch(function(err) {
        if (err.message === 'Signed out') return;
        submitBtn.disabled = false;
        submitBtn.textContent = 'Import ' + items.length + ' resources';
        toast('Import failed: ' + err.message, true);
      });
    });
    card.appendChild(submitBtn);

    wrap.appendChild(card);
  }

  // ── Newsletter drafts ─────────────────────────────────────────────────────
  function loadNewsletter() {
    var panel = byId('panel-newsletter');
    clear(panel);
    panel.appendChild(el('p', 'text-sm', 'Loading newsletter drafts…'));

    apiFetch('/newsletter-drafts').then(function(data) {
      clear(panel);
      var drafts = data.drafts || [];

      var intro = el('p', 'text-sm mb-4',
        'Resources you flagged with "Add to next newsletter". Each has an AI-drafted starter paragraph — edit it, save, then use Compile to copy the whole draft.');
      intro.style.color = 'var(--color-text-light)';
      panel.appendChild(intro);

      if (drafts.length === 0) {
        var empty = el('div', 'card p-8 text-center');
        empty.appendChild(el('div', 'text-4xl mb-3', '📰'));
        empty.appendChild(el('p', 'font-semibold', 'Nothing flagged yet.'));
        empty.appendChild(el('p', 'text-sm mt-2', 'Tick "Add to next newsletter" on a resource in the Review Queue before approving it, and it will appear here.'));
        panel.appendChild(empty);
        return;
      }

      var compileBtn = el('button', 'btn-primary text-sm mb-4', 'Compile draft (' + drafts.length + ' items)');
      compileBtn.type = 'button';
      compileBtn.addEventListener('click', function() { showCompiled(panel, drafts); });
      panel.appendChild(compileBtn);

      drafts.forEach(function(draft) {
        var card = el('article', 'card p-5 mb-3');
        var head = el('div', 'flex items-start justify-between gap-3 flex-wrap');
        var titleWrap = el('div', 'min-w-0');
        titleWrap.appendChild(el('h3', 'font-bold text-lg break-words', (draft.payload && draft.payload.name) || '(untitled)'));
        titleWrap.appendChild(el('p', 'text-xs mt-1', 'Flagged ' + fmtDate(draft.flaggedAt) +
          ((draft.payload && draft.payload.website) ? ' · ' + draft.payload.website : '')));
        head.appendChild(titleWrap);
        card.appendChild(head);

        var lab = el('label', 'block text-xs font-semibold mt-3 mb-1', 'Newsletter paragraph (edit freely)');
        var ta = el('textarea', 'form-input text-sm w-full');
        ta.rows = 4;
        ta.value = draft.paragraph || '';
        lab.htmlFor = ta.id = 'draft-' + draft.id;
        card.appendChild(lab);
        card.appendChild(ta);

        var actions = el('div', 'mt-3 flex gap-2 flex-wrap');
        var saveBtn = el('button', 'btn-primary text-sm', 'Save paragraph');
        var removeBtn = el('button', 'text-sm px-4 py-2 rounded-lg font-semibold border', 'Remove from newsletter');
        removeBtn.style.color = 'var(--color-error)';
        removeBtn.style.borderColor = 'var(--color-error)';
        [saveBtn, removeBtn].forEach(function(b) { b.type = 'button'; b.style.minHeight = '44px'; });

        saveBtn.addEventListener('click', function() {
          saveBtn.disabled = true;
          apiFetch('/newsletter-drafts', {
            method: 'POST',
            body: JSON.stringify({ id: draft.id, paragraph: ta.value.trim() })
          }).then(function() {
            saveBtn.disabled = false;
            toast('Paragraph saved.');
          }).catch(function(err) {
            if (err.message === 'Signed out') return;
            saveBtn.disabled = false;
            toast('Save failed: ' + err.message, true);
          });
        });
        removeBtn.addEventListener('click', function() {
          if (!confirm('Remove "' + ((draft.payload && draft.payload.name) || draft.id) + '" from the newsletter list? (The resource itself stays live on the site.)')) return;
          removeBtn.disabled = true;
          apiFetch('/newsletter-drafts', {
            method: 'POST',
            body: JSON.stringify({ id: draft.id, remove: true })
          }).then(function() {
            card.remove();
            toast('Removed from the newsletter list.');
          }).catch(function(err) {
            if (err.message === 'Signed out') return;
            removeBtn.disabled = false;
            toast('Remove failed: ' + err.message, true);
          });
        });

        actions.appendChild(saveBtn);
        actions.appendChild(removeBtn);
        card.appendChild(actions);
        panel.appendChild(card);
      });
    }).catch(function(err) {
      if (err.message === 'Signed out') return;
      clear(panel);
      var card = el('div', 'card p-6 text-center');
      card.appendChild(el('p', 'mb-4', 'Could not load newsletter drafts: ' + err.message));
      var retry = el('button', 'btn-primary', 'Retry');
      retry.type = 'button';
      retry.addEventListener('click', function() { state.loadedTabs.newsletter = false; activateTab('newsletter'); });
      card.appendChild(retry);
      panel.appendChild(card);
    });
  }

  function showCompiled(panel, drafts) {
    var existing = byId('compiled-draft');
    if (existing) existing.remove();
    var box = el('div', 'card p-5 mb-4');
    box.id = 'compiled-draft';
    box.appendChild(el('h3', 'font-bold mb-2', 'Compiled newsletter draft'));
    var ta = el('textarea', 'form-input text-sm w-full');
    ta.rows = Math.min(20, drafts.length * 5 + 2);
    ta.value = drafts.map(function(d) {
      var name = (d.payload && d.payload.name) || '';
      var site = (d.payload && d.payload.website) ? '\n' + d.payload.website : '';
      return '★ ' + name + '\n' + (d.paragraph || '') + site;
    }).join('\n\n');
    box.appendChild(ta);
    var copyBtn = el('button', 'btn-secondary text-sm mt-2', 'Copy to clipboard');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', function() {
      ta.select();
      document.execCommand('copy');
      toast('Copied — paste it into your newsletter.');
    });
    box.appendChild(copyBtn);
    panel.insertBefore(box, panel.children[2] || null);
  }

  // ── Emails ────────────────────────────────────────────────────────────────
  function loadEmails() {
    var panel = byId('panel-emails');
    clear(panel);
    panel.appendChild(el('p', 'text-sm', 'Loading…'));

    apiFetch('/emails?limit=500').then(function(data) {
      clear(panel);
      if (data.note) {
        panel.appendChild(el('p', 'card p-6', data.note));
        return;
      }
      var contacts = data.contacts || [];

      var chips = el('div', 'flex gap-2 flex-wrap mb-4');
      var confirmed = contacts.filter(function(c) { return c.optIn === 'confirmed'; }).length;
      var monthAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
      var recent = contacts.filter(function(c) { return (c.dateAdded || '') >= monthAgo; }).length;
      [['Total', data.total || contacts.length], ['Opted in', confirmed], ['Added last 30 days', recent]].forEach(function(stat) {
        var chip = el('span', 'tag', stat[0] + ': ' + stat[1]);
        chip.style.backgroundColor = 'var(--color-warm)';
        chip.style.color = 'var(--color-primary)';
        chips.appendChild(chip);
      });
      panel.appendChild(chips);

      var card = el('div', 'card p-4 overflow-x-auto');
      var table = el('table', 'w-full text-sm tabular-nums');
      var thead = el('thead');
      var headRow = el('tr');
      ['Email', 'Date added', 'Source', 'Status'].forEach(function(h) {
        headRow.appendChild(el('th', 'text-left p-2 font-semibold border-b', h));
      });
      thead.appendChild(headRow);
      table.appendChild(thead);
      var tbody = el('tbody');
      contacts.forEach(function(c) {
        var tr = el('tr');
        tr.appendChild(el('td', 'p-2 border-b break-all', c.email));
        tr.appendChild(el('td', 'p-2 border-b whitespace-nowrap', fmtDate(c.dateAdded)));
        tr.appendChild(el('td', 'p-2 border-b', c.source || ''));
        tr.appendChild(el('td', 'p-2 border-b', c.optIn || ''));
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      card.appendChild(table);
      panel.appendChild(card);
    }).catch(function(err) {
      if (err.message === 'Signed out') return;
      clear(panel);
      panel.appendChild(el('p', 'card p-6', 'Could not load contacts: ' + err.message));
    });
  }

  // ── AI search: test questions ─────────────────────────────────────────────
  // Runs the team's own test questions through the real AI (POST /search-test,
  // admin sign-in) and shows what a visitor would see, using the same matching
  // as the Resources page (src/js/aiSearch.js): best matches by name 3 /
  // tags 2 / description 1, then each category, in-state before national.
  function searchTestCard() {
    var cardEl = el('div', 'card p-4 mb-4');
    cardEl.appendChild(el('h2', 'text-lg font-bold mb-1', 'Try test questions'));
    cardEl.appendChild(el('p', 'text-sm mb-2',
      'Paste one question per line (numbers at the start are fine) and click Run. Each one goes through the real AI ' +
      '(about 2 to 3 cents each, from the same daily budget). You see what a visitor would see. Up to 40 at a time; ' +
      'these runs are counted apart from real searches.'));
    var box = el('textarea', 'form-input w-full text-sm');
    box.rows = 8;
    box.placeholder = '1. My daughter was just diagnosed with a rare genetic disorder, where do I go from here?\n2. I am spent and overwhelmed. What kind of respite options are available in Virginia?';
    box.setAttribute('aria-label', 'Test questions, one per line');
    cardEl.appendChild(box);
    var row = el('div', 'flex items-center gap-3 mt-2');
    var btn = el('button', 'btn-primary', 'Run test questions');
    btn.type = 'button';
    var status = el('span', 'text-sm');
    row.appendChild(btn);
    row.appendChild(status);
    cardEl.appendChild(row);
    var out = el('div', 'mt-4');
    cardEl.appendChild(out);

    btn.addEventListener('click', function() {
      var questions = box.value.split(/\r?\n/).map(function(line) {
        return line.replace(/^\s*\d+\s*[.)]\s*/, '').trim();
      }).filter(function(line) { return line.length >= 3; });
      if (!questions.length) { status.textContent = 'Paste at least one question.'; return; }
      if (questions.length > 40) { status.textContent = 'Please run at most 40 at a time.'; return; }
      btn.disabled = true;
      status.textContent = 'Running ' + questions.length + ' question' + (questions.length === 1 ? '' : 's') +
        '… this takes about ' + Math.max(10, Math.round(questions.length * 1.5)) + ' seconds.';
      clear(out);
      apiFetch('/search-test', { method: 'POST', body: JSON.stringify({ questions: questions }) }).then(function(run) {
        if (run.error) { status.textContent = run.error; return; }
        status.textContent = 'Done: ' + run.results.length + ' questions, about $' + Number(run.costUSD || 0).toFixed(2) + '.';
        run.results.forEach(function(r, i) { out.appendChild(testResult(r, i + 1)); });
      }).catch(function(err) {
        if (err.message === 'Signed out') return;
        status.textContent = 'Could not run the questions: ' + err.message;
      }).then(function() { btn.disabled = false; });
    });
    return cardEl;
  }

  function testNames(rows) {
    var ul = el('ul', 'list-disc pl-5 text-sm');
    rows.forEach(function(r) {
      var where = r.a && r.l ? r.a + ', ' + r.l : (r.a || r.l);
      ul.appendChild(el('li', '', r.n + (where ? ' (' + where + ')' : '')));
    });
    return ul;
  }

  // Shows one test question exactly as the worker answered it: the same
  // summary and listings a visitor would get.
  function testResult(r, n) {
    var box = el('div', 'border-t py-3');
    box.appendChild(el('p', 'font-semibold', n + '. ' + r.q));
    if (!r.ok) {
      box.appendChild(el('p', 'text-sm', r.error || 'No answer.'));
      return box;
    }
    var flags = [];
    if (r.crisis) flags.push('Shows the 911 / 988 box');
    if (r.offTopic) flags.push('Treated as off-topic (no listings, a gentle nudge instead)');
    if (r.gap) flags.push('Nothing matched: would be added to Gaps as "' + r.gap + '"');
    if (flags.length) {
      var f = el('p', 'text-sm font-semibold', flags.join(' · '));
      f.style.color = 'var(--color-secondary)';
      box.appendChild(f);
    }
    var listings = r.listings || { best: [], categories: {} };
    var labels = {};
    (listings.best || []).concat.apply([], Object.keys(listings.categories || {}).map(function(k) { return listings.categories[k].rows; }))
      .forEach(function(row) { if (row.u) labels[row.u.split('/')[2]] = row.cl; });
    var picked = [];
    picked.push('Categories: ' + (r.categories.length ? r.categories.map(function(c) { return labels[c] || c; }).join(', ') : 'none'));
    picked.push('Search words: ' + (r.keywords && r.keywords.length ? r.keywords.join(', ') : 'none'));
    picked.push('Place: ' + ([r.place, r.state].filter(Boolean).join(', ') || 'none given'));
    box.appendChild(el('p', 'text-xs mb-1', picked.join(' · ')));
    if (r.offTopic) return box;

    if (r.summary) {
      var sum = el('div', 'text-sm p-3 my-2 rounded');
      sum.style.background = 'var(--color-warm)';
      sum.appendChild(el('p', 'font-semibold mb-1', 'Suggested starting points'));
      sum.appendChild(el('p', '', r.summary));
      if (r.guides && r.guides.length) {
        sum.appendChild(el('p', 'text-xs mt-1', 'Guide links: ' + r.guides.map(function(g) { return g.label; }).join(', ')));
      }
      box.appendChild(sum);
    }
    if (listings.best && listings.best.length) {
      box.appendChild(el('p', 'text-sm font-semibold mt-1', 'Best matches:'));
      box.appendChild(testNames(listings.best));
    }
    Object.keys(listings.categories || {}).forEach(function(slug) {
      var c = listings.categories[slug];
      var head = (labels[slug] || slug) + ': ' + (r.state ? c.local + ' in ' + r.state + ', ' : '') + c.national + ' national';
      box.appendChild(el('p', 'text-sm font-semibold mt-1', head));
      if (c.rows.length) box.appendChild(testNames(c.rows.slice(0, 3)));
      else box.appendChild(el('p', 'text-sm', 'Nothing to show here yet.'));
    });
    return box;
  }

  // Needs that searches couldn't match, written by the AI with nothing that
  // identifies anyone (never the words people typed), this month and last.
  function gapsCard(gaps) {
    var c = el('div', 'card p-4 mb-4');
    c.appendChild(el('h2', 'text-lg font-bold mb-1', 'Gaps: what people looked for and didn\'t find'));
    c.appendChild(el('p', 'text-sm mb-2',
      'When an AI search finds nothing that matches, the AI writes a short, anonymous description of the need and it is counted here. ' +
      'Never the words people typed, and never crisis or off-topic searches. This month and last month.'));
    if (!gaps || !gaps.length) {
      c.appendChild(el('p', 'text-sm', 'No gaps recorded yet.'));
      return c;
    }
    var table = el('table', 'w-full text-sm');
    var head = el('tr');
    ['Times', 'What they were looking for', 'Last seen'].forEach(function(h) {
      head.appendChild(el('th', 'text-left p-2 font-semibold border-b', h));
    });
    var thead = el('thead');
    thead.appendChild(head);
    table.appendChild(thead);
    var tbody = el('tbody');
    gaps.slice(0, 50).forEach(function(g) {
      var tr = el('tr');
      tr.appendChild(el('td', 'p-2 border-b tabular-nums', String(g.count)));
      tr.appendChild(el('td', 'p-2 border-b', g.label));
      tr.appendChild(el('td', 'p-2 border-b whitespace-nowrap', fmtDate(g.last)));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    c.appendChild(table);
    return c;
  }

  // ── AI search counts ──────────────────────────────────────────────────────
  // Daily counts only: the worker never stores what people type.
  var FALLBACK_LABELS = {
    limit: 'Reached their daily limit', budget: 'Daily budget used up', botcheck: 'Failed the bot check',
    error: 'AI error', unavailable: 'Not set up', off: 'Switched off', signin: 'Needs sign-in'
  };

  function loadSearchStats() {
    var panel = byId('panel-search');
    clear(panel);
    panel.appendChild(el('p', 'text-sm', 'Loading…'));

    apiFetch('/search-stats?days=14').then(function(data) {
      clear(panel);
      var s = data.settings || {};
      var days = data.days || [];

      var intro = el('div', 'card p-4 mb-4 text-sm');
      intro.appendChild(el('p', 'mb-1', 'AI search counts for the last 14 days. Days run midnight to midnight UTC (7pm to 7pm Eastern). What people type is never stored.'));
      intro.appendChild(el('p', '', 'Limit: ' + s.limit + ' AI searches per visitor per day · Daily budget: $' +
        Number(s.budgetUSD || 0).toFixed(2) + ' · Model: ' + (s.model || '?') + ' · ' + (s.enabled ? 'Switched on' : 'Switched off')));
      if (data.note) intro.appendChild(el('p', 'mt-2 font-semibold', data.note));
      if (data.keys && (!data.keys.search || !data.keys.turnstile)) {
        intro.appendChild(el('p', 'mt-2 font-semibold', 'Missing on the worker: ' +
          [!data.keys.search && 'ANTHROPIC_SEARCH_API_KEY', !data.keys.turnstile && 'TURNSTILE_SECRET_KEY'].filter(Boolean).join(', ')));
      }
      panel.appendChild(intro);
      panel.appendChild(gapsCard(data.gaps));
      panel.appendChild(searchTestCard());

      var total = { searches: 0, found: 0, spend: 0 };
      days.forEach(function(d) {
        total.searches += d.searches || 0;
        total.found += d.found || 0;
        total.spend += d.spendUSD || 0;
      });
      var chips = el('div', 'flex gap-2 flex-wrap mb-4');
      [['AI searches, 14 days', total.searches], ['Showed results', total.found],
       ['Estimated spend, 14 days', '$' + total.spend.toFixed(2)]].forEach(function(stat) {
        var chip = el('span', 'tag', stat[0] + ': ' + stat[1]);
        chip.style.backgroundColor = 'var(--color-warm)';
        chip.style.color = 'var(--color-primary)';
        chips.appendChild(chip);
      });
      panel.appendChild(chips);

      var card = el('div', 'card p-4 overflow-x-auto');
      var table = el('table', 'w-full text-sm tabular-nums');
      var headRow = el('tr');
      ['Day', 'AI searches', 'Showed results', 'No results', 'Crisis wording', 'Off-topic',
       'Estimated spend', 'Fell back to keyword search', 'Top categories'].forEach(function(h) {
        headRow.appendChild(el('th', 'text-left p-2 font-semibold border-b', h));
      });
      var thead = el('thead');
      thead.appendChild(headRow);
      table.appendChild(thead);
      var tbody = el('tbody');
      days.forEach(function(d) {
        var tr = el('tr');
        var fb = Object.keys(d.fallbacks || {}).map(function(k) {
          return (FALLBACK_LABELS[k] || k) + ': ' + d.fallbacks[k];
        }).join(', ');
        var cats = Object.keys(d.categories || {}).sort(function(a, b) {
          return d.categories[b] - d.categories[a];
        }).slice(0, 4).map(function(k) { return k + ' (' + d.categories[k] + ')'; }).join(', ');
        [fmtDate(d.day), d.searches || 0, d.found || 0, d.notFound || 0, d.crisis || 0, d.offTopic || 0,
         '$' + Number(d.spendUSD || 0).toFixed(2), fb || '—', cats || '—'].forEach(function(v, i) {
          tr.appendChild(el('td', 'p-2 border-b' + (i === 0 ? ' whitespace-nowrap' : ''), String(v)));
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      card.appendChild(table);
      panel.appendChild(card);
    }).catch(function(err) {
      if (err.message === 'Signed out') return;
      clear(panel);
      panel.appendChild(el('p', 'card p-6', 'Could not load search counts: ' + err.message));
    });
  }

  // ── Links (monthly link check) ────────────────────────────────────────────
  // scripts/check-links.js runs on the 1st of each month (GitHub Action
  // link-check.yml) and writes pending/link-check/latest.json. Each problem gets
  // a decision here; the worker applies "update" and "remove" to the live
  // directory straight away and records the rest in decisions.json.

  var linkState = { report: null, decisions: {}, filter: 'open' };

  var LINK_VERDICTS = {
    broken: ['Broken', 'The page or the whole website is gone.'],
    moved: ['Goes to a different website', 'Often a merger or a new name, so the listing should point at the new address. Sometimes the old domain has been taken over by someone else entirely.'],
    unreachable: ['Couldn\'t reach', 'Timed out, a server error or a security-certificate problem on two tries. Open it yourself: some of these are temporary.'],
    blocked: ['Couldn\'t check automatically', 'These sites turn away automated checks. They are almost always fine; open one if it looks doubtful.']
  };
  var LINK_DECISION_TEXT = {
    fixed: 'Link updated', remove: 'Listing removed', fine: 'Link is fine',
    research: 'Needs research', decide: 'Needs a team decision', handled: 'Fixed by hand / edited'
  };
  var LINK_FIELD_TEXT = {
    website: 'Website', source: 'Source link', appStore: 'App Store link', playStore: 'Google Play link'
  };

  function linkBucket(issue) {
    var d = linkState.decisions[issue.id];
    if (d && d.url === issue.url) {
      if (d.decision === 'research') return 'research';
      if (d.decision === 'decide') return 'decide';
      return 'done';
    }
    return issue.verdict === 'blocked' ? 'blocked' : 'open';
  }

  function updateLinksBadge() {
    var badge = byId('links-count-badge');
    if (!badge || !linkState.report) return;
    var n = linkState.report.issues.filter(function (i) {
      var b = linkBucket(i);
      return b === 'open' || b === 'decide';
    }).length;
    badge.textContent = n;
    badge.hidden = n === 0;
  }

  function loadLinks() {
    var panel = byId('panel-links');
    clear(panel);
    var status = el('p', 'text-sm');
    status.style.color = 'var(--color-text-light)';
    status.textContent = 'Loading the latest link check...';
    panel.appendChild(status);

    apiFetch('/link-check').then(function (data) {
      linkState.report = data.report;
      linkState.decisions = data.decisions || {};
      if (data.people && data.people.length) crPeople = data.people;
      renderLinks();
    }).catch(function (err) {
      if (err.message === 'Signed out') return;
      clear(panel);
      panel.appendChild(el('p', 'card p-6', 'Could not load the link check: ' + err.message));
    });
  }

  function renderLinks() {
    var panel = byId('panel-links');
    clear(panel);
    var report = linkState.report;

    var intro = el('div', 'card p-5 mb-6');
    intro.appendChild(el('h2', 'text-lg font-bold mb-1', 'Link check'));
    var how = el('p', 'text-sm mb-2');
    how.style.color = 'var(--color-text-light)';
    how.textContent = 'Every link on the site is checked automatically on the 1st of each month, and an email goes out when the results are in. Pick a decision for each problem below. "Update link" and "Remove listing" change the live site straight away (it takes a few minutes to show).';
    intro.appendChild(how);

    if (!report) {
      intro.appendChild(el('p', 'text-sm font-semibold', 'The first check hasn\'t run yet. It will run on the 1st of next month.'));
      panel.appendChild(intro);
      return;
    }
    var t = report.totals || {};
    intro.appendChild(el('p', 'text-sm',
      'Last checked ' + fmtDate(report.runAt) + ': ' + (t.checked || 0).toLocaleString() + ' links. ' +
      (t.suppressed ? t.suppressed + ' marked "Link is fine" earlier are hidden. ' : '') +
      'Social media links are not checked, because those sites block automated checks.'));

    var whoRow = el('div', 'flex flex-wrap items-center gap-2 mt-3');
    var whoLabel = el('label', 'text-sm font-semibold', 'You are:');
    whoLabel.setAttribute('for', 'links-who');
    var who = personSelect('links-who', crMe(), 'Choose your name');
    who.addEventListener('change', function () { crSetMe(who.value); });
    whoRow.appendChild(whoLabel);
    whoRow.appendChild(who);
    intro.appendChild(whoRow);
    panel.appendChild(intro);

    var counts = { open: 0, decide: 0, research: 0, blocked: 0, done: 0 };
    report.issues.forEach(function (i) { counts[linkBucket(i)]++; });

    var chips = el('div', 'flex flex-wrap gap-2 mb-5');
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', 'Show');
    [
      ['open', 'Needs a decision'], ['decide', 'Team decision needed'], ['research', 'Being researched'],
      ['blocked', 'Couldn\'t check automatically'], ['done', 'Decided']
    ].forEach(function (c) {
      var b = el('button', 'px-3 py-1 rounded-full text-sm font-semibold border', c[1] + ' (' + counts[c[0]] + ')');
      b.type = 'button';
      var on = linkState.filter === c[0];
      b.setAttribute('aria-pressed', String(on));
      b.style.borderColor = 'var(--color-primary)';
      b.style.backgroundColor = on ? 'var(--color-primary)' : 'white';
      b.style.color = on ? 'white' : 'var(--color-primary)';
      b.addEventListener('click', function () { linkState.filter = c[0]; renderLinks(); });
      chips.appendChild(b);
    });
    panel.appendChild(chips);

    var shown = report.issues.filter(function (i) { return linkBucket(i) === linkState.filter; });
    if (!shown.length) {
      panel.appendChild(el('p', 'card p-6 text-sm', linkState.filter === 'open'
        ? 'Nothing waiting for a decision. Nice.' : 'Nothing here.'));
    }
    ['broken', 'moved', 'unreachable', 'blocked'].forEach(function (v) {
      var group = shown.filter(function (i) { return i.verdict === v; });
      if (!group.length) return;
      panel.appendChild(el('h3', 'text-base font-bold mb-1', LINK_VERDICTS[v][0] + ' (' + group.length + ')'));
      var note = el('p', 'text-sm mb-3', LINK_VERDICTS[v][1]);
      note.style.color = 'var(--color-text-light)';
      panel.appendChild(note);
      var list = el('div', 'flex flex-col gap-3 mb-8');
      group.forEach(function (i) { list.appendChild(linkIssueCard(i)); });
      panel.appendChild(list);
    });
    updateLinksBadge();
  }

  function externalLink(url, text) {
    var a = el('a', 'underline break-all', text || url);
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.style.color = 'var(--color-primary)';
    return a;
  }

  function linkIssueCard(issue) {
    var card = el('div', 'card p-4');
    var r = issue.resource;
    var d = linkState.decisions[issue.id];
    if (d && d.url !== issue.url) d = null;

    var head = el('div', 'flex flex-wrap items-center gap-2 mb-1');
    if (r) {
      var title = externalLink('/resources/' + (r.category || '') + '/?q=' + encodeURIComponent(r.name), r.name);
      title.className = 'font-bold underline';
      title.title = 'Open the listing on the site';
      head.appendChild(title);
      if (r.location) head.appendChild(el('span', 'tag', r.location));
    } else {
      head.appendChild(el('span', 'font-bold', 'Link in a page or post'));
    }
    card.appendChild(head);

    var line = el('p', 'text-sm');
    line.appendChild(document.createTextNode((r ? (LINK_FIELD_TEXT[r.field] || r.field.replace('socials.', '') + ' profile') : 'Link') + ': '));
    line.appendChild(externalLink(issue.url));
    card.appendChild(line);

    var why = el('p', 'text-sm font-semibold mt-1', issue.reason);
    why.style.color = issue.verdict === 'broken' ? 'var(--color-error)' : 'var(--color-secondary)';
    card.appendChild(why);

    if (issue.verdict === 'moved' && issue.finalUrl) {
      var lands = el('p', 'text-sm');
      lands.appendChild(document.createTextNode('Now lands on: '));
      lands.appendChild(externalLink(issue.finalUrl));
      card.appendChild(lands);
    }
    if (issue.homeOk === true) card.appendChild(el('p', 'text-sm', 'The site\'s home page still works, so the page has probably just moved.'));
    if (issue.homeOk === false) card.appendChild(el('p', 'text-sm', 'The site\'s home page doesn\'t load either.'));
    if (issue.pages && issue.pages.length) {
      var on = el('p', 'text-sm');
      on.appendChild(document.createTextNode('Appears on: '));
      issue.pages.forEach(function (p, n) {
        if (n) on.appendChild(document.createTextNode(', '));
        on.appendChild(externalLink(p));
      });
      card.appendChild(on);
    }
    var since = el('p', 'text-xs mt-1', 'First reported ' + fmtDate(issue.firstSeen));
    since.style.color = 'var(--color-text-light)';
    card.appendChild(since);

    if (d) {
      var box = el('div', 'mt-3 p-3 rounded text-sm');
      box.style.backgroundColor = 'var(--color-warm)';
      box.appendChild(el('p', 'font-semibold', (LINK_DECISION_TEXT[d.decision] || d.decision) + ', by ' + d.by + ' on ' + fmtDate(d.at)));
      if (d.decision === 'fixed') {
        var nu = el('p', '');
        if (d.newUrl) { nu.appendChild(document.createTextNode('New link: ')); nu.appendChild(externalLink(d.newUrl)); }
        else nu.textContent = 'The link was taken off the listing.';
        box.appendChild(nu);
      }
      if (d.note) box.appendChild(el('p', 'whitespace-pre-wrap', d.note));
      card.appendChild(box);
    }

    var applied = d && (d.decision === 'fixed' || d.decision === 'remove');
    if (!applied) card.appendChild(linkActions(issue, d));
    return card;
  }

  function linkActions(issue, current) {
    var wrap = el('div', 'mt-3');
    var row = el('div', 'flex flex-wrap gap-2');
    var form = el('div', 'mt-3');
    var r = issue.resource;
    var editBtn = null;

    function btn(label, onClick, primary) {
      var b = el('button', primary ? 'btn-primary text-sm px-3 py-1' : 'btn-secondary text-sm px-3 py-1', label);
      b.type = 'button';
      b.addEventListener('click', onClick);
      row.appendChild(b);
      return b;
    }

    if (r) {
      btn('Update link', function () { showUrlForm(); }, true);
      editBtn = btn('Edit listing', function () { toggleEditor(); });
      btn('Remove listing', function (e) {
        if (!confirm('Remove "' + r.name + '" from the directory? It will also be blocked so the scrapers never add it back.')) return;
        decideLink(issue, { decision: 'remove' }, e.target);
      });
    } else {
      btn('Fixed by hand', function (e) { decideLink(issue, { decision: 'handled' }, e.target); }, true);
    }
    btn('Link is fine', function (e) { decideLink(issue, { decision: 'fine' }, e.target); });
    btn('Needs research', function () { showNoteForm('research', 'What needs looking into? (for example "Call them to ask if the program still runs")'); });
    btn('Needs a team decision', function () { showNoteForm('decide', 'What should the team decide? The team gets an email.'); });
    if (current) btn('Clear mark', function (e) { decideLink(issue, { decision: 'clear' }, e.target); });

    // The whole listing in the Edit Live form, for when more than the link is
    // out of date (new name, phone, description).
    function toggleEditor() {
      if (form.getAttribute('data-editor') === '1') {
        clear(form); form.removeAttribute('data-editor'); editBtn.textContent = 'Edit listing'; return;
      }
      var who = byId('links-who');
      if (!who || !who.value) {
        toast('Choose your name at the top first, so the team knows who decided.', true);
        if (who) who.focus();
        return;
      }
      clear(form);
      editBtn.disabled = true;
      editBtn.textContent = 'Loading...';
      apiFetch('/live-resource?file=' + encodeURIComponent(r.file) + '&name=' + encodeURIComponent(r.name))
        .then(function (data) {
          editBtn.disabled = false;
          editBtn.textContent = 'Close editor';
          form.setAttribute('data-editor', '1');
          renderLiveEditForm(form, data.file, data.resource, {
            onSaved: function (edited) {
              var now = r.field.indexOf('socials.') === 0
                ? (edited.socials || {})[r.field.slice(8)] : edited[r.field];
              if (now === issue.url) {
                toast('Saved. The reported link is unchanged, so pick a decision for it too.');
                return;
              }
              decideLink(issue, { decision: 'handled',
                note: 'Listing edited in full' + (now ? '; link is now ' + now : '; link removed') }, editBtn);
            },
            onDeleted: function () {
              decideLink(issue, { decision: 'handled', note: 'Listing deleted from the editor' }, editBtn);
            }
          });
        })
        .catch(function (err) {
          if (err.message === 'Signed out') return;
          editBtn.disabled = false;
          editBtn.textContent = 'Edit listing';
          toast(err.message || 'Could not load that listing', true);
        });
    }

    function showUrlForm() {
      form.removeAttribute('data-editor');
      if (editBtn) editBtn.textContent = 'Edit listing';
      clear(form);
      var id = 'link-new-' + issue.id;
      var label = el('label', 'block text-sm font-semibold mb-1', 'New web address');
      label.setAttribute('for', id);
      var input = el('input', 'form-input w-full');
      input.id = id;
      input.type = 'url';
      input.placeholder = 'https://www.example.org';
      input.value = issue.verdict === 'moved' && issue.finalUrl ? issue.finalUrl : '';
      form.appendChild(label);
      form.appendChild(input);
      if (r.field !== 'website') {
        var hint = el('p', 'text-xs mt-1', 'Leave it empty to take this link off the listing and keep everything else.');
        hint.style.color = 'var(--color-text-light)';
        form.appendChild(hint);
      }
      var save = el('button', 'btn-primary text-sm px-3 py-1 mt-2', 'Save new link');
      save.type = 'button';
      save.addEventListener('click', function () { decideLink(issue, { decision: 'fixed', newUrl: input.value.trim() }, save); });
      form.appendChild(save);
      input.focus();
    }

    function showNoteForm(decision, prompt) {
      form.removeAttribute('data-editor');
      if (editBtn) editBtn.textContent = 'Edit listing';
      clear(form);
      var id = 'link-note-' + issue.id;
      var label = el('label', 'block text-sm font-semibold mb-1', prompt);
      label.setAttribute('for', id);
      var ta = el('textarea', 'form-input w-full');
      ta.id = id;
      ta.rows = 2;
      if (current && current.note) ta.value = current.note;
      form.appendChild(label);
      form.appendChild(ta);
      var save = el('button', 'btn-primary text-sm px-3 py-1 mt-2', 'Save');
      save.type = 'button';
      save.addEventListener('click', function () { decideLink(issue, { decision: decision, note: ta.value.trim() }, save); });
      form.appendChild(save);
      ta.focus();
    }

    wrap.appendChild(row);
    wrap.appendChild(form);
    return wrap;
  }

  function decideLink(issue, choice, button) {
    var who = byId('links-who');
    if (!who || !who.value) {
      toast('Choose your name at the top first, so the team knows who decided.', true);
      if (who) who.focus();
      return;
    }
    if ((choice.decision === 'research' || choice.decision === 'decide') && !choice.note) {
      toast('Add a short note first.', true);
      return;
    }
    button.disabled = true;
    var body = Object.assign({ id: issue.id, by: who.value }, choice);
    apiFetch('/link-check/decide', { method: 'POST', body: JSON.stringify(body) }).then(function (data) {
      if (choice.decision === 'clear') delete linkState.decisions[issue.id];
      else linkState.decisions[issue.id] = data.decision;
      if (data.newUrlCheck && !data.newUrlCheck.ok) {
        toast('Saved, but the new link did not load when we tried it. Please open it and check it.', true);
      } else {
        toast({ fixed: 'Link updated on the live site.', remove: 'Listing removed from the site.',
          decide: 'Saved. The team has been emailed.', clear: 'Mark cleared.' }[choice.decision] || 'Saved.');
      }
      renderLinks();
    }).catch(function (err) {
      if (err.message === 'Signed out') return;
      button.disabled = false;
      toast(err.message, true);
    });
  }

  // ── Boot ──────────────────────────────────────────────────────────────────
  document.addEventListener('DOMContentLoaded', function() {
    byId('sign-in-btn').addEventListener('click', signIn);
    byId('pat-btn').addEventListener('click', function() {
      acceptToken(byId('pat-input').value.trim());
    });
    byId('sign-out-btn').addEventListener('click', function() { signOut(); });

    TABS.forEach(function(t) {
      byId('tab-' + t).addEventListener('click', function() { activateTab(t); });
    });
    // Keyboard arrows on the tablist
    document.querySelector('[role="tablist"]').addEventListener('keydown', function(e) {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      var current = TABS.findIndex(function(t) { return byId('tab-' + t).getAttribute('aria-selected') === 'true'; });
      var next = (current + (e.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length;
      activateTab(TABS[next]);
      byId('tab-' + TABS[next]).focus();
    });

    if (MOCK) {
      state.user = { login: 'mock-admin', avatar_url: '' };
      state.token = 'mock';
      showApp();
    } else if (state.token) {
      acceptToken(state.token);
    }
  });

  // ── Edit Live (C1) ────────────────────────────────────────────────────────
  // The review queue only ever handled items on their way IN. Fixing a typo in
  // one of ~1,400 published resources meant editing JSON by hand. Candidates
  // come from the site's own /search-index.json (cheap, cached); only the one
  // file holding the chosen resource is read from the GitHub API.

  var liveIndex = null;

  function liveTargetFile(location) {
    if (!location || location === 'National') return 'src/_data/resources/national.json';
    if (location === 'Northern Virginia') return 'src/_data/resources/states/VA.json';
    if (location === 'Portland' || location === 'Portland, OR') return 'src/_data/resources/states/OR.json';
    var map = state.taxonomies && state.taxonomies.stateCodes;
    var code = map && map[location];
    return code ? 'src/_data/resources/states/' + code + '.json'
                : 'src/_data/resources/national.json';
  }

  function renderLiveEditor() {
    var panel = byId('panel-live');
    clear(panel);

    var intro = el('p', 'text-sm mb-4');
    intro.style.color = 'var(--color-text-light)';
    intro.textContent = 'Search everything already published, then edit it in place. Changes go live within a couple of minutes.';
    panel.appendChild(intro);

    var input = el('input', 'form-input text-sm w-full mb-4');
    input.type = 'search';
    input.id = 'live-search';
    input.placeholder = 'Search published resources by name...';
    input.setAttribute('aria-label', 'Search published resources');
    panel.appendChild(input);

    var results = el('div', 'flex flex-col gap-2');
    results.id = 'live-results';
    panel.appendChild(results);

    var status = el('p', 'text-sm mt-3');
    status.id = 'live-status';
    status.style.color = 'var(--color-text-light)';
    panel.appendChild(status);

    function ensureIndex() {
      if (liveIndex) return Promise.resolve(liveIndex);
      status.textContent = 'Loading the directory...';
      return fetch('/search-index.json')
        .then(function (r) { return r.json(); })
        .then(function (d) { liveIndex = d; status.textContent = ''; return d; })
        .catch(function () {
          status.textContent = 'Could not load the directory index.';
          return [];
        });
    }

    var debounce;
    input.addEventListener('input', function () {
      clearTimeout(debounce);
      debounce = setTimeout(function () {
        var term = input.value.trim().toLowerCase();
        clear(results);
        if (term.length < 2) { status.textContent = ''; return; }
        ensureIndex().then(function (index) {
          var hits = index.filter(function (r) {
            return (r.n || '').toLowerCase().indexOf(term) !== -1;
          }).slice(0, 25);
          status.textContent = hits.length
            ? hits.length + ' match' + (hits.length === 1 ? '' : 'es')
            : 'No published resource matches that.';
          hits.forEach(function (hit) { results.appendChild(liveResultRow(hit)); });
        });
      }, 150);
    });
    input.focus();
  }

  function liveResultRow(hit) {
    var card = el('div', 'card p-4');
    var head = el('div', 'flex flex-wrap items-center justify-between gap-2');

    var left = el('div');
    left.appendChild(el('p', 'font-semibold text-sm', hit.n));
    var place = [hit.a, hit.l].filter(Boolean).join(', ');
    if (place) {
      var sub = el('p', 'text-xs', place);
      sub.style.color = 'var(--color-text-light)';
      left.appendChild(sub);
    }
    head.appendChild(left);

    var btn = el('button', 'btn-primary text-xs', 'Edit');
    head.appendChild(btn);
    card.appendChild(head);

    var body = el('div');
    card.appendChild(body);

    btn.addEventListener('click', function () {
      if (body.firstChild) { clear(body); btn.textContent = 'Edit'; return; }
      btn.disabled = true;
      btn.textContent = 'Loading...';
      var file = liveTargetFile(hit.l);
      apiFetch('/live-resource?file=' + encodeURIComponent(file) + '&name=' + encodeURIComponent(hit.n))
        .then(function (data) {
          btn.disabled = false;
          btn.textContent = 'Close';
          renderLiveEditForm(body, data.file, data.resource);
        })
        .catch(function (err) {
          btn.disabled = false;
          btn.textContent = 'Edit';
          toast(err.message || 'Could not load that resource', true);
        });
    });

    return card;
  }

  // hooks (optional): onSaved(editedResource), onDeleted() - used by the Links tab
  // to record a decision when a listing is edited from there.
  function renderLiveEditForm(container, file, resource, hooks) {
    hooks = hooks || {};
    clear(container);
    var item = {
      id: 'live-' + Math.random().toString(36).slice(2, 8),
      type: 'resource',
      payload: resource
    };
    var wrap = el('div');
    wrap.appendChild(buildEditForm(item));

    var actions = el('div', 'flex flex-wrap gap-2 mt-3');
    var save = el('button', 'btn-primary text-xs', 'Save changes');
    var remove = el('button', 'btn-secondary text-xs', 'Delete resource');
    remove.style.borderColor = 'var(--color-secondary)';
    remove.style.color = 'var(--color-secondary)';
    var note = el('span', 'text-xs self-center');
    note.style.color = 'var(--color-text-light)';
    note.textContent = 'Live 1-2 minutes after saving.';
    actions.appendChild(save);
    actions.appendChild(remove);
    actions.appendChild(note);
    wrap.appendChild(actions);
    container.appendChild(wrap);

    remove.addEventListener('click', function () {
      deleteLiveResource(file, resource.name, remove, function () {
        clear(container);
        var gone = el('p', 'text-sm mt-2', 'Removed from the site.');
        gone.style.color = 'var(--color-text-light)';
        container.appendChild(gone);
        if (hooks.onDeleted) hooks.onDeleted();
      });
    });

    save.addEventListener('click', function () {
      var edited = collectEdits(wrap, item);
      if (!edited || !edited.name) { toast('A resource needs a name', true); return; }
      save.disabled = true;
      save.textContent = 'Saving...';
      apiFetch('/live-resource', {
        method: 'POST',
        body: JSON.stringify({ file: file, originalName: resource.name, resource: edited })
      }).then(function () {
        save.textContent = 'Saved';
        toast('Saved - live in a minute or two');
        liveIndex = null; // the cached index is now stale
        if (hooks.onSaved) hooks.onSaved(edited);
      }).catch(function (err) {
        save.disabled = false;
        save.textContent = 'Save changes';
        toast(err.message || 'Could not save', true);
      });
    });
  }

  /**
   * Take a published resource off the site. Shared by the Edit Live form and
   * the Duplicates page so there is one confirm wording and one call site.
   */
  function deleteLiveResource(file, name, button, onDone) {
    if (!window.confirm('Remove "' + name + '" from the site? This cannot be undone.')) return;
    var original = button.textContent;
    button.disabled = true;
    button.textContent = 'Removing...';
    apiFetch('/live-resource?file=' + encodeURIComponent(file) + '&name=' + encodeURIComponent(name),
             { method: 'DELETE' })
      .then(function () {
        liveIndex = null; // the cached directory index is now stale
        toast('Removed - off the site in a minute or two');
        if (onDone) onDone();
      })
      .catch(function (err) {
        button.disabled = false;
        button.textContent = original;
        toast(err.message || 'Could not remove that', true);
      });
  }

  // ── Duplicates (C3, C4) ───────────────────────────────────────────────────

  function loadDuplicates() {
    var panel = byId('panel-duplicates');
    clear(panel);
    var status = el('p', 'text-sm mb-4');
    status.style.color = 'var(--color-text-light)';
    status.textContent = 'Checking every state file for duplicates - this takes a few seconds...';
    panel.appendChild(status);

    apiFetch('/duplicates').then(function (data) {
      clear(panel);

      var head = el('p', 'text-sm mb-4');
      head.style.color = 'var(--color-text-light)';
      head.textContent = data.pairCount + ' suspected duplicate pair' +
        (data.pairCount === 1 ? '' : 's') + ', and ' + data.clusterCount +
        ' website' + (data.clusterCount === 1 ? '' : 's') + ' shared by three or more listings.';
      panel.appendChild(head);

      [
        ['likely', 'Likely the same organization twice',
          'Similar names plus the same web page, phone or address.'],
        ['possible', 'Possibly the same - worth a quick look',
          'A one-word name such as "The Arc" also matches that organization\'s own programs, or the names match but nothing else does.']
      ].forEach(function (tier) {
        var tierPairs = data.pairs.filter(function (p) { return (p.confidence || 'likely') === tier[0]; });
        if (!tierPairs.length) return;
        panel.appendChild(el('h2', 'text-lg font-bold mb-1', tier[1] + ' (' + tierPairs.length + ')'));
        var why = el('p', 'text-sm mb-3', tier[2]);
        why.style.color = 'var(--color-text-light)';
        panel.appendChild(why);
        var list = el('div', 'flex flex-col gap-2 mb-8');
        tierPairs.forEach(function (pair) { list.appendChild(duplicatePairCard(pair)); });
        panel.appendChild(list);
      });

      if (data.clusters.length) {
        panel.appendChild(el('h2', 'text-lg font-bold mb-1', 'Websites shared by several listings'));
        var note = el('p', 'text-sm mb-3');
        note.style.color = 'var(--color-text-light)';
        note.textContent = 'Often fine - a county or a practice listing its programs separately. Worth a glance for anything that should be one entry.';
        panel.appendChild(note);
        var clist = el('div', 'flex flex-col gap-2');
        data.clusters.forEach(function (c) { clist.appendChild(duplicateClusterCard(c)); });
        panel.appendChild(clist);
      }

      if (!data.pairs.length && !data.clusters.length) {
        panel.appendChild(el('p', 'text-sm', 'No duplicates found.'));
      }

      if (data.kept && data.kept.length) {
        panel.appendChild(el('h2', 'text-lg font-bold mt-8 mb-1', 'Kept as separate listings'));
        var keptNote = el('p', 'text-sm mb-3');
        keptNote.style.color = 'var(--color-text-light)';
        keptNote.textContent = 'These pairs are no longer flagged. Undo one to send it back to the list above.';
        panel.appendChild(keptNote);
        var keptList = el('div', 'flex flex-col gap-2');
        data.kept.forEach(function (k) { keptList.appendChild(keptPairRow(k)); });
        panel.appendChild(keptList);
      }
    }).catch(function (err) {
      clear(panel);
      var e = el('p', 'text-sm', err.message || 'Could not run the duplicate check.');
      e.style.color = 'var(--color-secondary)';
      panel.appendChild(e);
    });
  }

  /**
   * A suspected duplicate pair, actionable in place.
   *
   * Nicole's note: merging previously meant copying fields across in Edit Live
   * and then asking Patrick to delete the loser. Both sides can now be merged,
   * edited or removed from this card.
   */
  function duplicatePairCard(pair) {
    var card = el('div', 'card p-4');

    var why = el('p', 'text-xs font-semibold mb-3', pair.signals.join(' - '));
    why.style.color = 'var(--color-secondary)';
    card.appendChild(why);

    var file = pair.file || (pair.a && pair.a.file) || '';
    var editArea = el('div');

    var grid = el('div', 'grid grid-cols-1 sm:grid-cols-2 gap-3');
    [pair.a, pair.b].forEach(function (r, i) {
      var other = i === 0 ? pair.b : pair.a;
      grid.appendChild(duplicateSide(r, other, card, file));
    });
    card.appendChild(grid);

    var editBoth = el('button', 'btn-secondary text-xs mt-3', 'Edit both side by side');
    editBoth.addEventListener('click', function () { toggleEditBoth(pair, file, editArea, editBoth); });
    card.appendChild(editBoth);

    var keepBoth = el('button', 'btn-secondary text-xs mt-3 ml-2', 'Keep both, not duplicates');
    keepBoth.addEventListener('click', function () {
      if (!window.confirm('Keep both listings as they are and stop flagging this pair?')) return;
      keepBoth.disabled = true;
      apiFetch('/duplicates/keep-both', {
        method: 'POST',
        body: JSON.stringify({ file: file, nameA: pair.a.name, nameB: pair.b.name })
      }).then(function (data) {
        toast('Both kept');
        clear(card);
        var done = el('p', 'text-sm', 'Kept both listings. This pair will not be flagged again unless one is renamed.');
        done.style.color = 'var(--color-accent)';
        card.appendChild(done);
        var undo = undoKeepBothButton(data.key);
        undo.classList.add('mt-2');
        card.appendChild(undo);
      }).catch(function (err) {
        keepBoth.disabled = false;
        toast(err.message || 'Could not save that', true);
      });
    });
    card.appendChild(keepBoth);
    card.appendChild(editArea);

    var hint = el('p', 'text-xs mt-3');
    hint.style.color = 'var(--color-text-light)';
    hint.textContent = 'Keeping one merges the other into it: any field the kept entry leaves blank is filled from the other, then the other is removed.';
    card.appendChild(hint);

    return card;
  }

  function undoKeepBothButton(key) {
    var undo = el('button', 'btn-secondary text-xs', 'Undo');
    undo.addEventListener('click', function () {
      undo.disabled = true;
      apiFetch('/duplicates/keep-both?key=' + encodeURIComponent(key), { method: 'DELETE' }).then(function () {
        toast('Undone - the pair returns to this list within a minute');
        loadDuplicates();
      }).catch(function (err) {
        undo.disabled = false;
        toast(err.message || 'Could not undo that', true);
      });
    });
    return undo;
  }

  function keptPairRow(kept) {
    var row = el('div', 'card p-4 flex flex-wrap items-center justify-between gap-2');
    var names = el('p', 'text-sm');
    names.style.minWidth = '0';
    names.textContent = kept.nameA + ' / ' + kept.nameB;
    row.appendChild(names);
    row.appendChild(undoKeepBothButton(kept.key));
    return row;
  }

  /** Opens both listings' full edit forms in two columns, each saved on its own. */
  function toggleEditBoth(pair, file, editArea, button) {
    if (editArea.firstChild) {
      clear(editArea);
      button.textContent = 'Edit both side by side';
      return;
    }
    button.disabled = true;
    Promise.all([pair.a, pair.b].map(function (r) {
      return apiFetch('/live-resource?file=' + encodeURIComponent(file) + '&name=' + encodeURIComponent(r.name));
    })).then(function (both) {
      button.disabled = false;
      button.textContent = 'Close editing';
      var columns = el('div', 'grid grid-cols-1 sm:grid-cols-2 gap-4 mt-3 pt-3 border-t');
      columns.style.borderColor = 'var(--color-warm)';
      both.forEach(function (data) {
        var column = el('div');
        column.style.minWidth = '0';
        column.appendChild(el('p', 'text-xs font-semibold mb-2', 'Editing ' + data.resource.name));
        var form = el('div');
        column.appendChild(form);
        columns.appendChild(column);
        renderLiveEditForm(form, data.file, data.resource);
      });
      editArea.appendChild(columns);
    }).catch(function (err) {
      button.disabled = false;
      toast(err.message || 'Could not open those resources', true);
    });
  }

  function duplicateSide(r, other, card, file) {
    var side = el('div', 'p-3 rounded-lg');
    side.style.backgroundColor = 'var(--color-warm-light)';

    side.appendChild(el('p', 'font-semibold text-sm', r.name));

    var meta = [r.area, r.location].filter(Boolean).join(', ');
    if (meta) {
      var m = el('p', 'text-xs', meta);
      m.style.color = 'var(--color-text-light)';
      side.appendChild(m);
    }
    if (r.phone) {
      var ph = el('p', 'text-xs', r.phone);
      ph.style.color = 'var(--color-text-light)';
      side.appendChild(ph);
    }
    if (r.website) {
      var a = el('a', 'text-xs no-underline break-all block', r.website);
      a.href = r.website;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.style.color = 'var(--color-primary)';
      side.appendChild(a);
    }

    var actions = el('div', 'flex flex-wrap gap-2 mt-3');

    var keep = el('button', 'btn-primary text-xs', 'Keep this one');
    keep.addEventListener('click', function () {
      if (!window.confirm('Keep "' + r.name + '" and merge "' + other.name + '" into it?\\n\\n' +
                          'Any blank field on the one you keep is filled from the other, then the other is removed.')) return;
      keep.disabled = true;
      keep.textContent = 'Merging...';
      apiFetch('/merge-resources', {
        method: 'POST',
        body: JSON.stringify({ file: file, keepName: r.name, removeName: other.name })
      }).then(function () {
        liveIndex = null;
        toast('Merged into "' + r.name + '"');
        resolvePairCard(card, 'Merged into ' + r.name + '.');
      }).catch(function (err) {
        keep.disabled = false;
        keep.textContent = 'Keep this one';
        toast(err.message || 'Could not merge', true);
      });
    });
    actions.appendChild(keep);

    var del = el('button', 'btn-secondary text-xs', 'Delete');
    del.style.borderColor = 'var(--color-secondary)';
    del.style.color = 'var(--color-secondary)';
    del.addEventListener('click', function () {
      deleteLiveResource(file, r.name, del, function () {
        resolvePairCard(card, 'Removed ' + r.name + '.');
      });
    });
    actions.appendChild(del);

    side.appendChild(actions);
    return side;
  }

  /** Replace a pair card's contents once it has been dealt with. */
  function resolvePairCard(card, message) {
    clear(card);
    var done = el('p', 'text-sm', message + ' Live on the site in a minute or two.');
    done.style.color = 'var(--color-accent)';
    card.appendChild(done);
    card.style.opacity = '0.75';
  }

  function duplicateClusterCard(cluster) {
    var card = el('div', 'card p-4');
    card.appendChild(el('p', 'font-semibold text-sm', cluster.domain + ' - ' + cluster.count + ' listings'));
    var names = el('p', 'text-xs mt-1');
    names.style.color = 'var(--color-text-light)';
    names.textContent = cluster.resources.map(function (r) { return r.name; }).join(' / ');
    card.appendChild(names);
    return card;
  }


  // ── Create a category from the queue (C2) ─────────────────────────────────

  var NEW_CATEGORY_VALUE = '__new_category__';
  var categoryGroupsCache = null;

  function loadCategoryGroups() {
    if (categoryGroupsCache) return Promise.resolve(categoryGroupsCache);
    return apiFetch('/category-groups').then(function (data) {
      categoryGroupsCache = data.groups || [];
      return categoryGroupsCache;
    });
  }

  /**
   * Turns the "New category..." option into an inline create form.
   * A category must be placed in a group: the site build fails if one belongs
   * to no group, so the two are always written together.
   */
  function attachNewCategoryFlow(select, wrap, previousValue) {
    select.addEventListener('change', function () {
      if (select.value !== NEW_CATEGORY_VALUE) return;
      select.value = previousValue || (select.options[0] && select.options[0].value) || '';

      if (wrap.querySelector('[data-new-category]')) return;

      var box = el('div', 'mt-2 p-3 rounded-lg');
      box.dataset.newCategory = '1';
      box.style.backgroundColor = 'var(--color-warm)';

      var nameLabel = el('label', 'block text-xs font-semibold mb-1', 'New category name');
      var nameInput = el('input', 'form-input text-sm w-full');
      nameInput.id = 'new-cat-name-' + Math.random().toString(36).slice(2, 7);
      nameLabel.htmlFor = nameInput.id;
      nameInput.placeholder = 'e.g. Adaptive Toys';
      box.appendChild(nameLabel);
      box.appendChild(nameInput);

      var groupLabel = el('label', 'block text-xs font-semibold mt-2 mb-1', 'Which group does it belong in?');
      var groupSelect = el('select', 'filter-select text-sm w-full');
      groupSelect.id = 'new-cat-group-' + Math.random().toString(36).slice(2, 7);
      groupLabel.htmlFor = groupSelect.id;
      box.appendChild(groupLabel);
      box.appendChild(groupSelect);

      var hint = el('p', 'text-xs mt-2', 'This is the heading it will appear under on the Resources page.');
      hint.style.color = 'var(--color-text-light)';
      box.appendChild(hint);

      var actions = el('div', 'flex gap-2 mt-3');
      var create = el('button', 'btn-primary text-xs', 'Create');
      var cancel = el('button', 'btn-secondary text-xs', 'Cancel');
      actions.appendChild(create);
      actions.appendChild(cancel);
      box.appendChild(actions);
      wrap.appendChild(box);

      loadCategoryGroups().then(function (groups) {
        groups.forEach(function (g) {
          var opt = el('option', '', g.name);
          opt.value = g.name;
          groupSelect.appendChild(opt);
        });
      }).catch(function () {
        toast('Could not load the category groups', true);
      });

      cancel.addEventListener('click', function () { box.remove(); });

      create.addEventListener('click', function () {
        var label = nameInput.value.trim();
        if (!label) { toast('Give the category a name', true); return; }
        create.disabled = true;
        create.textContent = 'Creating...';
        apiFetch('/category', {
          method: 'POST',
          body: JSON.stringify({ label: label, group: groupSelect.value })
        }).then(function (data) {
          // Add it to the live dropdown and select it, so the reviewer can
          // carry straight on with the item they were working on.
          state.taxonomies.categories.push({ value: data.value, label: data.label });
          state.taxonomies.categories.sort(function (a, b) { return a.label.localeCompare(b.label); });
          var opt = el('option', '', data.label);
          opt.value = data.value;
          select.insertBefore(opt, select.querySelector('option[value="' + NEW_CATEGORY_VALUE + '"]'));
          select.value = data.value;
          box.remove();
          toast('Created "' + data.label + '" - live on the site in a minute or two');
        }).catch(function (err) {
          create.disabled = false;
          create.textContent = 'Create';
          toast(err.message || 'Could not create that category', true);
        });
      });

      nameInput.focus();
    });
  }

  // ── Change-request log (C5) ───────────────────────────────────────────────
  // Private to the portal: these live in Cloudflare KV, not the repo, because
  // the repo is public on GitHub and Nicole asked for this to stay internal.

  var CR_STATUS_LABELS = {
    filed: 'Filed',
    question: 'Needs your input',
    planned: 'Planned',
    building: 'Being built',
    done: 'Done',
    declined: 'Not doing'
  };
  var CR_STATUS_COLORS = {
    filed: 'var(--color-highlight)',
    question: 'var(--color-secondary)',
    planned: 'var(--color-primary)',
    building: 'var(--color-primary)',
    done: 'var(--color-accent)',
    declined: 'var(--color-text-light)'
  };
  // Fallback until the worker answers; the worker's list is authoritative.
  var crPeople = ['Nicole', 'Erin', 'Shelley', 'Patrick'];
  var crFilter = { person: '', status: 'open' };
  var crRequests = [];
  // Responses saved this session. KV listings can lag a new key by up to a
  // minute, so a refresh must not make a just-sent response seem to vanish.
  var crSentReplies = [];
  // Which request threads are open, by request id. Threads start collapsed and
  // keep their state across the re-render that follows every save.
  var crExpanded = {};

  // Everyone signs in through the shared GitHub account, so "who" is picked
  // in the form. Remember the last pick per device so it is one choice, once.
  function crMe() {
    try { return localStorage.getItem('tfp-cr-me') || ''; } catch (e) { return ''; }
  }
  function crSetMe(name) {
    try { localStorage.setItem('tfp-cr-me', name); } catch (e) { /* private mode */ }
  }
  function crAskedBy(r) {
    return r.askedBy || (r.createdBy === 'PMBerrigan' ? 'Patrick' : '');
  }
  function crIsOpen(r) { return r.status !== 'done' && r.status !== 'declined'; }

  function personSelect(id, value, blankLabel) {
    var sel = el('select', 'filter-select text-sm');
    sel.id = id;
    var blank = el('option', '', blankLabel);
    blank.value = '';
    sel.appendChild(blank);
    crPeople.forEach(function (p) {
      var opt = el('option', '', p);
      opt.value = p;
      if (p === value) opt.selected = true;
      sel.appendChild(opt);
    });
    return sel;
  }

  function loadRequests() {
    var panel = byId('panel-requests');
    clear(panel);
    panel.appendChild(buildRequestForm());

    var listWrap = el('div', 'mt-8');
    listWrap.id = 'requests-list';
    var loading = el('p', 'text-sm', 'Loading requests...');
    loading.style.color = 'var(--color-text-light)';
    listWrap.appendChild(loading);
    panel.appendChild(listWrap);

    refreshRequests();
  }

  function refreshRequests() {
    var listWrap = byId('requests-list');
    if (!listWrap) return;
    apiFetch('/change-requests').then(function (data) {
      if (data.people && data.people.length) crPeople = data.people;
      if (data.unavailable) {
        clear(listWrap);
        var warn = el('div', 'card p-4');
        var w = el('p', 'text-sm', data.unavailable + ' Patrick needs to finish setting up the store before requests can be saved.');
        w.style.color = 'var(--color-secondary)';
        warn.appendChild(w);
        listWrap.appendChild(warn);
        return;
      }
      crRequests = data.requests || [];
      crSentReplies.forEach(function (sent) {
        crRequests.forEach(function (r) {
          r.replies = r.replies || [];
          if (r.id !== sent.requestId) return;
          if (!r.replies.some(function (x) { return x.id === sent.id; })) r.replies.push(sent);
        });
      });
      renderRequestList();
    }).catch(function (err) {
      clear(listWrap);
      var e = el('p', 'text-sm', err.message || 'Could not load the requests.');
      e.style.color = 'var(--color-secondary)';
      listWrap.appendChild(e);
    });
  }

  function renderRequestList() {
    var listWrap = byId('requests-list');
    if (!listWrap) return;
    clear(listWrap);
    if (!crRequests.length) {
      var none = el('p', 'text-sm', 'No requests yet. Add the first one above.');
      none.style.color = 'var(--color-text-light)';
      listWrap.appendChild(none);
      return;
    }

    // Counts across everything, so the dropdown doubles as a summary.
    var counts = {};
    crRequests.forEach(function (r) { counts[r.status] = (counts[r.status] || 0) + 1; });
    var openCount = crRequests.filter(crIsOpen).length;

    var bar = el('div', 'card p-4 flex flex-wrap items-end gap-4 mb-4');
    var personWrap = el('div');
    var personLabel = el('label', 'block text-xs font-semibold mb-1', 'Asked by');
    var personFilter = personSelect('cr-filter-person', crFilter.person, 'Everyone');
    personLabel.htmlFor = personFilter.id;
    personWrap.appendChild(personLabel);
    personWrap.appendChild(personFilter);
    bar.appendChild(personWrap);

    var statusWrap = el('div');
    var statusLabel = el('label', 'block text-xs font-semibold mb-1', 'Status');
    var statusFilter = el('select', 'filter-select text-sm');
    statusFilter.id = 'cr-filter-status';
    statusLabel.htmlFor = statusFilter.id;
    [['open', 'Still open (' + openCount + ')'], ['', 'All (' + crRequests.length + ')']]
      .concat(Object.keys(CR_STATUS_LABELS).map(function (k) {
        return [k, CR_STATUS_LABELS[k] + ' (' + (counts[k] || 0) + ')'];
      }))
      .forEach(function (pair) {
        var opt = el('option', '', pair[1]);
        opt.value = pair[0];
        if (pair[0] === crFilter.status) opt.selected = true;
        statusFilter.appendChild(opt);
      });
    statusWrap.appendChild(statusLabel);
    statusWrap.appendChild(statusFilter);
    bar.appendChild(statusWrap);
    listWrap.appendChild(bar);

    personFilter.addEventListener('change', function () { crFilter.person = personFilter.value; renderRequestList(); });
    statusFilter.addEventListener('change', function () { crFilter.status = statusFilter.value; renderRequestList(); });

    var shown = crRequests.filter(function (r) {
      if (crFilter.person && crAskedBy(r) !== crFilter.person) return false;
      if (crFilter.status === 'open') return crIsOpen(r);
      if (crFilter.status) return r.status === crFilter.status;
      return true;
    });

    var head = el('h2', 'text-lg font-bold mb-3', shown.length + ' request' + (shown.length === 1 ? '' : 's'));
    listWrap.appendChild(head);
    if (!shown.length) {
      var empty = el('p', 'text-sm', 'Nothing matches those filters.');
      empty.style.color = 'var(--color-text-light)';
      listWrap.appendChild(empty);
      return;
    }
    var withReplies = shown.filter(function (r) { return (r.replies || []).length; });
    if (withReplies.length) {
      var anyOpen = withReplies.some(function (r) { return crExpanded[r.id]; });
      var all = el('button', 'btn-secondary text-xs mb-3', anyOpen ? 'Collapse all responses' : 'Expand all responses');
      all.addEventListener('click', function () {
        withReplies.forEach(function (r) { crExpanded[r.id] = !anyOpen; });
        renderRequestList();
      });
      listWrap.appendChild(all);
    }

    // Numbers follow filing order across every request, so a request keeps
    // its number whatever the filters show.
    var numbers = {};
    crRequests.slice()
      .sort(function (a, b) { return String(a.createdAt).localeCompare(String(b.createdAt)); })
      .forEach(function (r, i) { numbers[r.id] = i + 1; });

    var list = el('div', 'flex flex-col gap-4');
    shown.forEach(function (r, i) { list.appendChild(requestCard(r, numbers[r.id], i)); });
    listWrap.appendChild(list);
  }

  function buildRequestForm() {
    var card = el('div', 'card p-5');
    card.appendChild(el('h2', 'text-lg font-bold mb-1', 'Ask for a change'));
    var intro = el('p', 'text-sm mb-4', 'Anything you want changed on the site. Patrick gets an email when you add one, and replies here with next steps. Anyone can add a response under a request to keep the conversation going. This list is private to the team.');
    intro.style.color = 'var(--color-text-light)';
    card.appendChild(intro);

    var whoLabel = el('label', 'block text-xs font-semibold mb-1', 'Who is asking?');
    var who = personSelect('cr-asked-by', crMe(), 'Choose your name');
    whoLabel.htmlFor = who.id;
    card.appendChild(whoLabel);
    card.appendChild(who);

    var titleLabel = el('label', 'block text-xs font-semibold mt-3 mb-1', 'What needs to change?');
    var title = el('input', 'form-input text-sm w-full');
    title.id = 'cr-title';
    titleLabel.htmlFor = title.id;
    title.placeholder = 'e.g. The Respite page needs a clearer heading';
    card.appendChild(titleLabel);
    card.appendChild(title);

    var detailLabel = el('label', 'block text-xs font-semibold mt-3 mb-1', 'Any detail (optional)');
    var detail = el('textarea', 'form-input text-sm w-full');
    detail.id = 'cr-detail';
    detail.rows = 3;
    detailLabel.htmlFor = detail.id;
    card.appendChild(detailLabel);
    card.appendChild(detail);

    var pageLabel = el('label', 'block text-xs font-semibold mt-3 mb-1', 'Which page? (optional)');
    var page = el('input', 'form-input text-sm w-full');
    page.id = 'cr-page';
    pageLabel.htmlFor = page.id;
    page.placeholder = '/resources/respite/';
    card.appendChild(pageLabel);
    card.appendChild(page);

    var submit = el('button', 'btn-primary text-sm mt-4', 'Add request');
    card.appendChild(submit);

    submit.addEventListener('click', function () {
      var t = title.value.trim();
      if (!who.value) { toast('Choose who is asking', true); who.focus(); return; }
      if (!t) { toast('Give it a short title', true); return; }
      crSetMe(who.value);
      submit.disabled = true;
      submit.textContent = 'Adding...';
      apiFetch('/change-requests', {
        method: 'POST',
        body: JSON.stringify({ title: t, detail: detail.value.trim(), page: page.value.trim(), askedBy: who.value })
      }).then(function () {
        title.value = ''; detail.value = ''; page.value = '';
        submit.disabled = false;
        submit.textContent = 'Add request';
        toast('Added');
        refreshRequests();
      }).catch(function (err) {
        submit.disabled = false;
        submit.textContent = 'Add request';
        toast(err.message || 'Could not add that', true);
      });
    });

    return card;
  }

  function saveRequest(r, changes, control) {
    control.disabled = true;
    changes.id = r.id;
    return apiFetch('/change-requests', {
      method: 'POST',
      body: JSON.stringify(changes)
    }).then(function () {
      toast('Updated');
      refreshRequests();
    }).catch(function (err) {
      control.disabled = false;
      toast(err.message || 'Could not update', true);
    });
  }

  function requestCard(r, number, index) {
    var card = el('div', 'card p-4');
    // A coloured stripe that alternates from card to card, so it is clear where
    // one request ends and the next begins. A tint would vanish against the
    // page's own cream background.
    card.style.borderLeft = '6px solid ' + (index % 2 === 1 ? 'var(--color-secondary)' : 'var(--color-primary)');

    var head = el('div', 'flex flex-wrap items-start justify-between gap-2');
    var left = el('div');
    var title = el('p', 'font-semibold text-sm');
    var num = el('span', 'font-bold text-base mr-2', '#' + number);
    num.style.color = 'var(--color-primary)';
    title.appendChild(num);
    title.appendChild(document.createTextNode(r.title));
    left.appendChild(title);
    var asker = crAskedBy(r);
    var meta = el('p', 'text-xs mt-1',
      (asker ? 'Asked by ' + asker : 'Asker not recorded') + ' on ' + fmtDate(r.createdAt));
    meta.style.color = 'var(--color-text-light)';
    left.appendChild(meta);
    head.appendChild(left);

    var badge = el('span', 'tag text-xs', CR_STATUS_LABELS[r.status] || r.status);
    badge.style.backgroundColor = CR_STATUS_COLORS[r.status] || 'var(--color-warm)';
    badge.style.color = 'white';
    head.appendChild(badge);
    card.appendChild(head);

    if (r.detail) {
      var d = el('p', 'text-sm mt-2', r.detail);
      d.style.color = 'var(--color-text-light)';
      d.style.whiteSpace = 'pre-wrap';
      card.appendChild(d);
    }
    if (r.page) {
      var pg = el('p', 'text-xs mt-1', r.page);
      pg.style.color = 'var(--color-text-light)';
      card.appendChild(pg);
    }

    // Next steps: what happens next, or the question that needs answering.
    var reply = el('div', 'mt-3 p-3 rounded-lg');
    reply.style.backgroundColor = 'var(--color-warm)';
    var replyHead = el('p', 'text-xs font-semibold mb-1',
      r.note ? 'Next steps' + (r.noteBy ? ' from ' + r.noteBy : '') + (r.noteAt ? ' · ' + fmtDate(r.noteAt) : '')
             : 'No next steps yet');
    replyHead.style.color = 'var(--color-primary)';
    reply.appendChild(replyHead);
    if (r.note) {
      var n = el('p', 'text-sm', r.note);
      n.style.whiteSpace = 'pre-wrap';
      reply.appendChild(n);
    }
    var editBtn = el('button', 'text-xs font-semibold underline mt-1', r.note ? 'Edit next steps' : 'Add next steps');
    editBtn.style.color = 'var(--color-primary)';
    reply.appendChild(editBtn);
    card.appendChild(reply);

    editBtn.addEventListener('click', function () {
      editBtn.hidden = true;
      var form = el('div', 'mt-2');
      var noteLabel = el('label', 'block text-xs font-semibold mb-1', 'Next steps');
      var noteInput = el('textarea', 'form-input text-sm w-full');
      noteInput.id = 'cr-note-' + r.id;
      noteInput.rows = 3;
      noteInput.value = r.note || '';
      noteLabel.htmlFor = noteInput.id;
      form.appendChild(noteLabel);
      form.appendChild(noteInput);

      var row = el('div', 'flex flex-wrap items-center gap-2 mt-2');
      var byLabel = el('label', 'text-xs font-semibold', 'From');
      var bySelect = personSelect('cr-note-by-' + r.id, r.noteBy || crMe(), 'Choose');
      byLabel.htmlFor = bySelect.id;
      var save = el('button', 'btn-primary text-xs', 'Save next steps');
      var cancel = el('button', 'btn-secondary text-xs', 'Cancel');
      row.appendChild(byLabel);
      row.appendChild(bySelect);
      row.appendChild(save);
      row.appendChild(cancel);
      form.appendChild(row);
      reply.appendChild(form);
      noteInput.focus();

      cancel.addEventListener('click', function () { form.remove(); editBtn.hidden = false; });
      save.addEventListener('click', function () {
        if (!bySelect.value) { toast('Choose who is replying', true); return; }
        crSetMe(bySelect.value);
        saveRequest(r, { note: noteInput.value.trim(), repliedBy: bySelect.value }, save);
      });
    });

    card.appendChild(requestThread(r));

    var controls = el('div', 'flex flex-wrap items-center gap-2 mt-3');
    var statusLabel = el('label', 'text-xs font-semibold', 'Status');
    var statusSelect = el('select', 'filter-select text-xs');
    statusSelect.id = 'cr-status-' + r.id;
    statusLabel.htmlFor = statusSelect.id;
    Object.keys(CR_STATUS_LABELS).forEach(function (k) {
      var opt = el('option', '', CR_STATUS_LABELS[k]);
      opt.value = k;
      if (k === r.status) opt.selected = true;
      statusSelect.appendChild(opt);
    });
    controls.appendChild(statusLabel);
    controls.appendChild(statusSelect);
    statusSelect.addEventListener('change', function () {
      saveRequest(r, { status: statusSelect.value }, statusSelect);
    });

    // Requests filed before "Who is asking?" existed can be attributed here.
    if (!crAskedBy(r)) {
      var askLabel = el('label', 'text-xs font-semibold ml-2', 'Asked by');
      var askSelect = personSelect('cr-ask-' + r.id, '', 'Not recorded');
      askLabel.htmlFor = askSelect.id;
      controls.appendChild(askLabel);
      controls.appendChild(askSelect);
      askSelect.addEventListener('change', function () {
        if (askSelect.value) saveRequest(r, { askedBy: askSelect.value }, askSelect);
      });
    }

    var del = el('button', 'btn-secondary text-xs', 'Delete');
    del.addEventListener('click', function () {
      if (!window.confirm('Delete "' + r.title + '"? This cannot be undone.')) return;
      del.disabled = true;
      apiFetch('/change-requests?id=' + encodeURIComponent(r.id), { method: 'DELETE' })
        .then(function () { toast('Deleted'); refreshRequests(); })
        .catch(function (err) { del.disabled = false; toast(err.message || 'Could not delete', true); });
    });
    controls.appendChild(del);

    card.appendChild(controls);
    return card;
  }

  var CR_FILE_MAX_BYTES = 5 * 1024 * 1024;

  function readPdf(file) {
    if (!file) return Promise.resolve(null);
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve({ name: file.name, data: String(reader.result).split(',')[1] });
      };
      reader.onerror = function () { reject(new Error('Could not read that file')); };
      reader.readAsDataURL(file);
    });
  }

  function attachmentButton(attachment) {
    var btn = el('button', 'btn-secondary text-xs mt-2', 'Download file: ' + attachment.name);
    btn.addEventListener('click', function () {
      btn.disabled = true;
      apiFetch('/change-requests/file?key=' + encodeURIComponent(attachment.key)).then(function (file) {
        var bytes = Uint8Array.from(atob(file.data), function (c) { return c.charCodeAt(0); });
        var url = URL.createObjectURL(new Blob([bytes]));
        var link = document.createElement('a');
        link.href = url;
        link.download = file.name;
        link.click();
        URL.revokeObjectURL(url);
        btn.disabled = false;
      }).catch(function (err) {
        btn.disabled = false;
        toast(err.message || 'Could not download that', true);
      });
    });
    return btn;
  }

  // The back-and-forth, oldest first. Responses only ever add to the thread;
  // the Next Steps box above is a separate record.
  function requestThread(r) {
    var thread = el('div', 'mt-3');
    var replies = r.replies || [];
    var items = el('div');
    items.id = 'cr-thread-' + r.id;

    if (replies.length) {
      var last = replies[replies.length - 1];
      var count = replies.length + ' response' + (replies.length === 1 ? '' : 's');
      var toggle = el('button', 'text-xs font-semibold');
      toggle.style.color = 'var(--color-primary)';
      toggle.setAttribute('aria-controls', items.id);
      var setOpen = function (open) {
        crExpanded[r.id] = open;
        items.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        toggle.textContent = open
          ? '▾ Hide ' + count
          : '▸ Show ' + count + ' · latest from ' + last.by + ', ' + fmtDate(last.at);
      };
      toggle.addEventListener('click', function () { setOpen(items.hidden); });
      thread.appendChild(toggle);
      setOpen(!!crExpanded[r.id]);
    }
    thread.appendChild(items);

    replies.forEach(function (x, i) {
      var item = el('div', 'mt-2');
      item.style.padding = '8px 10px';
      item.style.borderLeft = '3px solid var(--color-secondary)';
      // Every other response is tinted so neighbouring ones are easy to tell apart.
      if (i % 2 === 1) item.style.backgroundColor = 'var(--color-warm)';
      var who = el('p', 'text-xs font-semibold', x.by + ' · ' + fmtDate(x.at));
      who.style.color = 'var(--color-primary)';
      item.appendChild(who);
      var text = el('p', 'text-sm', x.text);
      text.style.whiteSpace = 'pre-wrap';
      item.appendChild(text);
      if (x.attachment) item.appendChild(attachmentButton(x.attachment));
      items.appendChild(item);
    });

    var addBtn = el('button', 'text-xs font-semibold underline mt-2', 'Add a response');
    addBtn.style.color = 'var(--color-primary)';
    thread.appendChild(addBtn);

    addBtn.addEventListener('click', function () {
      addBtn.hidden = true;
      var form = el('div', 'mt-2');
      var label = el('label', 'block text-xs font-semibold mb-1', 'Your response');
      var input = el('textarea', 'form-input text-sm w-full');
      input.id = 'cr-reply-' + r.id;
      input.rows = 3;
      input.maxLength = 2000;
      label.htmlFor = input.id;
      form.appendChild(label);
      form.appendChild(input);

      var fileLabel = el('label', 'block text-xs font-semibold mt-2 mb-1', 'Attach a PDF or Word file (optional, up to 5 MB)');
      var fileInput = el('input', 'text-xs');
      fileInput.type = 'file';
      fileInput.accept = '.pdf,.docx';
      fileInput.id = 'cr-reply-file-' + r.id;
      fileLabel.htmlFor = fileInput.id;
      form.appendChild(fileLabel);
      form.appendChild(fileInput);

      var row = el('div', 'flex flex-wrap items-center gap-2 mt-2');
      var byLabel = el('label', 'text-xs font-semibold', 'From');
      var bySelect = personSelect('cr-reply-by-' + r.id, crMe(), 'Choose');
      byLabel.htmlFor = bySelect.id;
      var send = el('button', 'btn-primary text-xs', 'Add response');
      var cancel = el('button', 'btn-secondary text-xs', 'Cancel');
      row.appendChild(byLabel);
      row.appendChild(bySelect);
      row.appendChild(send);
      row.appendChild(cancel);
      form.appendChild(row);
      thread.appendChild(form);
      input.focus();

      cancel.addEventListener('click', function () { form.remove(); addBtn.hidden = false; });
      send.addEventListener('click', function () {
        var text = input.value.trim();
        if (!text) { toast('Write a response first', true); return; }
        if (!bySelect.value) { toast('Choose who is responding', true); return; }
        var file = fileInput.files[0];
        if (file && file.size > CR_FILE_MAX_BYTES) { toast('That file is over the 5 MB limit', true); return; }
        crSetMe(bySelect.value);
        send.disabled = true;
        readPdf(file).then(function (attachment) {
          var payload = { id: r.id, text: text, by: bySelect.value };
          if (attachment) payload.attachment = attachment;
          return apiFetch('/change-requests/reply', { method: 'POST', body: JSON.stringify(payload) });
        }).then(function (data) {
          crSentReplies.push(data.reply);
          crExpanded[r.id] = true;
          toast('Response added');
          refreshRequests();
        }).catch(function (err) {
          send.disabled = false;
          toast(err.message || 'Could not add that', true);
        });
      });
    });

    return thread;
  }

})();
