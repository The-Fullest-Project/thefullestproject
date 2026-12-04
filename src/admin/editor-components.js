/* Content Manager editor buttons for blog posts.
 *
 * "Highlighted box": a cream box with a gold border around a section of a
 * post (styled by .prose .callout in src/css/styles.css). Saved in the post
 * file as
 *
 *   <div class="callout">
 *
 *   ...ordinary markdown...
 *
 *   </div>
 *
 * The blank lines matter: they let the markdown inside still be read as
 * markdown. Keep `pattern` and `toBlock` in step, or the Content Manager will
 * stop recognising boxes it saved earlier.
 */
(function () {
  "use strict";
  if (typeof CMS === "undefined") return;

  CMS.registerEditorComponent({
    id: "callout",
    label: "Highlighted box",
    fields: [
      { name: "body", label: "Text inside the box", widget: "markdown" }
    ],
    pattern: /^<div class="callout">\r?\n\r?\n([\s\S]*?)\r?\n\r?\n<\/div>$/m,
    fromBlock: function (match) {
      return { body: match[1] };
    },
    toBlock: function (data) {
      return '<div class="callout">\n\n' + (data.body || "").trim() + "\n\n</div>";
    },
    toPreview: function (data) {
      return '<div class="prose"><div class="callout">' + (data.body || "") + "</div></div>";
    }
  });
})();
