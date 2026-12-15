// The privacy policy, terms and support page that Atlassian asks for before an
// app can be shared by installation link. Served by the service itself, so
// they always describe the code that is running.
const CONTACT = process.env.SUPPORT_CONTACT ?? '';
const UPDATED = '15 December 2026';

const page = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Still Done</title>
<style>body{font:16px/1.55 system-ui,-apple-system,Segoe UI,sans-serif;max-width:44rem;margin:2.5rem auto;padding:0 1.25rem;color:#172b4d}
h1{font-size:1.6rem}h2{font-size:1.15rem;margin-top:1.8rem}li{margin:.25rem 0}small{color:#5e6c84}a{color:#0c66e4}</style></head>
<body><p><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/support">Support</a></p>
<h1>${title}</h1><small>Still Done, an app for Jira · last updated ${UPDATED}</small>
${body}</body></html>`;

const contactLine = CONTACT
  ? `<p>Questions or requests: <a href="mailto:${CONTACT}">${CONTACT}</a>.</p>`
  : '';

export const PRIVACY = page('Privacy policy', `
<p>Still Done keeps checking a Jira work item after it is Done, and reopens it with evidence if the outcome stops being true. This page says what it stores to do that, where, and for how long.</p>
<h2>What is stored</h2>
<ul>
<li>The Jira site's ID and the app's installation ID.</li>
<li>For each work item you assign to Still Done: its key, summary and description as Jira sends them, the conversation with the agent, the outcome contract you approve and the results of each check (what was observed and expected).</li>
<li>The Atlassian account ID of the person who assigned or approved a contract, so it can say who approved it. No names, email addresses or other profile data are stored.</li>
<li>Updates waiting to be written back to Jira (comments and status changes).</li>
<li>A private practice sandbox per site (a small database and web app) that the checks run against, with only the data it starts with and what people on that site put in it.</li>
</ul>
<h2>What is not stored</h2>
<ul>
<li>Access tokens from Jira are held in memory only, to read Jira and write the updates above, and are never written to disk or logs.</li>
<li>Still Done reads only the work items it is assigned or asked about (for an Epic or other parent, also its child work items and linked bugs), and when you ask through Rovo it reads them as you, so it sees only what you can see.</li>
</ul>
<h2>Where and how long</h2>
<ul>
<li>Data is kept on one server run by the app's developer on Amazon Web Services, behind HTTPS. It is not sold or shared with anyone, and not used to train AI models.</li>
<li>When the app is uninstalled from a site, that site's data and its sandbox are deleted within minutes. Sandboxes nobody has used for 72 hours are deleted too.</li>
<li>Daily backups of the database are kept for up to 60 days, then deleted.</li>
<li>Web server logs record the time, path, status and duration of each request, without headers or tokens.</li>
</ul>
<h2>Your choices</h2>
<p>Unassign Still Done from a work item to stop it starting new work there, or uninstall the app to delete everything it holds for your site. To ask for a person's account ID to be removed sooner, contact us.</p>
${contactLine}`);

export const TERMS = page('Terms of use', `
<p>Still Done is provided free of charge, as is, for evaluating it on Jira sites, during and after the Atlassian Codegeist 2026 hackathon.</p>
<ul>
<li>There is no warranty and no guaranteed uptime. Don't rely on it as your only safeguard for anything important.</li>
<li>Still Done changes Jira work items it is assigned: it comments on them and moves them between statuses. Unassign it or uninstall the app to stop that.</li>
<li>The practice sandbox is for trying the app. Don't put real or sensitive data in it.</li>
<li>Checks on web addresses you name are sent from the app's server to those addresses. Name only addresses you are allowed to check.</li>
<li>The service may change or end. If it ends, all stored data is deleted.</li>
<li>To the extent the law allows, the developer is not liable for any loss from using the app.</li>
</ul>
${contactLine}`);

export const SUPPORT = page('Support', `
<p>To try Still Done: assign a Jira work item to the Still Done agent, read the checks it drafts, and reply "approve". Open the Still Done panel on the work item to break and fix your practice sandbox and watch the work item reopen and close.</p>
<p>Status: <a href="/healthz">/healthz</a> answers <code>{"ok":true}</code> while the service is up.</p>
${contactLine || '<p>Contact details are in the app\'s Atlassian listing.</p>'}`);
