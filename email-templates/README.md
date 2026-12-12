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
