import { html, raw } from "hono/html";
import { qrSvg } from "../phone/phone.js";
import { COUNTRIES, COUNTRY_CODES } from "../region.js";

// The pages around Tidysum's own when several people share a server (decision 0045): signing up
// and in, letting an agent in, and the account. Plain forms, no script at all. Everything from a
// person or an agent goes through hono's html``, which escapes it.

type Html = ReturnType<typeof html>;

export const HOSTED_CSS = `
@font-face { font-family: "Source Serif 4"; src: url("/source-serif-4.woff2") format("woff2"); font-weight: 200 900; font-display: swap; }
:root { color-scheme: light dark; --bg: #f4f3ef; --surface: #fff; --line: #cfc9bb; --text: #17211c; --muted: #5f6862; --brand: #1e4d3d; --on-brand: #fff; --danger: #a23a2e; --note: #f7efdc; }
@media (prefers-color-scheme: dark) { :root { --bg: #121614; --surface: #1a201d; --line: #3a443f; --text: #e8ebe7; --muted: #a3ada7; --brand: #8fc7ae; --on-brand: #10201a; --danger: #e59a8f; --note: #2c2718; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 27rem; margin: 0 auto; padding: 3rem 1.25rem; }
.brand { display: flex; align-items: center; gap: 0.6rem; margin-bottom: 2rem; color: inherit; font: 600 1.2rem "Source Serif 4", Georgia, serif; text-decoration: none; }
h1, h2 { margin: 0 0 0.75rem; font-family: "Source Serif 4", Georgia, serif; font-weight: 600; line-height: 1.2; }
h1 { font-size: 1.75rem; } h2 { font-size: 1.2rem; }
section { margin-top: 2.25rem; padding-top: 1.75rem; border-top: 1px solid var(--line); }
form { display: grid; gap: 1rem; margin: 1.25rem 0; }
label { display: grid; gap: 0.3rem; font-weight: 550; }
label.check { grid-template-columns: auto 1fr; gap: 0.6rem; align-items: start; font-weight: 400; }
label.check input { width: 1.1rem; height: 1.1rem; margin: 0.2rem 0 0; }
input, select { width: 100%; min-height: 2.75rem; padding: 0.55rem 0.7rem; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); color: inherit; font: inherit; }
button { min-height: 2.75rem; padding: 0.55rem 1rem; border: 1px solid var(--brand); border-radius: 7px; background: var(--brand); color: var(--on-brand); font: 600 1rem system-ui, sans-serif; cursor: pointer; }
button.quiet { border-color: var(--line); background: transparent; color: inherit; }
button.danger { border-color: var(--danger); background: transparent; color: var(--danger); }
:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
a { color: var(--brand); }
.muted { color: var(--muted); font-weight: 400; } .small { font-size: 0.9rem; }
.error { padding: 0.75rem 1rem; border: 1px solid var(--danger); border-radius: 7px; color: var(--danger); }
.note { padding: 0.75rem 1rem; border-radius: 7px; background: var(--note); }
.qr { display: block; width: 12rem; height: 12rem; margin: 1rem 0; padding: 0.5rem; background: #fff; border-radius: 7px; }
code { overflow-wrap: anywhere; font-size: 0.95em; }
.codes { display: grid; gap: 0.3rem; padding: 1rem; margin: 1rem 0; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); list-style: none; }
.agents { display: grid; gap: 0.75rem; padding: 0; list-style: none; }
.agents li { display: flex; justify-content: space-between; align-items: center; gap: 1rem; }
.agents form { margin: 0; } .agents button { min-height: 2.25rem; }
`;

function page(title: string, body: Html, error?: string): Html {
  return html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>${title} · Tidysum</title>
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="/hosted.css" />
  </head>
  <body>
    <main>
      <a class="brand" href="/"><img src="/favicon.svg" alt="" width="30" height="30" />Tidysum</a>
      <h1>${title}</h1>
      ${error ? html`<p class="error" role="alert">${error}</p>` : ""} ${body}
    </main>
  </body>
</html>`;
}

const password = (label: string, name: string, autocomplete: string) =>
  html`<label>${label}<input name="${name}" type="password" autocomplete="${autocomplete}" maxlength="200" required /></label>`;

const code = (label = "Code from your authenticator app") =>
  html`<label>${label}<input name="code" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="40" required /></label>`;

export const signInPage = (o: { email?: string; next?: string; error?: string }) =>
  page(
    "Sign in",
    html`<form method="post" action="/sign-in">
        <input type="hidden" name="next" value="${o.next ?? ""}" />
        <label>Email<input name="email" type="email" autocomplete="username" value="${o.email ?? ""}" maxlength="200" required /></label>
        ${password("Password", "password", "current-password")}
        <label>
          Code from your authenticator app
          <input name="code" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="40" />
          <span class="muted small">Or one of your recovery codes. Leave it empty if you never set the app up.</span>
        </label>
        <button>Sign in</button>
      </form>
      <p class="muted small">New here? <a href="/join">Join with an invite code</a>.</p>`,
    o.error,
  );

export const joinPage = (o: {
  invite?: string;
  name?: string;
  email?: string;
  country?: string;
  error?: string;
}) =>
  page(
    "Join Tidysum",
    html`<p class="muted">Tidysum finds what your money costs you, and your own AI agent fixes what you approve.</p>
      <form method="post" action="/join">
        <label>Invite code<input name="invite" value="${o.invite ?? ""}" autocomplete="off" spellcheck="false" maxlength="100" required /></label>
        <label>Your name<input name="name" value="${o.name ?? ""}" autocomplete="name" maxlength="80" required /></label>
        <label>Email<input name="email" type="email" value="${o.email ?? ""}" autocomplete="username" maxlength="200" required /></label>
        <label>
          Password
          <input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="200" required />
          <span class="muted small">At least 12 characters.</span>
        </label>
        <label>
          Where you live
          <select name="country">
            ${COUNTRY_CODES.map(
              (c) =>
                html`<option value="${c}" ${c === (o.country ?? "US") ? raw("selected") : ""}>${COUNTRIES[c].name}</option>`,
            )}
          </select>
        </label>
        <label class="check">
          <input type="checkbox" name="understood" value="yes" required />
          <span>
            I understand that Tidysum is software, not a financial adviser, that its numbers are
            estimates, and that the accounts I link and their transactions are stored on this
            server.
          </span>
        </label>
        <button>Continue</button>
      </form>
      <p class="muted small">Already have an account? <a href="/sign-in">Sign in</a>.</p>`,
    o.error,
  );

export const enrollPage = (o: { secret: string; uri: string; error?: string }) =>
  page(
    "Set up your sign-in code",
    html`<p>Scan this with an authenticator app, such as the one in your password manager. Signing in then takes your password and a code from the app.</p>
      <img class="qr" alt="QR code for your authenticator app" src="data:image/svg+xml;base64,${Buffer.from(qrSvg(o.uri)).toString("base64")}" />
      <p class="small">Can't scan it? Type this key in: <code>${o.secret}</code></p>
      <form method="post" action="/two-step">
        ${code("The code it shows")}
        <button>Turn it on</button>
      </form>`,
    o.error,
  );

export const recoveryPage = (codes: string[], next: string) =>
  page(
    "Keep these recovery codes",
    html`<p>If you lose your phone, each of these signs you in once instead of the app's code. They are shown only now, so save them somewhere safe.</p>
      <ul class="codes">${codes.map((c) => html`<li><code>${c}</code></li>`)}</ul>
      <p><a href="${next}">I've saved them, continue</a></p>`,
  );

export const consentPage = (o: {
  name: string;
  /** Who vouches for the name: the site its metadata address is on; null when it only says so. */
  site: string | null;
  /** Where the person is sent back to. */
  returnsTo: string;
  /** It goes to an app on the person's own computer. */
  local: boolean;
  email: string;
  request: Record<string, string>;
}) =>
  page(
    `Connect ${o.name}?`,
    html`<p>This agent wants to use Tidysum as <strong>${o.email}</strong>. It will be able to:</p>
      <ul>
        <li>read your accounts, transactions, investments and what Tidysum found</li>
        <li>read and carry out the actions you approve, and suggest new ones</li>
        <li>record what it did, and what you tell it</li>
      </ul>
      <p>It can't approve anything, move money through Tidysum or see your bank sign-ins. You can disconnect it at any time.</p>
      <p>You'll be sent back to <strong>${o.returnsTo}</strong>.</p>
      ${
        o.site
          ? html`<p class="muted small">Its name comes from ${o.site}.</p>`
          : html`<p class="note small">The agent gave this name itself, and Tidysum can't check it. Connect it only if you just started this from your agent.</p>`
      }
      ${o.local ? html`<p class="note small">That address is an app on your own computer. Connect it only if you just started this there.</p>` : ""}
      <form method="post" action="/authorize">
        ${Object.entries(o.request).map(
          ([k, v]) => html`<input type="hidden" name="${k}" value="${v}" />`,
        )}
        <button name="answer" value="yes">Connect</button>
        <button class="quiet" name="answer" value="no" formnovalidate>Cancel</button>
      </form>`,
  );

const day = (d: Date) => d.toISOString().slice(0, 10);

export const accountPage = (o: {
  email: string;
  mcpUrl: string;
  agents: { id: string; name: string; createdAt: Date; lastUsedAt: Date | null }[];
  error?: string;
}) =>
  page(
    "Your account",
    html`<p class="muted">Signed in as ${o.email}. <a href="/">Back to Tidysum</a></p>
      <form method="post" action="/sign-out"><button class="quiet">Sign out</button></form>
      <section>
        <h2>Connected agents</h2>
        <p>To connect one, add this address to it as a custom connector or MCP server: <code>${o.mcpUrl}</code></p>
        ${
          o.agents.length
            ? html`<ul class="agents">
              ${o.agents.map(
                (a) => html`<li>
                  <span>${a.name}<br /><span class="muted small">Connected ${day(a.createdAt)}${a.lastUsedAt ? `, last used ${day(a.lastUsedAt)}` : ""}</span></span>
                  <form method="post" action="/account/disconnect">
                    <input type="hidden" name="id" value="${a.id}" />
                    <button class="quiet" aria-label="Disconnect ${a.name}">Disconnect</button>
                  </form>
                </li>`,
              )}
            </ul>`
            : html`<p class="muted">None yet.</p>`
        }
      </section>
      <section>
        <h2>Change your password</h2>
        <p class="muted small">Signs you out everywhere else and disconnects every agent.</p>
        <form method="post" action="/account/password">
          ${password("Password now", "password", "current-password")}
          ${password("New password", "new_password", "new-password")} ${code()}
          <button>Change password</button>
        </form>
      </section>
      <section>
        <h2>Delete your account</h2>
        <p>Disconnects your banks and agents and deletes your data here right away. The log of what Tidysum recommended and what you decided is kept for 7 years, account names and balances in it included. This can't be undone.</p>
        <form method="post" action="/account/delete">
          ${password("Password", "password", "current-password")} ${code()}
          <button class="danger">Delete my account</button>
        </form>
      </section>`,
    o.error,
  );

export const messagePage = (title: string, message: string) =>
  page(title, html`<p>${message}</p><p><a href="/">Back to Tidysum</a></p>`);
