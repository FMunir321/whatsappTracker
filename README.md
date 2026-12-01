# WATracker — WhatsApp Group & Community Auto-Forwarding

A self-hosted Node.js app that links to your WhatsApp account (like WhatsApp Web) and **automatically copies new messages from selected groups / community groups into other groups you choose** — optionally **only messages from the group's administrators, or from the specific admins you pick**. Managed from a modern web dashboard.

> Example: every message an admin posts in **Trading Signals** is automatically sent into **My Private Signals**. Ordinary members' chatter is ignored. You never forward anything by hand.

Built on [`@innovatorssoft/baileys`](https://www.npmjs.com/package/@innovatorssoft/baileys) **7.4.11** (installed from npm, pinned to that exact version).

---

## ⚠️ Read first

- This uses an **unofficial** WhatsApp client library. Automating a personal account is against WhatsApp's Terms of Service and **can get the number banned**. Use a number you can afford to lose, keep volumes reasonable, and keep the *Delay between sends* setting on.
- Only forward content you are allowed to redistribute. Forwarding from groups whose members did not agree to it can breach their privacy and local law.
- **Run only one copy of the app per WhatsApp session.** Two copies using the same session kick each other off ("session replaced").

---

## Features

| Area | What you get |
|---|---|
| Connection | QR-code linking in the dashboard, persistent session (no re-scan after restart), automatic reconnect with back-off, clear status, reconnect / disconnect / logout (with confirmation) |
| Groups | Automatic discovery of all your groups **and community groups** (incl. announcement groups), search and type filter, member and admin counts, live updates when groups are renamed/joined/left |
| **Admin filtering** | Per rule: **All members**, **Admins only**, or **Selected admins**. Admins are read from WhatsApp group metadata (Admin / Super admin); phone-number and private-LID identities are matched; fails closed when the sender or admin list can't be verified; promotions/demotions apply instantly; new admins are never auto-selected |
| Rules | Guided 6-step wizard (Source → Destination → Admin filter → Message filters → Forwarding → Review), search and status filter, enable/disable, edit, delete with confirmation, warnings for missing groups or no-longer-admin selections, global pause |
| Message types | Text, images (+captions), videos (+captions), GIFs, video notes, documents & PDFs, audio, voice notes, stickers, locations, contacts, polls, events. Unsupported types are logged as a warning — never a crash |
| Sending modes | **Copy** (new message, no "Forwarded" label, media re-used by reference) · **Forward** (WhatsApp "Forwarded" label) · **Copy & re-upload** (downloads and uploads media again) |
| Optional header | Source group name and/or sender name (or name + phone number when WhatsApp shares it). Off by default for privacy |
| Filters (per rule) | All / text only / media only · only-if-contains keywords · never-if-contains keywords · include or ignore your own messages |
| Duplicate protection | SQLite-backed, atomic per *(source message → destination)*; survives reconnects, duplicate events and restarts; works across rules; loop protection for A→B→A setups |
| Dashboard | Sidebar navigation (collapsible), light theme by default + full dark theme, live KPIs from real data, live activity feed, responsive from phone to desktop |
| Logs | Live activity log with status, rule and text filters: detected, attempts, forwarded, failed (with reason), skipped (with reason), sender name where relevant; structured JSON app logs (pino) |
| Security | Optional HTTP Basic auth with lockout (off by default; dashboard only on 127.0.0.1), CSRF protection, strict CSP, secrets in `.env`, session files never served, credentials redacted from logs |

---

## Requirements

- **Node.js 22.13 or newer** (Node **24 LTS** recommended). The app uses Node's built-in SQLite, so no database server or native build tools are needed.
- A WhatsApp account on a phone (to scan the QR code).
- Internet access.

---

## Installation on Windows

1. **Install Node.js**: download the **LTS** installer from <https://nodejs.org> and run it (defaults are fine).
   Open **PowerShell** and check:
   ```powershell
   node -v   # must be v22.13.0 or higher
   ```
2. **Get the project** into a folder, e.g. `D:\Watracker`.
3. **Install dependencies**:
   ```powershell
   cd D:\Watracker
   npm install
   ```
4. **Create your settings file** (required):
   ```powershell
   Copy-Item .env.example .env
   notepad .env
   ```
   Set `DASHBOARD_PASSWORD` to a long random password. **The app refuses to start without one**, because the dashboard shows your groups, activity and the WhatsApp login QR code.
5. **Start the app**:
   ```powershell
   npm start
   ```
6. Open **<http://127.0.0.1:3000>** in your browser.

> Settings are read from **`.env`**, not `.env.example`. If you don't create `.env`, the defaults are used.

To stop the app press **Ctrl + C** in the PowerShell window.
`npm run dev` does the same as `npm start`, and also restarts automatically when you edit files in `src/`.

### Upgrading from the previous version

Stop the old app and run `npm start` again. Your existing database is **upgraded automatically** on start (new columns are added; nothing is deleted). Existing rules keep working exactly as before — they are set to **All members**. Your WhatsApp session is kept, so no new QR scan is needed.

---

## 1. Connect WhatsApp with the QR code

1. Start the app, open the dashboard and click **WhatsApp Connection** in the sidebar.
2. A QR code appears (status *Waiting for QR scan*).
3. On your phone open **WhatsApp → ⋮ Menu (Android) / Settings (iPhone) → Linked devices → Link a device**, and scan the code.
4. Within a few seconds the status becomes **Connected** and your groups load automatically.

The session is saved in `data/auth/`. After a restart the app reconnects **without** a new QR code.
The QR code refreshes automatically (the page shows how long ago it was updated); if you're too slow, just scan the new one.
To link a different number: **WhatsApp Connection → Log out**, then scan again.

## 2. Create a forwarding rule

Click **Forwarding Rules → Create rule** (or **Use as source / Use as destination** on the *Groups & Communities* page). A 6-step wizard guides you:

1. **Source** — search and pick the group to monitor. Member and admin counts are shown.
2. **Destination** — pick the group to send to. Communities themselves can't receive messages; pick one of their groups (e.g. the announcement group). You must be allowed to post there.
3. **Admin filter** — *All members*, *Admins only* or *Selected admins* (see below).
4. **Message filters** — all / text only / media only, include and exclude keywords, whether to include your own messages.
5. **Forwarding** — *Copy*, *Forward* or *Copy & re-upload*, plus an optional header (source group name, sender).
6. **Review** — check the summary, optionally name the rule, keep **Enable this rule** on and click **Save rule**.

From then on every **new** message in the source group that passes the filters is sent to the destination. Watch it happen live on the **Dashboard** or in **Activity Logs**.
Turn a rule on or off any time with its switch, or use **Pause** in the top bar to stop all forwarding.

## 3. Admin-specific forwarding

Use this when a group has many members but you only want what the **administrators** post (signals, announcements, …).

| Mode | Forwards messages from |
|---|---|
| **All members** | Everyone (the default, same as before) |
| **Admins only** | Anyone who is currently an Admin or Super admin of the source group |
| **Selected admins** | Only the administrators you tick — and only while they are still admins |

**Using *Selected admins***
1. In the wizard's **Admin filter** step choose **Selected admins**. The group's administrators load from WhatsApp, each with an *Admin* or *Super admin* badge.
2. Search the list and tick the admins you want, or use **Select all** / **Deselect all** (these act on the admins your search currently shows). The counter shows *N of M selected*.
3. Click **Refresh admins** at any time to reload the list from WhatsApp.
4. Continue and save. Selections are stored by WhatsApp participant ID, so they survive name changes.

**How it behaves**
- Admin status always comes from WhatsApp's group data — **never from names or message text**. WhatsApp may identify the same person by phone number or by a private ID (LID); both are matched.
- The check happens **before** anything else (including any media download), for every message type.
- **Fails closed:** if the sender can't be identified, or the admin list can't be loaded, the message is **not** forwarded and the reason is logged.
- **Role changes** apply immediately: a demoted or removed admin's messages stop being forwarded, and a warning appears in Activity Logs and on the rule.
- **Newly promoted admins are never selected automatically** — edit the rule to add them (Activity Logs notes when a group gets new admins).
- If a selected admin is no longer an admin, the selection is **kept but inactive** and shown as *Not admin* in the wizard and as a warning on the rule, until you remove it.
- Names: WhatsApp often hides phone numbers in groups. Admins appear with their display name once they have posted (or from your contacts); otherwise as *Hidden number ·1234*.
- To view any group's admins without creating a rule: **Groups & Communities → Admins**.

### Sending modes

| Mode | What the destination sees | Notes |
|---|---|---|
| **Copy** | A normal new message from you, no "Forwarded" label | Media isn't downloaded: the same encrypted file on WhatsApp's servers is reused (exactly how WhatsApp's own Forward works), so it is fast and keeps the original quality. Optional header goes into the text/caption |
| **Forward** | The message with WhatsApp's **"Forwarded"** label | Content is untouched; the optional header is sent as a separate message just before it |
| **Copy & re-upload** | A normal new message, with freshly uploaded media | Downloads and re-uploads media. Slower and uses bandwidth, but the copy doesn't depend on the original upload. Text and other non-media messages are copied as in *Copy* |

Quotes/replies and @mentions are removed from copies, because they point at people and messages in the source group.

---

## How duplicate protection works

- Before sending, the app atomically records *(source group, message ID, destination)* in SQLite. A second claim for the same combination is refused, so a message is sent **at most once per destination**, even if WhatsApp delivers the event twice, the connection drops and reconnects, two rules point to the same destination, or the app restarts.
- IDs of messages the app itself sends are recorded **before** sending, and are never forwarded again. That prevents loops (A→B plus B→A) and chains.
- Messages older than **Settings → Ignore messages older than** (default 60 min) are not forwarded. This stops a flood of old messages after the app was offline for a long time. Set it to 0 to forward the whole backlog.
- Records are pruned after *Duplicate-protection memory* days (default 30).

---

## Dashboard tour

- **Dashboard** — live KPIs from real data (connection, active rules, source and destination groups, forwarded and skipped in the last 24 h), recent activity feed, rules at a glance, and a prompt when WhatsApp needs attention.
- **WhatsApp Connection** — status, account, session state, QR code with instructions, Reconnect / Disconnect / Log out (confirmed).
- **Forwarding Rules** — search, status filter (All / Enabled / Disabled), per-rule switch, mode and admin-filter badges, edit, delete (confirmed), shortcut to that rule's activity.
- **Groups & Communities** — search, type filter, member/admin counts, community membership, which rules use each group, **Admins** viewer, *Use as source / destination*.
- **Activity Logs** — time, status, route, sender (only for rules that use admin filters or sender headers), type, reason/error; filters by status, rule and text; live updates; *Load older*.
- **Settings** — Application (theme Light/Dark/System, compact sidebar), WhatsApp connection, Message processing, Logging, Security (read-only; no secrets shown).

The theme toggle (moon/sun) is in the top bar; the sidebar collapses with **Collapse** at its bottom (on phones it opens with the ☰ button).

---

## Configuration (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Address the dashboard listens on. `0.0.0.0` makes it reachable from the network |
| `PORT` | `3000` | Dashboard port |
| `DASHBOARD_USER` | `admin` | Dashboard login user |
| `DASHBOARD_PASSWORD` | *(required)* | Dashboard password. The app will not start without it (unless `ALLOW_NO_AUTH=true` on `127.0.0.1`) |
| `ALLOW_NO_AUTH` | `false` | Knowingly run with no login; only allowed with `HOST=127.0.0.1` |
| `ALLOWED_HOSTS` | *(empty)* | Extra host names the dashboard may be opened under (your domain behind a proxy). `localhost` / `127.0.0.1` always work; any other `Host` header is rejected (anti DNS-rebinding) |
| `WA_FETCH_LATEST_VERSION` | `true` | One anonymous GET of a version number from the WhatsApp library author's GitHub at startup. `false` = no third-party request at all |
| `TRUST_PROXY` | *(off)* | Set (e.g. `loopback`) when behind nginx/Caddy |
| `DATA_DIR` | `./data` | SQLite database folder |
| `AUTH_DIR` | `./data/auth` | WhatsApp session folder (**secret**, never share or commit it) |
| `LOG_LEVEL` | `info` | App log level (can also be changed in Settings) |
| `BAILEYS_LOG_LEVEL` | `warn` | Log level of the WhatsApp library |
| `LOG_FILE` | *(off)* | Also write JSON logs to this file |
| `WA_BROWSER_NAME` | `WATracker` | Name shown under *Linked devices* on your phone |

---

## Running continuously on a VPS (Ubuntu / Debian)

```bash
# 1. Install Node.js 24 LTS
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs

# 2. Copy the project to the server (git clone, scp or sftp), WITHOUT node_modules and data/
cd /opt/wa-forwarder
npm ci --omit=dev          # or: npm install

# 3. Configure
cp .env.example .env
nano .env                  # keep HOST=127.0.0.1 (use the SSH tunnel below); set DASHBOARD_PASSWORD if exposing it

# 4. Run it forever with PM2 (auto-restart on crash and on reboot)
sudo npm install -g pm2
pm2 start ecosystem.config.js
pm2 save
pm2 startup                # run the command it prints, once

# Useful commands
pm2 logs wa-forwarder      # live logs
pm2 restart wa-forwarder
pm2 stop wa-forwarder
```

**Opening the dashboard securely.** Keep `HOST=127.0.0.1` and use an SSH tunnel from your PC:

```powershell
ssh -L 3000:127.0.0.1:3000 user@your-vps-ip
```

Then browse to <http://127.0.0.1:3000> on your PC and scan the QR code as usual.

If you want the dashboard on a domain instead, **set `DASHBOARD_PASSWORD`** and put it behind a reverse proxy with **HTTPS** (Basic auth over plain HTTP exposes the password). For example with Caddy, whose config file is `/etc/caddy/Caddyfile`:

```
forwarder.example.com {
    reverse_proxy 127.0.0.1:3000 {
        flush_interval -1
    }
}
```

Also set `TRUST_PROXY=loopback` and `ALLOWED_HOSTS=forwarder.example.com` in `.env` (otherwise the Host check rejects the domain). (`flush_interval -1` keeps the live log streaming.)

**Moving an existing session** to the VPS: stop the app on your PC and copy the whole `data/` folder over. Never run both at the same time.

**Running continuously on Windows** instead: `npm install -g pm2`, then `pm2 start ecosystem.config.js` and `pm2 save`. To start it at boot, use the `pm2-installer` project or a Task Scheduler task that runs `pm2 resurrect` at logon.

**Backups:** back up `data/` (rules, settings, history, session). Treat `data/auth/` like a password.

---

## Testing

### Automated tests

```powershell
npm test
```

65 tests, none of which need a WhatsApp connection. They cover:
- per-rule filters (types, include/exclude keywords, own messages)
- the database: rules CRUD, atomic duplicate claims across rules, persistence across restarts, settings, log pruning, group renames
- message detection and classification: text, images, video, audio, voice notes, documents/PDF, stickers, locations, contacts, polls, ephemeral and view-once wrappers
- the forwarder for every mode. Generated messages are validated with Baileys' own raw-message builder and protobuf encoder: captions and headers, removed quotes and mentions, "Forwarded" metadata, poll secrets, media download failures
- the processing pipeline with a fake WhatsApp connection: routing, duplicate events, multiple rules, loop protection, age limit, unsupported messages, failure isolation, pause
- the HTTP API: authentication, CSRF guard, security headers, no access to session files, group search, rule validation and lifecycle, settings validation
- **admin filtering**: admin discovery (Admin/Super admin, phone-number + LID identities, names), All members / Admins only / Selected admins, selected admin forwarded, unselected admin and ordinary member rejected, unknown sender rejected, missing metadata fails closed, on-demand metadata fetch and caching, promotion/demotion/removal, multiple rules with different selections, stale selections kept and reported, persistence across restarts, the admin API endpoints, and the automatic database migration from the previous version (also verified on a copy of a real previous-version database)

The dashboard was also exercised in headless Chrome against the real server with a simulated WhatsApp connection: every page in light and dark theme, desktop/tablet/phone widths, creating a *Selected admins* rule through the wizard (search, select-all on a filtered list, validation), toggling, deleting with confirmation, saving settings, pausing/resuming and log filtering — with no JavaScript errors.

A startup check was also run against the real WhatsApp servers: the app connected, received a QR code, served the dashboard and live events, and handled a manual reconnect. Everything after pairing (actually receiving and sending messages) needs your phone, so use the manual checklist below.

### Manual test checklist (real WhatsApp)

Use two test groups you control, e.g. *Test Source* and *Test Dest*. A second phone is helpful to send "incoming" messages.

1. **QR login**: `npm start`, scan the QR code → status *Connected*, your name shows under Account.
2. **Session persistence**: Ctrl+C, `npm start` again → connects **without** a QR code.
3. **Group discovery**: *Groups* tab lists your groups; search finds *Test Source*; community groups show their community.
4. **Rule**: create *Test Source → Test Dest* (Copy, all types) → the rule appears, enabled.
5. **Text**: from the second phone send `hello` in *Test Source* → it appears in *Test Dest*; Activity shows *Detected → Attempt → Forwarded*.
6. **Media**: send an image with a caption, a video, a PDF, a voice note, an audio file and a sticker → each arrives with its caption. Repeat with the *Forward* mode (shows "Forwarded") and with *Copy & re-upload*.
7. **Header**: enable *Add the source group name* and *Sender name* → the header appears above the text/caption.
8. **Filters**: set *Text only* → an image is logged as *Filtered*. Set an include keyword → only matching messages pass. Send a message from your own phone → *Filtered: own message* (unless enabled).
9. **Duplicates**: click **Reconnect** in Settings while sending messages → no message arrives twice (look for *Duplicate* entries in Activity). Restart the app → old messages are not re-sent.
10. **Reconnection**: switch off the PC's network for a minute → status *Reconnecting…*; switch it on → *Connected* again, and messages sent meanwhile (newer than the age limit) are forwarded.
11. **Disable / delete**: toggle the rule off → nothing is forwarded; delete it → it's gone after a restart too.
12. **Error handling**: create a rule into a group where only admins can post (and you aren't one) → Activity shows *Failed* with the reason, and other rules keep working.
13. **Admins only**: set a rule to *Admins only*. An admin posts → forwarded; an ordinary member posts → *Filtered: sender is not a group admin*.
14. **Selected admins**: select one admin. That admin posts → forwarded; another admin posts → *Filtered: admin "…" is not selected for this rule*.
15. **Role change**: demote the selected admin in WhatsApp → their next message is filtered and a warning appears on the rule; promote someone new → they are **not** forwarded until you add them.
16. **Refresh admins**: change an admin in WhatsApp, then press **Refresh admins** in the wizard or the Admins viewer → the list updates and your selections are preserved.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `node:sqlite` / "No such built-in module" | Node is too old. Install Node 22.13+ (24 LTS recommended) |
| Admins *unavailable* / *Filtered: group admin list unavailable* | WhatsApp is disconnected or didn't answer. Reconnect, then press **Refresh admins**. Admin-filtered rules deliberately forward nothing until admins can be verified |
| An admin shows as *Hidden number ·1234* | WhatsApp hides their number in this group. Their name appears after they post a message |
| Status **Session replaced** | Another copy of the app (or another tool) uses the same session. Stop it, then press **Reconnect** |
| Status **Logged out** | The device was removed on the phone. A new QR code is shown automatically; scan it |
| QR code never appears | Check the console for network errors; the server may be blocking outgoing WebSocket connections |
| A group is missing | **Groups → Refresh from WhatsApp**. You must be a current member |
| Message shows *Failed: not-authorized / forbidden* | You can't post in the destination group (admin-only or you were removed) |
| Nothing forwarded after a long outage | Messages older than *Ignore messages older than* are skipped by design; raise it in Settings |
| Port already in use | Change `PORT` in `.env`, or stop the other copy of the app |
| Login prompt / password not accepted | The password is read from `.env` (not `.env.example`). Empty it to disable login, then restart |

For more detail set **Settings → Application log level → debug**, or `BAILEYS_LOG_LEVEL=info` in `.env` (very verbose).

---

## Known limitations

- **View-once** media is never forwarded (privacy). It is logged as *Unsupported*.
- **Edits, deletions and reactions** in the source group are not mirrored to copies already sent.
- Messages the app sent are never re-forwarded, so **chains aren't followed**: with rules A→B and B→C, A's messages stay in B. Add an A→C rule if you need that.
- Delivery is **at most once**. If the app is killed in the exact moment between claiming and sending a message, that one message is not retried (Activity keeps showing *Attempt* without *Forwarded*). This is deliberate, to never risk duplicates.
- Poll **votes** in the destination are separate from votes in the source.
- **Channels** (newsletters), **status updates** and **broadcast lists** are ignored.
- Messages are only seen while the app is connected (or within the backlog WhatsApp delivers on reconnect).
- Admin status is checked when a message is processed. Messages that arrive in a backlog after downtime are checked against the *current* admin list.
- Admin names depend on what WhatsApp shares; some admins are shown as *Hidden number* until they post.

---

## Project structure

```
src/
  index.js                 entry point: HTTP server, graceful shutdown
  app.js                   wires all services together
  config.js                environment configuration (.env)
  logger.js                structured logging (pino), secret redaction
  db/database.js           SQLite (node:sqlite): rules, settings, dedupe, activity log, group cache
  whatsapp/connection.js   Baileys socket: QR, session, reconnect/back-off, send, media download
  whatsapp/groups.js       group & community discovery, metadata + admin cache, role changes, participant names
  whatsapp/messageUtils.js message unwrapping, type detection, text/caption extraction
  services/processor.js    message listener: rule matching, admin filter, filters, dedupe, serial send queue, retries
  services/admins.js       admin discovery, sender identification, admin filter decisions
  services/forwarder.js    builds and sends copies/forwards for each mode, headers
  services/filters.js      per-rule filter logic
  services/rules.js        rule validation
  services/activity.js     activity log (DB + live push + app log)
  api/routes.js            REST API
  api/events.js            Server-Sent Events for live dashboard updates
  api/security.js          Basic auth + lockout, CSRF guard, security headers
public/                    dashboard (HTML/CSS/JS, no build step; theme.js applies the theme before first paint)
test/                      automated tests (node:test)
data/                      created at runtime: database + WhatsApp session (git-ignored)
ecosystem.config.js        PM2 config for running continuously
```

### REST API (Basic auth only when a password is set; POST/PUT/PATCH/DELETE always need the header `X-Requested-With: fetch`)

| Method & path | Purpose |
|---|---|
| `GET /api/status` | Connection state, queue, 24 h counters, overview, security info (no secrets) |
| `GET /api/events` | Live updates (Server-Sent Events) |
| `GET /api/groups?search=` · `POST /api/groups/refresh` | List/search groups · re-fetch from WhatsApp |
| `GET /api/groups/:jid/admins` · `POST /api/groups/:jid/admins/refresh` | A group's administrators (+ stale selections per rule) · force refresh from WhatsApp |
| `GET/POST /api/rules` · `GET/PUT/DELETE /api/rules/:id` · `PATCH /api/rules/:id/enabled` | Manage rules (`adminFilter`: `all` / `admins` / `selected`; `selectedAdmins`: `[{ id, ids, name }]`) |
| `GET /api/logs?limit=&events=a,b&ruleId=&search=&beforeId=` · `DELETE /api/logs` | Activity log |
| `GET/PUT /api/settings` | Settings |
| `POST /api/connection/reconnect` · `/disconnect` · `/logout` | Connection controls |
| `POST /api/forwarding/pause` `{ "paused": true }` | Pause or resume all forwarding |
| `GET /healthz` | Unauthenticated health check (for monitoring) |
