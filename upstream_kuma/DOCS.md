# Upstream Kuma

## How checking works

Every monitor runs on its own interval, but it only touches the network when its **parents are up**.

At most 16 checks run at once (4 of them SNMP), so a big setup doesn't swamp a small host when everything is checked together: at startup, or when a monitor high up comes back and everything below it is checked straight away. The rest wait their turn, and a check's timeout only starts when it runs. **Check now** and edits go to the front of the queue.

| Status | Meaning |
|---|---|
| **Up** | The last check passed. |
| **Pending** | A check failed and it is retrying (see *Retries before down*), or a parent is itself still retrying. |
| **Down** | Failures confirmed and the parents are up, so this is the root cause. An alert is sent. |
| **Blocked upstream** | Not checked, because something above it is down. Listed in that monitor's alert instead of alerting itself. |
| **Source down** | A Zabbix host or Home Assistant entity that can't be read because its source (the Zabbix server, the Home Assistant instance) is down. Shown grey like a blocked monitor and listed in the source's alert, but it blocks nothing: what's under it is still checked. See [Sources](#sources). |
| **Paused** | Not checked. A paused monitor never blocks the monitors beneath it. |

When a monitor fails:

1. It retries `Retries before down` times, `Retry every` seconds apart.
2. It then **re-checks its parents** before blaming itself. If a parent turns out to be down, the alert is raised on the parent instead.
3. The down monitor sends **one alert** to the channels its notification rules pick (see [Notifications](#notifications)). The subject is `Alert: <name> is unreachable` (ping/TCP/DNS) or `Alert: <name> is down`, and the body lists every monitor that is now blocked beneath it.
4. When it recovers you get `Resolved: <name> is back up`, and the monitors directly beneath it are re-checked immediately. Each of those then re-checks its own children, so recovery flows down one level at a time.

After a restart, monitors that were already down don't alert again.

### Multiple parents

A monitor can have several parents. With more than one parent, choose one of:

- **Blocked if any parent is down** (default): it depends on all of them, e.g. an app that needs both its host and its database.
- **Blocked only if every parent is down**: redundant paths, e.g. a service reachable over either of two WAN links.

### Groups

A *group* is a plain folder. It has no check of its own and never blocks what's inside it. It shows the worst status of its contents. Groups usually stand for a place (a site, a building, a rack), so Flows draws them as circles showing just their icon, big (a logo on a light disc), to show where things branch. Hover one, or Tab to it, for its name; a traced group keeps its name showing.

## Arranging monitors

The monitor list is on the left. To give it more room:

- **Resize it** by dragging the gap between the list and the rest of the page. Double-click the gap to reset the width; with the gap focused, the arrow keys resize it too. The width is remembered.
- **Scroll sideways** when names don't fit: names are never cut short, so a narrow list scrolls horizontally.
- **Pop it out** with the button next to **Edit** to fill the window. The button again, or <kbd>Esc</kbd>, puts it back. Opening a monitor also puts it back.

- **Edit button** (above the monitor list): drag a monitor onto another to move it underneath. Hold <kbd>Alt</kbd>/<kbd>⌥</kbd> while dropping to **add** that monitor as an extra parent instead of moving. Drop it on *Drop here to move to the top level* to make it top level. The row buttons are: **+** (add a monitor beneath), **⇅** (move, which also works on touch screens), **✎** (settings) and **⨯** (detach from this parent).
- **Change several at once:** shift-click (or ctrl/⌘-click) monitors in the list to select them, or select them in Flows. The selection box at the top of the list then offers **Select all** (everything the list shows, after a filter or search), and for the selection: **Tags**, pause/resume, **Check now**, **Edit settings…** (check interval, retries, timeouts, reminders, parent mode, paused or running, and, when they're all one type, that type's settings; only what you tick or change is saved) and **Move…**.
- **Move several at once:** select them as above, then, in Edit mode, drag any selected row or press **Move…** in the selection box, and they all move together. A selected monitor whose parent is also selected stays under that parent, so whole branches keep their shape. A monitor selected in the list moves away from the parent it was listed under; one selected in Flows has all of its parents replaced (unless you choose to keep them).
- **Monitor settings → Hierarchy**: the *Parent monitors* and *Dependent monitors* lists. They stay in sync: adding a parent here lists this monitor as that parent's dependent. Any choice that would create a loop is hidden.

## Flows

The dashboard diagram shows the whole hierarchy as streams: water flows from healthy monitors, runs dry below a monitor that is down, and goes still below blocked or paused ones.

It works like a map:

- **Move around** by dragging. On a touch screen, drag with one finger.
- **Pop it out** with the button next to **Select** to fill the window with the diagram. The button again, or <kbd>Esc</kbd> once nothing is traced or selected, puts it back.
- **Make it taller or shorter** by dragging the gap between Flows and **Recent events**. Double-click the gap to go back to sizing it automatically. The height is remembered.
- **Tree or rings:** the two buttons in the top-right corner switch the layout. **Tree** is a waterfall from top to bottom. **Rings** puts the first monitor that branches out (a core switch, say) in the middle, with the chain above it (WAN, firewall…) feeding in from the top, and spreads everything else around it with the streams winding outward. Several sites or closets each get their own wedge instead of sharing one very wide row, and devices with nothing below them are stacked a few rows deep around their switch. Distances are flexible, so the shape stays compact rather than perfectly round. A small diagram, such as a traced monitor, opens downward as a fan. Rings is the default; your choice is remembered.
- **Zoom** with <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + scroll, by pinching on a trackpad or touch screen, or with the **−** and **+** buttons in the corner. Click the percentage for actual size, and the corners button to fit everything in again. A plain scroll still scrolls the page. Zoomed out below 30%, each monitor shows just its icon and name; the status line and tags come back as you zoom in.
- The diagram starts out fitted to the space, and fits again when you trace a monitor or change the tag filter. When you leave a traced view, the monitor you traced stays where it is and the rest of the diagram fills in around it. Your zoom and position are otherwise kept, even when you open a monitor and come back.

- **Click a monitor** to trace it: the diagram shows only what it depends on (upstream) and what depends on it (downstream). Downstream monitors get a little smaller with each step away from it, so the nearest stand out. Click it again, press <kbd>Esc</kbd>, click empty space or use **Show all** to see everything. **Trace in Flows** on a monitor's page does the same.
- **Click the source** (the blue pool everything flows from) to trace from there: everything stays, and each monitor gets a little smaller with each step away from the source, so the top of your network stands out. Click it again or use **Show all** to go back.
- **The i button** (top-right corner of a monitor, on hover) opens a details panel with its status and how long it's been that way ("Up for 39d 6h"), response times, heartbeats and its full upstream and downstream lists. Click a monitor in those lists to trace that one instead. The panel's ⏸/▶ button pauses or resumes monitoring and the pencil opens its settings; **Full details →** opens the monitor's own page. A name or status line too long for its card scrolls while you hover the card.
- **Filter by status:** the counts above Flows (Up, Down, Blocked upstream, Pending, Paused) are filters. Click one to show only those monitors, click it again (or the filter's ×) to show all. One at a time, combined with any tag filter, and it narrows the monitor list (which says "Only down") and Recent events too.
- **A monitor's page** shows how long it has been in its status next to the badge, and its response-time chart zooms like the map: <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + scroll (or a pinch) zooms around the pointer, dragging moves back and forth in time, and **1h**, **24h**, **7d** and **30d** jump to the last hour, day, week or month. Pausing a monitor (from anywhere) adds a *Paused by* event naming who did it to its events and Recent events.
- **Click a monitor in the list** and Flows traces it with its details panel open, as if you'd clicked it there; its row stays highlighted. While you're on a monitor's full page, a click opens that monitor's full page instead.
- **Select monitors** to tag or move several at once: shift-click (or ctrl/⌘-click) them, or hold <kbd>Shift</kbd> and drag a box around them. <kbd>Alt</kbd>/<kbd>⌥</kbd>-drag removes from the selection instead. On a touch screen, tap **Select** first; one finger then draws the box and two fingers move and zoom. The selection is shared with the monitor list. See [Tags](#tags) and [Arranging monitors](#arranging-monitors).

## On a phone

On a phone (or any window up to 700px wide), the page changes shape so Flows gets the whole screen:

- **At the top:** how many monitors are up, down, blocked and pending.
- **At the bottom, a menu:** **Monitors** (the monitor list, with search and tags, as a sheet over Flows; tap a monitor to trace it), **Alerts** (with the number of unresolved problems), the **source** in the middle (back to Flows; once there, it leaves a trace, then fits everything in view), **Add** (a new monitor) and **Settings**.
- **Flows fills the screen** between the two. Pinch to zoom and drag to move around; tap a monitor to trace it, and its expand button for its details, which come up as a sheet (swipe it down to close it). The funnel at the top left filters by tag; it lights up while a filter is on. A traced monitor's name shows at the top; the rest of its line scrolls when it doesn't fit, and its × shows everything again. The layout and Fit buttons are at the bottom right.

**Add it to your home screen** (Safari → Share → *Add to Home Screen*) and it opens full screen like an app, with no browser bars. That works with the address you reach it on directly, for example `http://<home-assistant-ip>:8099` with direct access turned on (see [Add-on options](#add-on-options)). A home-screen app can't sign in to Home Assistant, so the ingress address only works inside the Home Assistant app. The home-screen app can also get **push notifications**: see [Push notifications on a phone](#push-notifications-on-a-phone).

## Settings

The **Settings** page has sections, listed on the left (on a phone, as tabs along the top): **General** (history retention, the public address that links in alerts point to, and the version), **Sources** (Home Assistant and Zabbix, see below), **Problem definitions** (what counts as a problem), **Notifications** (rules and channels), **Tags**, **Users** (accounts, what viewers see, single sign-on and Google), **Import & export** (monitors as a CSV file), **MIB library** and **Account** (your own password, linked sign-ins, push notifications on this device, and signing out). Keeping them here, away from the monitor list, means tags and notifications aren't changed by accident.

## Tags

Tags are coloured labels for grouping monitors across the hierarchy, for example by site, room or owner. They show as small pills along the bottom of each monitor in Flows and as coloured dots in the monitor list.

- **The list:** each level is drawn as a stream like Flows': flowing water, red dashes when the monitor above is down, grey when it's paused or blocked. With room, each monitor shows its last 10 heartbeats and its uptime; drag the list narrower and the heartbeats get shorter (hover them for the uptime), then turn into a status dot, so the names keep their room. The **valve** left of the search box turns the hierarchy off: closed, the list shows every monitor alphabetically (⑂ marks one with several parents); open it to bring the hierarchy back. Monitors only move in **Edit** mode, so a stray drag never rearranges anything.
- **Filter:** click tags at the top of the sidebar to show only monitors with those tags, in both the list and Flows. Monitors above a match stay visible, faded, so you can still see what the matches depend on. Filtering while you trace a monitor never moves you off it: if the filter would hide it, it stays (faded, with what's above it) and simply has nothing below it, and it goes once you leave the trace.
- **Any or all:** with a filter on, the two Venn-diagram buttons next to the tags choose how several tags combine. **Any** (both circles shaded, a union or full outer join) shows monitors with at least one of the tags. **All** (only the overlap shaded, an intersection or inner join) shows only monitors with every one of them. For example, pick *Cabin* and *Camera* with **All** to see just the cameras at the cabin.
- **Advanced filter:** for anything the pills can't express, click **Advanced** and build a filter, by clicking the operator buttons and tags under the box or by typing:

  | | |
  |---|---|
  | `Switch & Home` | both tags (`and` works too) |
  | `Home \| Cabin` | either tag (`or` or `,` work too) |
  | `!Retired` | not that tag (`not` works too) |
  | `Switch & (Home \| Cabin)` | parentheses group; `&` comes before `\|`, so this is the same as `Switch & Home \| Switch & Cabin` |

  It also takes **monitor types**: `type:snmp`, `type:http`, `type:ping`… (a button for each type you have), e.g. `type:snmp & !Home`. Types work in this filter only, not in notification rules or account scopes.

  Tag names aren't case-sensitive and can contain spaces (`Server room & Camera`). Put a name in double quotes if it contains one of the symbols, or is one of the words *and*, *or* or *not*. Clicking a tag or an operator inserts it at the cursor, so clicking *Wifi*, **&**, **(**, *Cabin*, **\|**, *Home* gives `Wifi & (Cabin | Home`; a bracket left open at the end is closed for you. The box says how many monitors match as you type, and **Filter** (or <kbd>Enter</kbd>) applies it. While it is on, the filter replaces the tag pills; click it to edit it, or × to clear it.
- **Recent events** follow the filter: with one on, they list the events of the monitors it matches.
- **From Flows:** any filter in use also shows next to the **Flows** title, with how many monitors match. Click it (or **+ Filter** when there is none) for the same controls as the list: the tag pills with **Any**/**All**, and **Advanced** for a filter expression.
- **Tag one monitor:** the **+** after its tags (on its page or in its Flows details panel) opens a menu of every tag beside it: tick to add, untick to remove, or **New tag…**. A click anywhere else closes it. The Tags field in its settings works too. When you add a tag to a monitor that has dependents, you can also add it to everything downstream (handy for tagging a whole site).
- **Tag many:** select monitors in Flows or the list (see above). **Tags** in the list's selection box opens the same menu for all of them (✓ all have it, – some do), or use Flows' selection bar, which shows every tag: ✓ means all selected monitors have it (click to remove it), `2/5` means some do and `+` means none do (click to add it). Tick **Include downstream** to apply to everything below the selected monitors as well. It starts unticked for every new selection.
- **Manage:** **Settings → Tags** lets you create, rename, recolour and delete tags. Deleting a tag only removes the label; monitors are not affected.
- **Default icon:** under **Settings → Tags**, **+ Icon** gives a tag an icon (built-in, in any colour, emoji, image URL or upload). Every monitor with that tag whose icon is set to *Automatic* shows it, e.g. a yellow bolt for everything tagged *UPS*. See [Icons](#icons).
- **Order:** **Edit order** under **Settings → Tags** lets you drag the tags (or move them with the arrows) into the order you like. When a monitor has several tags with icons, it shows the icon of the one highest in the order. Tags are listed in this order everywhere. New tags go to the end.

## Icons

Choose a monitor's icon under **Settings → General → Icon**:

| Option | |
|---|---|
| Automatic (default) | The icon of the monitor's tags, if one of them has one (the first in the tag order, see [Tags](#tags)). Otherwise HTTP monitors use the website's favicon and Minecraft monitors the server icon, groups show a folder, and other types have no icon. |
| Built-in | A set of simple icons for routers, servers, NAS boxes, databases, containers and more, in their usual light blue or any colour you pick. |
| Emoji | Any emoji. |
| Image URL | Any image, e.g. from the [dashboard-icons](https://github.com/homarr-labs/dashboard-icons) project. |
| Upload | PNG, JPEG, GIF, WebP, SVG or ICO, shrunk to 128 px. |
| None | No icon. |

**Size:** an image icon (an image URL, an upload, or an automatic favicon or server icon) has a size slider under it, from 50% to 200%, with a preview of how it sits in a group's circle and on a card. Bigger than 100% fills more of the circle; anything past the edge is cut off at the circle.

Favicons and image URLs are downloaded by the add-on and stored in its database, so the browser never has to reach the site (useful when Home Assistant is served over HTTPS and the site is plain HTTP, or only reachable from the add-on). The add-on checks for a favicon in the page's `<link rel="icon">` tags, then the site's home page, then `/favicon.ico`. Icons are refreshed weekly; saving the monitor fetches its icon again straight away.

## Problem definitions

**Settings → Problem definitions** says what counts as a problem, for notification rules to alert on. A **problem** is one that is happening: a definition that holds on a monitor right now, until it clears. Each definition has a **severity**, which its problems carry:

- **Info**: listed under *Unresolved* on the Alerts page, nothing else changes.
- **Warning**: the monitor's card pulses yellow in Flows, with a yellow mark in the list.
- **Severe**: the card pulses red, with a red mark in the list.

The pulse only shows while the monitor is up; a down monitor already shows red.

**Monitor down** is built in and always severe: a monitor fails its check (after its retries) while everything it depends on is up. One alert names it and lists every monitor cut off beneath it, reminders follow if the monitor has a reminder interval, and a resolved alert is sent when it comes back up. You can rename it, and turn the resolved alerts off.

**+ Add definition** adds a **value** definition: it watches something monitors measure, and a monitor has an open problem while a test on it holds. Start from a ready-made one (*UPS on battery*, *UPS battery low*, *UPS on bypass*, *CPU busy*, *Disk almost full*, *Memory almost full*, *Certificate expiring*, *Domain expiring*, *Slow response*) or **Custom**, an empty one where you choose what to read, and change anything. (The quickest way is usually from the monitor itself: see [Readings](#readings) below.)

- **For these monitors**: monitors picked by name.
- **And monitors by tag**: pills (any/all), or an **Advanced** expression like Flows' filter, which can also name monitor types: `Web & !Staging`, `type:dns`, `Home & type:snmp`. It adds to the monitors picked by name. With neither, the definition watches every monitor its readings fit: every SNMP and Zabbix monitor for CPU, every HTTPS monitor for a certificate, every monitor for response time. Picked monitors that were deleted since, or deleted tags, match nothing; a definition never quietly widens to everything. The ready-made UPS definitions pick a tag called *UPS* if you have one.
- **Readings**: what to read, and the test that makes it a problem. A reading is one of:
  - on any monitor: its **response time** (ms) or its check's **message** (the text on its card);
  - HTTP(S): the **status code**, the **response size**, the **days left** on its certificate or domain (see [Certificate and domain expiry](#certificate-and-domain-expiry));
  - DNS: the **answer** (its records);
  - Home Assistant: the entity's **state**, or any of its **attributes** by name (`battery_level`); for the instance itself, CPU, memory, disks and uptime, any other **System Monitor sensor**, and any **fact** it reports (*Core update*, *Healthy*, *Version*; see [Home Assistant's host](#home-assistants-host));
  - Minecraft: **players online**, the **server version**;
  - SNMP and Zabbix: **CPU load**, **memory use**, the **fullest disk**, a **disk by name** (`/var`), **uptime** (hours);
  - SNMP: any value by its **OID**, or an **interface** by name: its status, traffic in or out (Mbit/s) or utilization (%);
  - Zabbix: any **item** by its key.

  The test is a threshold for a number (*at least*, *above*, *at most*, *below*), or for text and numbers alike *is one of* / *is none of* some values (exact, any case) or *contains* / *doesn't contain* some text. A DNS answer *is one of* a value if any of its records is. A number test on something that isn't a number right now (a sensor that says *unavailable*) counts as can't be read, not as OK. When the MIB library knows an OID, its values are listed by name to tick. Different makes report the same thing in different places, so a definition can have several readings, and each monitor uses the **first one that fits it and that it answers**: *UPS on battery*, for instance, reads the standard UPS-MIB first (most UPS network cards, including Eaton, Tripp Lite and Vertiv), then APC's, Eaton's and CyberPower's own values. A reading can also be kept to one model of device or to certain monitors (see picking a value, below).
- **Open after N checks in a row**: more than 1 rides out short blips, such as a UPS self-test.
- **Include downstream monitors in the alert**: nothing below it is marked down (they keep being checked), but its alert lists them, so you know what's at risk. Handy for a UPS on battery.
- **Send a resolved alert when it clears.**

Each definition's card shows which monitors it watches and how many problems are open.

### Readings

A monitor's page has a **Readings** card listing everything its check measures, with its value now and the problem definitions that watch it (open or OK). **+ Problem** on a row makes it a problem definition on the spot: the test (a threshold, or the text it is, isn't or contains; *+ "…" (now)* adds the text it reads now), then either **a new problem definition**, with a name and severity, for **only this monitor**, the **monitors tagged like it** or **every monitor it can read**, or an existing definition to add the reading to (it then watches this monitor too, if it didn't). **More options…** opens the full form with all of that filled in. Interfaces and Home Assistant attributes are folded away until opened. Definitions reading something not on the card (an OID or Zabbix item) are listed under it. On SNMP and Zabbix pages, a value pinned with **+ Page** shows under **Values**, beside the ones definitions read, marked with its definition. If a device stops answering a value while its problem is open, the problem stays open until a reading says otherwise. Deleting a definition also deletes the rules that only alert about it. A definition only watches the monitors one of its readings fits (a CPU definition leaves websites alone); a monitor it picks that none of them fits is listed apart on its card.

**Picking a value.** A tagged monitor that answers none of a definition's readings is listed as **can't be read**, on the definition's card and on the monitor's page, with **Pick a value**. That opens the monitor's *All data* with a banner saying what you're looking for. Find the value (searching helps), press **+ Problem** on its row, and choose:

- **Problem when it**: the values that mean there's a problem (listed by name when a MIB knows them; the value it has now is underlined), or a number to compare with.
- **Label**: what the reading is called on the card (the maker's name, say).
- **Use it for**: any device that answers it (it goes last, after the existing readings), only devices of this model (same `sysObjectID`), or only this monitor.
- **Add it to**: an existing definition, or a **new problem definition**, which opens the definition form with that reading and the monitor's tags filled in.

**+ Problem** works on any row of *All data*, not only when picking, so it's also the way to alert on a value no ready-made definition covers. The dialog is the same as the Readings card's.

The **Alerts** page starts with **Unresolved**: every monitor that is down and every open problem, most severe first. Filter it by severity and by tag (pills or an expression). A problem on a monitor that isn't up shows its last known value. Below that is every alert that was sent, and which channels delivered it.

## Notifications

**Settings → Notifications** has two parts: notification rules and channels. What counts as a problem is set under **Settings → Problem definitions** (above).

**Notification rules** decide who hears about what. They're listed as a table, one rule per row, which reads like a sentence: *Alert* [channels] *when* [problems] *for* [tags]. A cell too long for its column fades out at the edge; hover it to see everything. **+ Add rule** starts a new one, and the pencil at the end of a row opens that rule (the bin deletes it): click a cell to change it, then **Save** (or **Add**, for a new rule). Nothing changes until you save, and **×** drops the edits.

- **Channels**: one or more of your channels.
- **When**: *any problem*, *warning or worse*, *any severe problem*, or only problems from the definitions you pick (see below).
- **Tags**: *all monitors*, or the monitors with any (or all) of the tag pills you pick, just like the tag filter. **Advanced** takes an expression such as `Camera & !Cabin`, and renaming a tag updates the rules that use it.
- **Upstream** (the checkbox column): a rule for some tags normally fires when a tagged monitor is the one at fault. With this ticked it also fires when an untagged monitor takes tagged ones down with it (say, the switch in front of your *Critical* NAS), and sends that alert, which lists them. It's on for new rules.

An alert goes to every channel of every rule that matches it, once per channel. A resolved alert also goes to every channel the alert it answers went to, so whoever heard something broke hears it's fixed. A send that fails because the service didn't answer, couldn't be reached or was busy is tried again after 5 seconds, 30 seconds and 2 minutes; one it refused (a wrong URL or token) isn't. The Alerts page shows each channel as sending (…), delivered (✓) or failed (✗; hover it for why). Alerts are still raised only for the **monitor that is actually down**, the top of the affected branch. A monitor's edit form shows where its alerts currently go. A rule that can't send anything (no channel, or its tags were deleted) gets a red edge; hover it to see why. With no rules, nothing is sent.

**Channels** are where alerts are delivered:

- **Home Assistant**: any `notify.*` service (e.g. `notify.mobile_app_pixel`), or `persistent_notification.create`. This works with no setup when running as an add-on.
- **ntfy, Discord, Slack, Google Chat, Telegram, Pushover, Gotify, Webhook, Email (SMTP)**: fill in the fields and use **Send test**. For Google Chat, add a webhook to the space (**Apps & integrations → Webhooks**) and paste its URL. Its alerts are cards: the status, the details (target, reason, time…), and the **flow**: the monitors above the one at fault, it, and the tree of monitors it took down, in Flows' colours. With a **public address** (Settings → General) they get an **Open in Upstream Kuma** button. A **Webhook** to a Google Chat URL sends the same card.

- **Pushover, ntfy and Home Assistant phones** get what a Google Chat card shows, as text: the status (with how many downstream monitors it cut off), the details (target, reason, time…) and the **flow** (the monitors above, the one at fault, and its downstream tree) with coloured dots. Tapping it opens the monitor in Upstream Kuma when there's a **public address** (Settings → General); Pushover adds it as a link, Home Assistant also as an **Open in Upstream Kuma** button. Without a public address, a Home Assistant notification opens Upstream Kuma's panel in Home Assistant instead.
  - **The logo**: Home Assistant's Companion app shows it beside the alert (as an attachment on an iPhone, as the notification's icon on Android), and so does ntfy on Android. Pushover always shows your Pushover application's icon: upload Upstream Kuma's ([icon.png](https://raw.githubusercontent.com/big-barlowe/upstream-kuma/main/upstream_kuma/icon.png)) as its icon at pushover.net.
  - Pushover shows the colours once a message is opened in its app; its notification banner is plain text.
- **Alert and resolved sounds** (Pushover, Home Assistant, ntfy): a down or problem alert and its "back up" / resolved alert can sound different.
  - **Pushover**: pick an **Alert sound** and a **Resolved sound** from Pushover's list, or type the name of a sound you uploaded to your Pushover account. Blank plays your default tone.
  - **Home Assistant** (the Companion app, `notify.mobile_app_…`): on an iPhone, give the full file name of a sound in the Companion app, such as `Tink.caf` (import the iOS sounds in the app's notification sound settings first) or a `.wav` you added. **Critical alerts** make down alerts and severe problems sound at full volume even when the phone is muted or in a Focus (iOS asks you to allow critical alerts for the app once). On Android, a sound belongs to a notification channel: alerts arrive on **Upstream Kuma alerts** and recoveries on **Upstream Kuma resolved**, so once one of each has arrived, set their sounds in Android's notification settings for the Companion app. Critical alerts on Android ring on the alarm volume.
  - **ntfy**: messages can't carry a sound; the phone plays the one set for the priority. Give **resolved alerts** a priority of their own (1 and 2 are silent), then in the ntfy Android app set a sound per priority (**Settings → Channel settings**) or per topic (the topic's **⋮ → Subscription settings → Custom notification settings**).
  - **Web push** always plays the device's standard notification sound: websites can't choose one.
- **Web push (phones, browsers)**: notifications straight to a phone's home-screen app (iPhone and iPad with iOS 16.4 or later, Android) or a desktop browser, with no other app. See *Push notifications on a phone* below.

The webhook channel POSTs JSON: `{ kind, title, message, time, monitor, problem, affected: [{ id, name, depth }], upstream, facts: [{ key, label, value }], url }`. `kind` is `down`, `up`, `problem` (a problem opened) or `resolved` (it cleared); `problem` is its definition, `{ id, name, severity }`, for the last two. `upstream` names the monitors above the one at fault (root first, through each one's first parent), `facts` are the message's details one by one, and `url` links to the monitor if a public address is set (else `null`). The other channels send severe problems as loudly as a monitor going down, and warnings a step below.

### Push notifications on a phone

A **Web push** channel is a channel like any other: rules decide which alerts it gets. What's different is who receives them: **each phone signs itself up**, rather than being typed into the channel. Make one push channel per kind of alert you want people to be able to pick, say *Push: everything* (a rule for any problem) and *Push: critical* (a rule for severe problems on monitors tagged *Critical*).

Then, on each phone:

1. Open Upstream Kuma at its **https://** address (push needs one; on an iPhone, Apple's push service won't accept anything else). Under Home Assistant that's the direct port behind your own https proxy, with direct access turned on, since a home-screen app can't use the ingress address.
2. **On an iPhone or iPad, add it to the Home Screen** (Safari → Share → *Add to Home Screen*) and open it from there: iOS only offers notifications to home-screen apps. Android and desktop browsers can sign up straight from the browser.
3. Sign in, open **Settings → Account → Push notifications**, tick the push channels this device should get, and tap **Turn on notifications** (and allow them when asked). **Send a test** checks it works.

Each device belongs to the account signed in on it. A viewer's devices only get alerts about monitors the viewer can see, with the downstream count trimmed to those. Tapping a notification opens that monitor in Flows. A monitor's "back up" replaces its "down" notification instead of stacking up. Signing out on a device stops its notifications; so does deleting the account, or turning it off. The account page also lists your other devices (when each last got one, and why the last one failed, if it did) to remove ones you no longer have. The channel's line under **Channels** says how many devices signed up to it, and its **Send test** goes to all of them.

The notifications go through the phone's own push service (Apple's for iPhones, Google's for Chrome and Android, Mozilla's for Firefox), encrypted so that only the device can read them.

**Upgrading from 0.10 or earlier**, where each monitor had channel checkboxes, turns those choices into rules so the same alerts keep going to the same places. A channel every monitor used gets a rule for all monitors. A channel only some monitors used gets a tag on those monitors, named like *Alerts: Email*, and a rule for that tag. Tidy them up as you like.

## Monitor types

| Type | Checks |
|---|---|
| HTTP(S) | Status code in the accepted list (default `200-299`), optionally a keyword in the body. Follows redirects. Also reads the site's certificate and when its domain expires (see [Certificate and domain expiry](#certificate-and-domain-expiry)). |
| TCP port | A TCP connection opens. |
| Ping | ICMP echo reply. |
| DNS | A record resolves (optionally against a specific resolver / expected value). SRV records read as `target:port`. |
| Home Assistant | An entity isn't `unavailable`/`unknown`, or matches the expected state(s). With no entity, Home Assistant itself: up while its API answers (Flows draws it as Home Assistant's mark; it supplies its entities, see [Sources](#sources)). Offered once a Home Assistant is connected (see [Sources](#sources)), as Zabbix monitors are once a Zabbix server is. |
| Minecraft | A Java Edition server answers a status request (the one the multiplayer server list uses). Enter the address you'd type into the game: its `_minecraft._tcp` SRV record is followed, or set a port to skip that. Shows players online and the version. Bedrock isn't supported. |
| SNMP | A device answers an SNMP request for its system information (v1 or v2c, with its read-only community; v3 isn't supported yet). Every check also collects what it advertises, shown on the monitor's page and in its details panel in Flows: name, description, location, contact and uptime; every interface with its status, speed, traffic in and out (worked out between checks) and errors; CPU, memory and disks where the device reports them (servers and NAS boxes usually do, switches often don't; click one on the page for its history); and any extra values you list as `Label = OID`. **All data** (on the monitor's page, under **Values**) reads everything the device reports, searchable and named from MIBs (see [SNMP MIBs](#snmp-mibs)), so values read as *up*, *41.5 degrees C* or *00:1a:2b:3c:4d:05* instead of bare numbers; **+ Page** adds a value to the monitor's page and **+ Card** to its card in Flows. **Customize** hides what you don't need from the page and picks up to two values for its card in Flows, e.g. *CPU 13% · Mem 18%* (by default the card shows the device name and how many links are up). Only whether it answers decides up or down for now. |
| Zabbix | A host your Zabbix server already monitors: Zabbix keeps checking it, and Upstream Kuma reads what Zabbix found. See [Zabbix](#zabbix). |
| Push | Something calls `/api/push/<token>` at least once per interval. Add `?status=down&msg=…` to report a failure, `&ping=123` to record a time. |

Names are looked up through the system's DNS (under Home Assistant, its DNS plugin). If a lookup fails, the IPv4 and IPv6 addresses are asked for separately and whichever answers is used, because some DNS servers answer a missing IPv6 address with an error that would otherwise sink the IPv4 one too (`ENOTFOUND` while the site is up); the log names the host when that happens.
| Group | Nothing; it's a folder. |

### Certificate and domain expiry

Every HTTP(S) check also reads, for the monitor's page (**Certificate & domain**) and its details panel in Flows:

- **The TLS certificate** of an `https://` address (or the first `https://` one it's redirected to): when it expires and how many days are left, who issued it, the names it covers and when it was issued. It's read with every check that gets an answer, so a renewal shows within a check. A certificate that has already expired fails the check (unless the monitor ignores certificate errors).
- **The domain's registration**: when the domain the address is under expires and with which registrar. It's asked of the domain's registry over RDAP (the registries' own service, found through IANA's list), or whois for the few registries without it, at most twice a day per domain however many monitors share it. Only the registered domain is asked about (`example.co.uk` for `shop.example.co.uk`), never the full address. Addresses (`192.168.1.20`) and private names (`.local`, `.lan`, `.home.arpa`, `.internal`…) are never looked up. Some registries don't publish expiry dates (`.de`, for one); the page says so.

Neither changes whether the monitor is up. To be told before something expires, add the ready-made **Certificate expiring** (fewer than 14 days left) or **Domain expiring** (fewer than 30) problem definition in Settings → Problem definitions, and change the days or the tags as you like; a notification rule then sends it like any other problem.

### SNMP MIBs

SNMP itself only sends numbers: an OID and a value. What an OID is called, its units, and what a number like `2` means (*down*) come from MIB files. About 70 standard MIBs are built in: interfaces, IP, TCP/UDP, host resources (CPU, memory, disks, processes), bridges and VLANs, LLDP neighbours, entity (hardware and sensors), PoE, UPS, printers, and net-snmp's own. So anything standard has a name.

A device's own values (under `1.3.6.1.4.1.<vendor>`) need the maker's MIB. When **All data** finds values it can't name, it lists where they are, with links to look them up on [oidref.com](https://oidref.com) (which shows the MIB that defines them, with downloads) and [Observium's MIB browser](https://mibs.observium.org). Download the MIB from the maker or the lookup site and add it with **Add MIB files…** (there, or under **Settings → MIB library**). It applies to every SNMP monitor.

A vendor MIB usually imports others from the same vendor (often `<VENDOR>-SMI` or `<VENDOR>-TC`). The library says what is still needed, e.g. *Needs CISCO-SMI*; add those too. Uploading a MIB with the same name as a built-in one replaces it. Lookups only happen when you click a link; the add-on never sends anything to these sites itself.

## Sources

**Settings → Sources** lists where monitoring comes from, each with its mark:

- **Local**, always first: this Upstream Kuma, checking monitors itself (HTTP, ping, TCP, DNS, SNMP, Minecraft, push).
- **Home Assistant** instances (any number), for Home Assistant monitors and the **Home Assistant** notification channel. As an add-on, the one it runs in is always there, through the Supervisor; run on its own, `HA_URL` and `HA_TOKEN` make one. **+ Add source → Home Assistant** connects another (a cabin, a second house): a name, its address and a long-lived access token (its profile → **Security** → **Long-lived access tokens**). It's tried before it's saved, and the token never leaves Upstream Kuma. A monitor or channel that doesn't name one uses the first (marked *First* when there are several). **Test** shows which version answers.
- **Zabbix servers** (any number). See below.

Every source but Local can be edited and **Disconnect**ed (not while monitors read from it; Upstream Kuma forgets its address and token, the source itself isn't touched). The add-on's own Home Assistant and `HA_URL`'s are fixed.

**Adding monitors from a source.** Under the list, **Add Home Assistant entities** / **Add Zabbix hosts** (pick the source at the top right) lists what the source has: search, filter (by domain or host group), tick what you want and choose where they go: the top level, or under what they depend on. You can move them anywhere afterwards.

**A source supplies its monitors.** Every source has a monitor for itself (made when you first add from it, if there isn't one), drawn in Flows as its mark. It isn't the parent of what it supplies: it can have its own place in the hierarchy (the switch the Zabbix server hangs off), and its hosts or entities sit wherever they belong. When the source is down, what it supplies can't be read: those monitors show as **Source down** (grey, *Source down: Zabbix*), aren't alerted on one by one, and are listed in the source's own alert. Unlike a down monitor, they don't block anything: a check you put under a Zabbix host is still checked, because Zabbix being down says nothing about the host. When the source is back, they're read again straight away (a host that was already down before stays down without a second alert). Supplied monitors carry the source's mark on their card's icon (it warbles while you point at the card or trace it), and their details and page say *Supplied by … source*; the source's details and page list what it **Supplies**, above what it depends on and feeds. A source can't also be the parent of what it supplies.

### Home Assistant's host

The monitor for a Home Assistant instance itself (a Home Assistant monitor with no entity) also shows the machine Home Assistant runs on, read with each check:

- **CPU, memory, disks and uptime** come from Home Assistant's **System Monitor** integration (*Settings → Devices & services → Add integration → System Monitor*). Upstream Kuma reads its *Processor use*, *Memory usage*, *Disk usage* (each mount) and *Uptime* sensors (*Last boot* in some Home Assistant versions; either will do) like any entity, so any token will do. System Monitor leaves most of its sensors disabled until you enable them: when one of these four is missing, the page says which, e.g. *Enable Uptime (sensor.system_monitor_uptime) or Last boot (sensor.system_monitor_last_boot) in the System Monitor integration*. Every other System Monitor sensor you enable (swap, load, processor temperature, network throughput…) is shown too.
- **Updates** come from Home Assistant's update entities: whether a Core, OS or Supervisor update is out, and which version.
- **Version, installation type, OS, board, architecture, database** and the Supervisor's health come from Home Assistant's System health, and on Home Assistant OS and Supervised installs the **hostname**, **kernel** and **Core's own CPU and memory** from the Supervisor, as far as Home Assistant tells the token (some of it only to an administrator). What it won't say is simply left out.

Its page gets a **Host** card (those facts, available updates, and what to enable) and a **Resources** card (CPU, memory, each disk, and Core CPU and memory when they're known; click one for its history, kept like an SNMP device's), with the rest of System Monitor's sensors under it. The details panel in Flows shows CPU, memory, disks, uptime and updates, and its card in Flows reads *Home Assistant 2026.11.3 · Home · CPU 12% · Memory 44%*. On its **Readings** card, CPU, memory, disks and uptime take thresholds like any device's, every other System Monitor sensor is a reading (*Processor temperature at least 75 °C*), and so is every fact (*Core update*, *Healthy*, *Version*): a problem definition *Core update is none of no* opens when an update is out. None of this changes whether it's up, which is still its API answering. Its System Monitor sensors are looked up among all its entities every ten minutes (two while one is missing), and in between each check reads only those.

### Zabbix

If Zabbix already monitors your hosts, Upstream Kuma can show them without checking anything itself: Zabbix keeps doing the monitoring (and keeps its templates, triggers and integrations), and Upstream Kuma reads what Zabbix found through its API, places the hosts in your hierarchy, and sends one alert for the root cause.

**Connecting.** In Zabbix, make an API token (**User settings → API tokens → Create API token**) for a user that can read the hosts you want; read-only access is enough. Then in **Settings → Sources**, **+ Add source → Zabbix server**: a name, the address the Zabbix frontend opens at (e.g. `https://zabbix.example.com/`, or the full `…/api_jsonrpc.php`), and the token. It's tried before it's saved, and **Test connection** says which Zabbix version answered and how many hosts the token sees. Tick *Ignore certificate errors* for a self-signed certificate. The token never leaves Upstream Kuma (not even to the page; leave the field blank to keep it). Zabbix 6.0 and later are supported (tested with 7.0 and 8.0); several servers can be added.

**When a host is down** is the server's rule, for all its hosts: **Edit** on the server in Settings → Sources, under *A host is down*. Any one of these is enough:

- **while it has an open problem tagged** `scope:availability` (on by default). Zabbix's own templates put that tag on the triggers that mean a host is gone, such as *Unavailable by ICMP ping*, *Zabbix agent is not available* and *No SNMP data collection*, so this works whichever way Zabbix checks the host. Give another tag if your triggers use one; a tag name alone (`scope`) matches any value. Some templates put the same tag on problems that don't mean the host is gone (an interface's errors or link), so if that's too broad, untick it and name the problems instead:
- **while it has an open problem named** one of a list (off by default), one name per line as Zabbix shows it on the host's page: *Unavailable by ICMP ping*, *Zabbix agent is not available*. Not case-sensitive, and `*` stands for anything (*Interface \*: Link down*).
- **when Zabbix can't reach its interfaces** (on by default): its passive agent, SNMP, IPMI or JMX interfaces stop answering. Hosts Zabbix only checks with an active agent or by ping have no such interface, show *Unknown* in the host list, and never count this way; the tag above covers them.
- **while it has an open problem of** a severity you pick (off by default).

Problems Zabbix suppresses (maintenance) never count, and every problem shows on its host's page either way. The rule is shown on the server's row, on each host's page and in its settings. (0.27 set this per host when adding them; 0.28 takes each server's rule from what most of its hosts had, plus the tag.)

**Adding hosts.** **Add Zabbix hosts** lists every host the token sees, with its host groups, address and whether Zabbix can reach it. Search, pick a host group, tick the ones you want (the box in the header ticks every host shown) and choose:

- **Put them under**: the top level, or any monitor. The Zabbix server's own monitor (made now if there isn't one) supplies them rather than being their parent, so if Zabbix goes down they show as *Source down* and its alert lists them (see [Sources](#sources)). That monitor's automatic icon is Zabbix's mark (the red blob with its Z), and in Flows it's drawn as that blob, the size of the source and warbling like it, outlined only while you point at it or trace it, and its name on hover, like a group's. When it's down (Zabbix's API stops answering) it turns grey and stops warbling. Pick another icon for it and it's an ordinary card.
- **Tag them with their host groups**: a tag per host group (made if needed).
- **Read every**: how often Upstream Kuma asks Zabbix (60 seconds by default). Checks that come due together share one set of API calls, so hundreds of hosts cost a handful of requests.

Each host becomes a monitor like any other: move it, give it parents and dependents, tag it, pause it. Hosts already added are marked (and hidden unless you untick *Hide hosts already added*). A single host can also be added with **+ Add** (type *Zabbix*): start typing its host name and pick it. Leaving the host blank makes a monitor for the Zabbix server itself, up while its API answers and accepts the token.

**What you see.** A Zabbix host's card in Flows shows its CPU and memory, or its open problems (*1 problem: High CPU utilization*), or why it's down (*Zabbix can't reach it: …*). Its details panel and page show the host (host name, groups, Zabbix tags, each interface and whether it answers), **Problems in Zabbix** (every open problem with its Zabbix severity, how long it's been open, and whether it's acknowledged or suppressed), and **Resources** (CPU, memory, each disk, uptime and ping, from the item keys Zabbix's own templates use; click CPU, memory or a disk for its history). **Open in Zabbix** links to the host's problems there. **All data** (under **Values** on its page) lists every item Zabbix collects for the host with its latest value (named through its value map, in its units), grouped by component and searchable; click a number to see its history over the last hour, day, week or month (Zabbix's hourly trends for the longer ones). **+ Page** on an item shows it on the host's page under **Values** (click again, or **Remove** there, to take it off); items a problem definition reads show there too, marked with the definition. Only the newest values are copied into Upstream Kuma; history is read from Zabbix when you open it.

**Problems on Zabbix data.** Problem definitions read Zabbix hosts as well as SNMP devices: the *CPU busy*, *Disk almost full* and *Memory almost full* readings work on both, and a reading can be any **Zabbix item** by its key (e.g. `service.info[nginx,state]` or `system.cpu.load[all,avg1]`). In a host's **All data**, **+ Problem** on a row (shown when you point at it) turns that item into a reading, exactly as on an SNMP device's *All data*; items with a value map offer its names (*Up*, *Down*) to tick. Since a definition picks monitors by tag, one definition covers every host with the same template.

## Add-on options

| Option | Default | |
|---|---|---|
| `log_level` | `info` | `debug`, `info`, `warning` or `error`. |
| `allow_direct_access` | `false` | Allow the web UI on the add-on's mapped port without going through Home Assistant. There it asks people to sign in with an account (see [Users and sign-in](#users-and-sign-in)). |

### Push monitors and the network port

The UI is served through Home Assistant ingress (sidebar → **Upstream Kuma**), which handles authentication. Push monitors need to be reachable by whatever sends the push, so map a host port under **Network**. With `allow_direct_access: false` (the default), only `/api/push/…` is reachable on that port; with it on, the web UI is too, behind the sign-in page.

## Users and sign-in

Through Home Assistant's sidebar you are always an **admin**: Home Assistant has signed you in already. Accounts are for everyone else, who open Upstream Kuma at its own address: the add-on's port (with `allow_direct_access` on) or a Docker install. Make them under **Settings → Users**.

- **Admins** can do everything.
- **Viewers** see the monitors their **scope** picks, and everything upstream of those, and can't change anything: no adding, editing, pausing, moving, tagging or settings. Their Settings page is just **Account** (their password, and signing out).

A viewer's scope works like the tag filter: pick tags (any or all of them), or write an expression under **Advanced**, such as `Cameras & (North | South)`; or tick **Every monitor** for a read-only view of everything. The monitors with those tags are in scope, and so is everything they depend on, so a viewer can tell when the cause of an outage is further up (the WAN, a core switch) without seeing the rest of your network. Tags decide which monitors a viewer sees; those monitors then decide which tags it can filter by: every tag they carry, upstream ones included (scoped to Cabin, with some of those monitors also tagged Virtual, it can filter by Virtual). It also sees the problems open on those monitors and the alerts about them, with the lists of downstream monitors cut to the ones it can see. A new account's scope is empty, so it sees nothing until you pick something; a scope whose tags were deleted, or whose expression no longer works, also shows nothing rather than everything.

Changing someone's password, role or turning their account off signs them out everywhere. There must always be an admin who can sign in (except under Home Assistant, where the sidebar always gets you in).

### Single sign-on (OpenID Connect)

Under **Settings → Users → Single sign-on**, connect a provider such as Authentik, Authelia, Keycloak or Microsoft Entra (Google has a card of its own, below):

1. At the provider, make an OpenID Connect client (confidential, authorization code flow) with the **redirect URI** shown on the page. Under Home Assistant, fill in the **Public URL** first (the address people open Upstream Kuma at), since the sidebar's address is Home Assistant's.
2. Enter the **issuer URL** (its discovery document is at `<issuer>/.well-known/openid-configuration`), the client ID and secret, and a label for the button, and turn it on. Saving checks that the provider answers.

The sign-in page then has a **Sign in with …** button. Someone signing in that way gets the account linked to their identity, or the one with their (verified) email address as its email or its username, which is linked from then on. Anyone else is turned away, unless **Create an account on first sign-in** is on: then they get a viewer account that sees nothing until you give it a scope. With an **admin group**, members of that group (in the provider's `groups` claim, or another you name) are admins and everyone else a viewer, set at every sign-in. Once single sign-on or Google is on, turn off **Allow password sign-in for everyone** (in the **Passwords** card) to make everyone use it; admins can still use a password, in case the provider is down.

When a sign-in finds no account, or the account is turned off, the sign-in page says only that no account goes with that sign-in: never which accounts exist or which address it tried, since anyone can reach that page and the message travels in the address bar (and so into proxy logs). The reason is in the add-on's log.

Once an identity is linked to an account, the link wins over the email address. Under **Signs in with**, the Users page shows the identity each account is linked to (its email address, or its username, as the provider gave it at the last sign-in); if one is linked to the wrong account, **Unlink** it in that account's editor and the next sign-in matches by email again. The add-on's log has a line for every SSO sign-in: who the provider said it was, which account that became, and whether by an existing link, by email, or as a new account.

**From a home-screen app**, the sign-in opens in a window of its own (on an iPhone, the browser view iOS shows for other sites) while the app waits; once you're in, the app signs you in and that window can be closed. On an iPhone that window keeps its own cookies, so it first asks you to confirm, showing a 4-digit code the app shows too: only continue if you started the sign-in from the app yourself. A link from someone else that opens this page would otherwise sign *their* app in as you.

### Sign in with Google

Under **Settings → Users → Sign in with Google**:

1. In the [Google Cloud console](https://console.cloud.google.com/), under **Google Auth Platform → Clients**, create an OAuth client of type **Web application**, with the **redirect URI** shown on the card. Google only takes `https://` addresses (or `http://localhost`), so open Upstream Kuma at its https address, or set that as the public address in **Settings → General** (under Home Assistant you must). If the consent screen is new, set its audience to **External** so personal Gmail accounts can use it.
2. Copy the client ID and secret into the card and turn it on.

The sign-in page then has a **Sign in with Google** button, next to your other single sign-on if you have one. Nobody gets an account just by having a Google account; a Google sign-in uses:

- the account already linked to that Google account, else
- the account whose email address (or username) is the Google account's address, **only for Gmail addresses and Google Workspace domains**, linked from then on. Google owns those addresses, so it can vouch for them.

A Google account can also be made with any other address (say you@outlook.com). Google checked that address once, but doesn't own it, and advises against trusting it to identify someone, so it never finds an account by itself. Its owner links it instead: signed in another way (a password, or your other single sign-on), open **Settings → Account → Linked sign-ins** and choose **Link Google**. That works for any Google account, and also links one whose address isn't on the account. (Linking happens in a browser, not the home-screen app.) A Google link is separate from the other single sign-on's, so an account can have both; **Unlink** is on the account page (when you have another way in) and in the account's editor on the Users page.

The provider may sign in whoever is already signed in there without asking, which makes switching between two accounts awkward. **Ask which account every time** makes it show its account picker instead (`prompt=select_account`, which Microsoft Entra and Google support). For Google it's on by default (**Show Google's account picker every time**).

## Import and export (CSV)

**Settings → Import & export** exports every monitor to a CSV file and imports monitors from one. Use it to move to a new install, to edit many monitors at once in a spreadsheet, or to set up a batch of monitors from the blank template or the example file.

- Exports and imports use the same columns, so an export imports as it is. The hierarchy, settings, tags and icons come along. Notification channels and rules don't (channels hold secrets): set them up on the new install. Rules pick monitors by tag, so they work again once they exist.
- When a name already exists, you choose: add a second monitor, update the existing one, or skip the row.
- Choosing a file only checks it and shows what would change. Nothing is saved until you press **Import**, and a file with any error imports nothing.

That page has a column reference. The [full guide](https://github.com/big-barlowe/upstream-kuma/blob/main/docs/csv.md) covers every column and value, with examples.

## Actions (undo)

**Actions** (in the header; on a phone, at the end of Settings' tabs; admins only) lists the changes made in the last 30 days, newest first, with who made them. Click one to see what it changed. **Undo** shows what it will change before doing it:

- Settings go back to what they were, tags it added come off (monitors that had the tag before keep it), tags it removed go back on, moved monitors return to their old parents.
- Something it deleted comes back with the same id, so notification rules and links find it again. A deleted monitor's heartbeat history doesn't come back.
- Something it created is deleted, unless it was changed since.
- Anything changed again since the action is left alone and listed, so undoing an old action never throws away later work. Undo refuses a move that would now make a loop.

Undoing is an action too, so **Redo** puts it back. Logged are monitors (adding, editing, deleting, pausing, moving, bulk edits, CSV imports), tags, notification channels, rules and problem definitions; accounts, sign-in, MIBs and Settings → General are not.

## Data

Everything is stored in SQLite at `/data/upstream-kuma.db` and is included in Home Assistant backups. Heartbeats older than the retention period (Settings, default 90 days) are pruned every 6 hours.

**History retention** (Settings → General) sets how long heartbeats are kept and how resource history (CPU, memory and disks on SNMP devices and Zabbix hosts) thins as it ages. Resource history is a curve: across, its age (0 to a year); up, how much detail is kept (100% is a value every minute, 50% one every 2 minutes, down to one value per 17 hours). To change it, press **Edit curve**: click the chart to add a point, drag points to shape it, double-click one to remove it (arrow keys move the focused one). While you edit, the saved curve stays drawn dashed, and red shows what it keeps that the new curve would thin or delete. **Cancel** puts the saved curve back. The shaded steps are what's actually kept, since detail halves in whole steps; the last point is when it's deleted. Thinned values are averages that keep their lowest and highest, which the history chart shades. The default keeps every minute for two days, then one value per 4 minutes at a week, per 16 minutes at a month, and deletes it after 90 days.

Below the chart, an estimate adds up how big the database gets once it's full with today's monitors and intervals: heartbeats, and resource history with and without thinning. Thinning runs every hour and as soon as you save a new curve; saving one that keeps less than before asks first, since thinned history can't be brought back.
