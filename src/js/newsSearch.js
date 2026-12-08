// Stories & News search (/blog/). Filters the full article list rendered in
// #news-results by title and section name; while a search is active the
// section tiles are hidden. Supports ?q= in the URL.
document.addEventListener('DOMContentLoaded', function() {
  var wrap = document.getElementById('news-search-wrap');
  var input = document.getElementById('news-search');
  var results = document.getElementById('news-results');
  var sections = document.getElementById('news-sections');
  var count = document.getElementById('news-search-count');
  if (!wrap || !input || !results || !sections) return;

  var items = Array.prototype.slice.call(results.querySelectorAll('li[data-search]'));
  wrap.hidden = false;

  function run() {
    var words = input.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
      results.hidden = true;
      sections.hidden = false;
      count.textContent = '';
      return;
    }
    var shown = 0;
    items.forEach(function(li) {
      var text = li.getAttribute('data-search');
      var match = words.every(function(w) { return text.indexOf(w) !== -1; });
      li.hidden = !match;
      if (match) shown++;
    });
    results.hidden = false;
    sections.hidden = true;
    count.textContent = shown === 0
      ? 'No articles match "' + input.value.trim() + '". Try a shorter word.'
      : shown + (shown === 1 ? ' article' : ' articles') + ' found';
  }

  var q = new URLSearchParams(window.location.search).get('q');
  if (q) input.value = q;
  input.addEventListener('input', run);
  run();
});
