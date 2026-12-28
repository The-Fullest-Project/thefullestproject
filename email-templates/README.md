# Email templates

Copies of the emails Brevo sends, kept here so the wording has a history.
Brevo is the live copy: paste a file into Brevo's HTML / code editor to update it.

## brevo-confirm-subscription.html

- Sent by: Brevo, when the tfp-admin-api worker starts a double opt-in
  (`BREVO_DOI_TEMPLATE_ID`) after someone joins from any newsletter form.
- Subject: One click and you're in 💛
- Preview text: Confirm your email to join the Fullest Community.
- The template must carry the tag `optin` in Brevo's template settings.
- `{{ doubleoptin }}` is Brevo's confirmation link (on the button and the backup
  link). Keep both, and don't add comments containing curly-brace tags:
  Brevo parses them even inside HTML comments.

## brevo-submission-thank-you.html

- Sent by: the tfp-admin-api worker (`BREVO_THANKYOU_TEMPLATE_ID`, Brevo
  transactional) when someone submits a resource and leaves their email.
- Subject: Thank you for sharing {{ params.RESOURCE_NAME | default : "a resource" }} 💛
- Preview text: Your suggestion is with our team. Here's what happens next.
- Params from the worker: `FIRSTNAME` (first word of the name they gave) and
  `RESOURCE_NAME`. Both have fallbacks ("there", "a resource") so the email
  reads fine when they're missing.

## brevo-resource-live.html

- Sent by: the tfp-admin-api worker (`BREVO_APPROVED_TEMPLATE_ID`, Brevo
  transactional) when an admin approves a website submission whose submitter
  left an email. Needs the `SUBMITTER_EMAILS` KV namespace, where the worker
  privately keeps the email and first name until approval (120 days).
- Subject: {{ params.RESOURCE_NAME }} is now live on The Fullest Project 🎉
- Preview text: The resource you shared is now in our directory for other families to find.
- Params from the worker: `FIRSTNAME` (may be missing; falls back to "there"),
  `RESOURCE_NAME`, and `RESOURCE_URL` (the category page searched for the
  resource, via `?q=` in `src/js/categoryFilter.js`). The worker always sends
  `RESOURCE_NAME` and `RESOURCE_URL`.

## OPTED_IN (thank-you and resource-live emails)

The worker sends `OPTED_IN` = "yes" when the submitter ticked "Add me to The
Fullest Project email list" on the submit form (the form starts the double
opt-in separately). Both emails then drop the "Join the Fullest Community"
invitation; the thank-you shows a "look out for the confirm email" line instead.

## brevo-welcome.html (live in Brevo since 28 Dec 2026)

- Sent by: the Brevo automation "Welcome" (re-entry off), triggered when a
  contact is added to the "TFP Community" list, which only happens after they
  confirm the double opt-in. Sender: info@.
- Subject: Welcome to the Fullest Community 💛
- Preview text: Three good places to start, and an open invitation to write back.
- No params: newsletter sign-ups don't give a name, so it says "Hi there".
- `{{ unsubscribe }}` is Brevo's unsubscribe link (required in marketing email).

## brevo-reinvite-2026-11.html (draft, 28 Dec 2026, one-time campaign, not yet sent)

- For people whose newsletter sign-up failed between about 15 October and
  10 November 2026, when the opt-in template was broken. They never confirmed,
  so they are NOT in "TFP Community". Their addresses are in Formspree's
  newsletter form submissions for those dates.
- Send it as a one-time campaign to a separate Brevo list (for example
  "Re-invite Nov 2026"), never to TFP Community. The button goes to the
  website sign-up box (`/#footer-email`) so they go through the normal double opt-in.
- Subject: Your sign-up didn't go through (our fault!)
- Preview text: A glitch on our end. One click to finish joining, or ignore this and we won't email again.

## brevo-resource-declined.html (Brevo template #8, live since 28 Dec 2026)

- Sent by: the tfp-admin-api worker (`BREVO_DECLINED_TEMPLATE_ID`, Brevo
  transactional) when an admin rejects a website or Quick Submit (bookmarklet)
  submission in the Review Queue with "Email the submitter" ticked. Only submitters who left an email
  (stored in `SUBMITTER_EMAILS`) get it.
- Subject: About {{ params.RESOURCE_NAME | default : "the resource you shared" }}
- Preview text: Thank you for thinking of other families. Here's what happened with your suggestion.
- Params from the worker: `RESOURCE_NAME`, `REASON` (the text the admin
  picked or wrote in the Reject panel), `FIRSTNAME` (may be missing; falls
  back to "there"), `OPTED_IN` (unused here). `REASON` has a fallback too.
