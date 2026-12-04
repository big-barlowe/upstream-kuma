# Changelog

## 0.32.2

- **Sites no longer go down with `ENOTFOUND` while they're up.** Some DNS servers and filters answer "no such domain" (or fail) when asked for an IPv6 address a site doesn't have, and the system resolver in the add-on's image then fails the whole lookup, IPv4 address included; with that answer cached, a monitor could stay down for an hour. HTTP(S), TCP, ping, Minecraft and SNMP checks now ask for the IPv4 and IPv6 addresses separately when a lookup fails, and use whichever answers. The log says when that happened (once an hour per name), since it means a DNS server on the way is answering wrongly.

## 0.32.1

- Home Assistant's uptime also comes from System Monitor's **Uptime** sensor (`sensor.system_monitor_uptime`), which is what some Home Assistant versions call *Last boot*; either one will do, and the note about enabling it names both.

## 0.32.0

- **Home Assistant's machine comes from its System Monitor integration**, not from Home Assistant's admin-only hardware status, so the source's token no longer needs to be an administrator's. CPU, memory, every disk and uptime are its *Processor use*, *Memory usage*, *Disk usage* and *Last boot* sensors; when one is missing the page says what to enable (*Enable Last boot (sensor.system_monitor_last_boot) in the System Monitor integration*). Its other sensors you've enabled (swap, load, temperature, network…) show on the page too, and each is a reading for problem definitions.
- Updates come from Home Assistant's update entities. Version, install type, board, Supervisor health and the like are shown when Home Assistant tells the token, and quietly left out when it doesn't.

## 0.31.0

- **Home Assistant reports the machine it runs on.** A Home Assistant instance's own monitor now reads, with each check over Home Assistant's WebSocket API, the machine's CPU and memory (as on its Hardware page; an admin's token is needed), disk, version, installation type, OS, architecture and database, and on Home Assistant OS and Supervised installs the board, hostname, kernel, uptime, Supervisor health, Core's own CPU and memory, and whether Core, OS or Supervisor updates are available.
- Its page has **Host** and **Resources** cards (with history for CPU, memory, disk, Core CPU and Core memory), its details panel in Flows shows CPU, memory, disk, uptime and updates, and its card shows CPU and memory.
- **Problem definitions can read them**: CPU, memory, disk and uptime like any device's, and every fact it reports (*Core update*, *Healthy*…) as a reading of its own, so *an update is available* or *the Supervisor isn't healthy* can be a problem.

## 0.30.0

- **A problem definition can watch anything a monitor measures.** New readings: response time and the check's message on any monitor; an HTTP(S) monitor's status code and response size; a DNS monitor's answer; a Home Assistant entity's state and any of its attributes; a Minecraft server's players and version; uptime and any disk by name on SNMP and Zabbix monitors; an SNMP interface's status, traffic in and out, and utilization. They join SNMP values, Zabbix items, CPU, memory and the fullest disk.
- **Tests on text**: *contains* and *doesn't contain*, beside *is one of* and *is none of* (which now take text too), for things that report a word rather than a number. A number test on something that isn't a number right now counts as can't be read, not OK.
- **A Readings card on every monitor's page** (it replaces Monitored data): everything the monitor measures, its value now, the definitions watching it, and **+ Problem** to make a definition from it right there, with a name, severity and whether it's for only this monitor, the monitors tagged like it or every monitor it can read.
- **Definitions can be for monitors picked by name**, as well as by tag. The tag expression (Advanced) can also name monitor types, as Flows' filter does: `Home & type:snmp`.
- New ready-made definition: **Slow response** (a second or more, three checks in a row).
- Zabbix values in readings and alerts are shown as on the host's page (*1.47*, *15.79%*, *6.2 GiB*, *182 Mbps*, *41d 7h*), not raw (*22.0006 %*), and response times under 10 ms keep a decimal (*0.4 ms*, was *0 ms*).
- **Certificate and domain expiry for HTTP(S) monitors.** Every check also reads the site's TLS certificate (when it expires, the issuer, the names it covers) and when its domain's registration expires (asked of the domain's registry over RDAP, or whois for the few without it, twice a day at most, and only for the registered domain, never the full address). Both show on the monitor's page in a new **Certificate & domain** card and in its details panel in Flows.
- **Problem definitions can watch them**: new readings *Certificate expiry (days left)* and *Domain expiry (days left)*, and two ready-made definitions, **Certificate expiring** (fewer than 14 days left) and **Domain expiring** (fewer than 30).
- A problem definition now watches only the monitors one of its readings fits: a CPU definition with no tags covers SNMP and Zabbix monitors, a certificate one HTTPS monitors.
- **A Zabbix host can be down by its problems' names.** A server's rule (Settings → Sources, **Edit**) has a new choice, *while it has an open problem named*, with a list of names, one per line: *Unavailable by ICMP ping*, say. Names are matched whole and not case-sensitive, and `*` stands for anything (*Interface \*: Link down*). Use it with the `scope:availability` tag, or untick the tag to go by these names alone: some templates tag interface problems `scope:availability` too, which made hosts with a flapping port count as down.

## 0.29.0

- **A source supplies its monitors instead of being their parent.** A Zabbix host is read through its Zabbix server, and a Home Assistant entity through its instance, but what you put under the host depends on the host, not on Zabbix. So the source's monitor is no longer above them: when it's down, what it supplies shows as **Source down** (grey, listed in the source's alert, no alert of its own) and blocks nothing, so the checks under a Zabbix host keep running. When the source is back they're read again at once, and a host that was already down doesn't alert a second time.
- **Your hosts and entities come out from under their source** on the first start: imports used to put them there. It's one entry in the Actions log, so it can be undone. Imports now put them at the top level or under the monitor you pick, and still make the source's own monitor if it's missing. A source can't be made the parent of what it supplies (a CSV that says so is imported without it, with a warning).
- **The source's mark on what it supplies**: a small Zabbix or Home Assistant blob on the card's icon in Flows (warbling while you point at the card or trace it), *Supplied by … source* in the details panel and on the monitor's page, and on the source's own, the list of what it **Supplies**, above what it depends on and feeds.
- Problem definitions no longer count a Zabbix server's own monitor as a host they can read.

## 0.28.0

- **When a Zabbix host is down is now its server's rule**, set once for all its hosts with **Edit** on the server in Settings → Sources, and shown on the server's row, on each host's page and in its settings. (It used to be chosen per host when adding them, and couldn't be seen or changed afterwards.)
- **Down while it has a problem tagged `scope:availability`** (new, on by default). Zabbix's own templates put that tag on the triggers that mean a host is gone, such as *Unavailable by ICMP ping* and *Zabbix agent is not available*, so a host Zabbix checks by ping or with an active agent now goes down too. Before, only hosts with a passive interface Zabbix couldn't reach did; the others showed *Unknown* and stayed up. Another tag can be given, or none.
- *When Zabbix can't reach its interfaces* and *while it has a problem of* a severity stay as the rule's other two choices. Updating takes each server's rule from what most of its hosts had, plus the tag.
- **Problem definitions have their own page**, Settings → Problem definitions, above Notifications (which keeps rules and channels). **+ Problem** on a value, the monitor page's *Problem definitions* link and old links go there.
- **New problem definition → Custom** (was *Blank SNMP value*): an empty definition that reads whatever you choose, an SNMP value, a Zabbix item, CPU, memory or the fullest disk. With only Zabbix monitors to read, it starts with a Zabbix item. Value definitions are labelled *Value check* (was *SNMP value*).
- **Values a problem definition reads show on the monitor's page**, under **Values** beside the ones added with **+ Page**, with the definition's name and whether its problem is open: an SNMP value by its OID, a Zabbix item by its key.
- **+ Page for Zabbix items.** In a Zabbix host's *All data* (what was its Items page), **+ Page** shows an item on the host's page under **Values** (and **Remove** there takes it off), as SNMP values already could.
- **All data is on the Values card.** A monitor's page always has a **Values** card, for SNMP devices and Zabbix hosts alike, with **All data** in its corner (a Zabbix host's shows how many items it has); it used to be on the Device card (SNMP) and called *Items* on the host card (Zabbix).
- **Resource history.** CPU, memory and each disk on a monitor's **Resources** card (SNMP devices and Zabbix hosts) are now kept over time, once a minute, thinning with age (see History retention below). Click one to drop a chart down under the card: % used, zoomable and movable like the response time chart, with 1h/24h/7d/30d, the lowest and highest of each stretch shaded when zoomed out. History starts with this version.
- **History retention** (Settings → General): how long heartbeats are kept, and a curve you shape (with **Edit curve**, the saved one shown dashed and what you'd lose in red) for how resource history thins with age (every minute for the newest, then coarser averages that keep their lowest and highest, then deleted), with an estimate of the database's size once it's full for your monitors. The default keeps two days in full and ends at 90 days, about 2 MB per monitor instead of 17.
- **CSV**: `zabbix_items` lists a Zabbix host's pinned items. `zabbix_availability` and `zabbix_severity` are gone (a 0.27 file's are ignored with a warning).

## 0.27.1

- **Fixed: Settings → Sources repeated a source's kind after its name** when the name was the kind itself ("Zabbix  Zabbix", "Home Assistant  Home Assistant", the names the forms suggest). The kind now shows only when the name doesn't already say it.

## 0.27.0

- **Zabbix.** Show hosts your Zabbix server already monitors, without moving their monitoring: Zabbix keeps checking them (with its templates, triggers and integrations), and Upstream Kuma reads what it found through the Zabbix API, places them in your hierarchy and alerts once for the root cause. Add the server in **Settings → Sources** (its address and an API token; the token stays on the server), then tick hosts in **Add Zabbix hosts** (search, filter by host group) to add them as monitors, under a monitor for the Zabbix server itself by default (so a Zabbix outage blocks them instead of alerting for each), optionally tagged with their host groups. The Zabbix server's monitor wears Zabbix's mark (its red blob with the Z) in the list and on its page, and in Flows it's that blob at the source's size, warbling like it, with its hosts flowing out of it. Like the source it's outlined only when you point at it or trace it; when Zabbix stops answering it turns grey and still, and its hosts are blocked with their streams dry. From then on they're ordinary monitors: move them, give them parents and dependents, tag them. Zabbix 6.0 and later (tested with 7.0 and 8.0).
- **When a Zabbix host is down** is up to you, per monitor: when Zabbix can't reach it (its interfaces stop answering), and/or while it has an open problem of a chosen severity (by default only reachability counts). Suppressed problems (maintenance) don't count. Checks that come due together share one set of API calls, so many hosts cost a few requests.
- **Zabbix data on the page.** A Zabbix host's card shows its CPU and memory, its open problems or why it's down; its details and page show the host (groups, Zabbix tags, each interface), **Problems in Zabbix** with Zabbix's severities, **Resources** (CPU, memory, disks, uptime, ping) and a link to it in Zabbix. **Items** lists every item with its latest value, grouped by component and searchable, and a number opens a chart of its history (from Zabbix, up to 30 days).
- **Settings → Sources**: where monitoring comes from, each with its mark. **Local** (this Upstream Kuma, checking monitors itself) is always first; **+ Add source** connects a Home Assistant or a Zabbix server, any number of each, and **Disconnect** forgets one.
- **More than one Home Assistant.** Besides the one the add-on runs in (or `HA_URL`'s), connect others from the page: a name, the address and a long-lived access token, tried before they're saved, the token kept on the server. A Home Assistant monitor or notification channel picks which one it uses. Monitors that can't reach it say why (refused token, refused connection, timeout).
- **Add Home Assistant entities** from Settings → Sources, as Zabbix hosts are added: search, filter by domain, tick, add. They go under a monitor for that Home Assistant itself (a Home Assistant monitor with no entity: up while its API answers), drawn in Flows as Home Assistant's mark, warbling, with its entities flowing out of it; when Home Assistant goes down it turns grey and they're blocked instead of each alerting.
- **Home Assistant and Zabbix monitors are offered once that source is connected**; until then the monitor form leaves them out and says where to connect one. The type is now called **Home Assistant** (it was *HA entity*), and an entity's card in Flows shows its state.
- **Problem definitions read Zabbix items.** A reading can be a Zabbix item by its key, and CPU, memory and fullest-disk readings work on Zabbix hosts too, so *CPU busy* or *Disk almost full* cover SNMP devices and Zabbix hosts alike. **+ Problem** on an item (Items page) makes it a reading, with its value map's names to tick.
- **Fixed: a monitor whose host refused the connection could show an empty reason** (an HTTP monitor whose name has both an IPv4 and an IPv6 address said just “”); it now says “Connection refused (host:port)”, and likewise for resets, timeouts, unreachable and unknown hosts.
- **CSV**: Home Assistant monitors name their instance in `ha_server`, and `entity_id` may be blank (Home Assistant itself). Zabbix monitors export and import with `zabbix_server` (by name), `zabbix_host`, `zabbix_host_id`, `zabbix_availability` and `zabbix_severity`.

## 0.26.0

- **Actions: see what changed, and undo it.** A new **Actions** page (in the header; on a phone, at the end of Settings' tabs) lists every change made in the last 30 days, newest first: when, what (“Tagged 98 monitors with Home”, “Moved 5 monitors under Core switch”, “Changed check interval on 12 monitors”, “Deleted Router”…) and who. Click one to see exactly what it changed; the same change on many monitors is shown once, with their names. Monitors show as boxes with their status dot and tags as their coloured pills, as everywhere else, both in the list (“Tagged 4 monitors with ORANGE”, the tag as a pill) and in what an action changed (there the boxes link to the monitors); something deleted since has a dashed outline.
- **Undo** (beside each action) first shows what it will change, then puts it back: tags it added come off (and only those: monitors that had the tag already keep it), settings return to what they were, moved monitors return to their parents, deleted monitors, tags, channels, rules and problem definitions come back under the same id (so rules and links still point to them; a monitor's history doesn't come back). Anything changed again since is left alone and listed, so undoing an old action never throws away later work. An undo is an action too: **Redo** puts it back.
- Logged: adding, editing, deleting, pausing, resuming and moving monitors, bulk edits, tags (creating, renaming, deleting, ordering, adding to and removing from monitors), CSV imports, notification channels, rules and problem definitions. Not logged: accounts, sign-in settings, MIBs and Settings → General. Channel settings (passwords, tokens) never show in the log.
- **Fixed: the selection box's Edit settings…, Pause, Resume and Check now did nothing** (in 0.25.0 their code was missing from the page). A setting ticked while it shows “Mixed” must now be given a value before saving, rather than blanking it on every monitor.
- **Fixed: on a monitor's page, clicking another monitor in the list often went back to Flows** instead of opening that monitor's page (the list kept the links it was drawn with, so it depended on what had last redrawn it). And going back to Flows highlights the right monitor in the list at once, not a few seconds later.
- **Resizing the monitor list is smooth with many monitors.** With 1,000 monitors (over 3,000 rows, since a monitor shows under each of its parents) dragging the list's edge managed about 5 frames a second; it now keeps up. The list lays out only the rows on screen, its width no longer restyles the whole page, how many heartbeats fit is measured once rather than at every step, and Flows re-fits once the resize pauses instead of at every step.
- **The list's heartbeats shrink smoothly as the list narrows**: first the uptime % slides in behind the bar and fades out (and back out, fading in, as the list widens), then the bar narrows with the list (its beats get thinner, then the oldest drop one at a time) instead of jumping between three sizes, and finally it becomes the status dot. The dot now always stays at the right edge: names give way with an ellipsis (the full name is in the tooltip) rather than pushing it out of view, so the list no longer scrolls sideways. The heartbeats (or dot) keep the same 10px from a row's tags as from the scrollbar.
- **Fixed: opening or closing a monitor's details in Flows flashed stray outlines on the map** (stretched ripples, and empty cards at the edge) for a moment, after the map had been moved.
- **Flows' Select and pop-out buttons** are always in the card's top right corner, side by side (they used to sit after the legend, and moved to a second line with it when the header wrapped, e.g. while tracing a monitor). Both are the same height, and the pop-out arrows (here and above the monitor list) are centred in their button; they sat 2px to the right.

## 0.25.0

- **Change many monitors at once.** Once you select a monitor in the list (shift-click), the box above the list offers **Select all** (every monitor the list shows, after a tag filter or a search) and, under it, actions for the selection: **Tags** (the same menu, showing which tags all or some of them have), **pause** or **resume**, **check now**, **Edit settings…** and **Move…**. Edit settings sets check interval, retries, retry interval, timeout, reminders, how several parents block, and paused or running on all of them at once; when they're all the same type, that type's settings too (an SNMP community, an HTTP keyword…). Only the settings you tick or change are saved; “Mixed” shows where they differ now.
- **Add a tag right where it's shown.** A **+** after a monitor's tags, on its page and in Flows' details, opens a small menu of every tag beside it: tick one to add it, untick to remove it, or make a new one. A click anywhere else (or Escape) closes it.
- **How long it's been that way.** Next to a monitor's status, in Flows' details and on its page: “Up for 39d 6h”, “Down for 3h”, “Paused for 1d 3h” (the exact time is in its tooltip). It counts from the monitor's last change of status, and survives restarts. Monitors paused before this version show no duration until they're paused again.
- **Pausing is an event.** Pausing a monitor (from anywhere: its page, Flows, the list's selection, its settings, a CSV import) adds a **Paused by** *who* entry to Recent events and its own events (the account, or your Home Assistant user through the add-on's panel), and the first check after resuming is always listed too. Heartbeat bars, charts and uptime ignore it, and a monitor that was down when paused doesn't alert again when resumed.
- **Filter by status.** The counts above Flows (Up, Down, Blocked upstream, Pending, Paused) are filters: click one to show only those monitors, click it again (or the filter's ×) to show all. One at a time, combined with any tag filter, and it narrows the monitor list and Recent events too (the list says “Only down”). On a phone, the counts at the top do the same.
- **Zoom the response chart.** On a monitor's page, ctrl/⌘ + scroll (or a trackpad pinch) zooms the response-time chart in and out around the pointer, as in Flows, and dragging moves it back and forth in time (from 10 minutes up to the 90 days kept). **1h**, **24h**, **7d** and **30d** jump to the last hour, day, week or month, and stay lit while that's what the chart shows; it follows new checks whenever it reaches now. The time labels sit on round times (every 5 minutes, hour, 6 hours, midnight, Monday, the 1st) and move with the line; zooming in fades in the next finer ones between them, zooming out fades them away. Faint vertical lines rise from the labels, and a stretch with no checks shows as empty axes rather than a message.
- **Flows**: a card's name and status line are cut to fit inside the card (an error like `ECONNREFUSED 127.0.0.1:9100` used to run past its edge), and while you hover the card, whatever was cut scrolls past in a loop. The details button on a card is an **i** (it was an expand arrow); a down or warning card's pulsing outline no longer draws over that button or over a group's name label; and in the rings layout nothing is placed where a group's name label shows under its circle.
- **Links to monitors are boxes**, with softly rounded corners instead of pills, so they don't read as tags: in Alerts → Unresolved (new: with the monitor's status dot and icon), a monitor page's Hierarchy, and Flows' details (Depends on, Feeds).
- **The monitor list's uptime** shows tenths (99.6%, never rounded up to 100%) in a column of fixed width, so every row's heartbeats line up; the exact figure is in the row's tooltip.
- **The status pill at the top right opens Alerts** (“3 down ↗”): what's down and what was sent, one click away.
- **Filter by monitor type.** The advanced filter (Flows and the monitor list) takes `type:snmp`, `type:http`, `type:ping`… alongside tags, e.g. `type:snmp & !Home`, with a button per type you have to insert them. Notification rules, problem definitions and account scopes still take tags only.
- **Recent events follow the tag filter.** With a filter on, Recent events lists the events of the monitors it matches (and says so), not the 15 newest of everything.
- **Pause and resume from Flows' details**, as ⏸ and ▶ buttons beside Check now, with a pencil for its settings.
- **A monitor's page**: **Trace in Flows** is the highlighted button, first in the row; pause/resume, edit (a pencil) and delete (a trash can) are icon buttons.

## 0.24.0

- **Phone notifications look like the Google Chat card.** Pushover, ntfy and Home Assistant phone notifications now show the same things: the status and how many downstream monitors it cut off, the details (target, reason, time…), and the flow (the monitors above, the one at fault, its downstream tree) with coloured dots. A long tree is cut to fit ("… and N more").
- **Tapping one opens the monitor**, as the card's button does, when Upstream Kuma has a public address (Settings → General). Home Assistant notifications also get an **Open in Upstream Kuma** button, and without a public address they open Upstream Kuma's panel in Home Assistant.
- **The Upstream Kuma logo** on Home Assistant phone notifications (beside the alert on an iPhone, as its icon on Android) and on ntfy (Android). Pushover always shows your Pushover application's icon: upload the logo there (see the channel's help).
- Home Assistant phone notifications have the card's header: the headline, with "Upstream Kuma · Alert" under it on an iPhone; on Android they're coloured by status and grouped per monitor.

## 0.23.0

- **Alert and resolved sounds.** Pushover, Home Assistant and ntfy channels can make an alert and its "back up" sound different.
  - **Pushover**: an **Alert sound** and a **Resolved sound**, from Pushover's list or a sound you uploaded.
  - **Home Assistant** (Companion app): sound file names for an iPhone, and **Critical alerts**, which make down alerts and severe problems sound at full volume even when the phone is muted or in a Focus. On Android, alerts and recoveries arrive on channels of their own (**Upstream Kuma alerts**, **Upstream Kuma resolved**), so each can have its own sound in Android's settings, and urgent alerts ring straight away.
  - **ntfy**: a **priority for resolved alerts**, since ntfy picks the sound by priority on the phone. Recoveries are tagged ✅.
  - Web push keeps the device's standard sound: websites can't choose one.

## 0.22.1

- **Alerts reach iPhones.** Apple refused every alert pushed to an iPhone (`BadWebPushTopic`), though tests got through: the header that lets a monitor's "back up" replace an undelivered "down" wasn't in a shape Apple accepts. It now is, and a push service that still refuses it gets the push without one.
- **Send a test says whether it arrived.** The device reports back when the test lands, so if it arrived but no banner showed, the card says so and where the system hides them (on a Mac: System Settings → Notifications → your browser, and Focus).

## 0.22.0

- **Push notifications to phones**, including the iPhone home-screen app (iOS 16.4 or later), Android and desktop browsers. Add a channel of the new type **Web push** and give it rules like any channel; then each phone signs itself up in **Settings → Account → Push notifications**, picking which push channels it wants. Tapping a notification opens the monitor in Flows, and a monitor's "back up" replaces its "down". A viewer's phones only hear about monitors the viewer can see. Needs Upstream Kuma at an https:// address (and, on an iPhone, the app added to the Home Screen).
- A phone that's no longer subscribed is forgotten by itself; signing out on a phone stops its notifications.
- Each Web push channel shows how many devices signed up to it, and its **Send test** goes to all of them.

## 0.21.0

- **Sign in with Google.** A card of its own under **Settings → Users** (an OAuth client from Google Cloud: client ID and secret), and a **Sign in with Google** button on the sign-in page, next to your other single sign-on if you have one. A Google sign-in finds the account linked to it, or else the one whose email address or username is its address, but only for Gmail and Google Workspace addresses, which Google vouches for. Nobody gets an account just by having a Google account.
- **Link a sign-in from your account.** **Settings → Account → Linked sign-ins** links your Google account (or your single sign-on identity) while you're signed in, for Google accounts made with another address (say you@outlook.com) and anyone whose address isn't on their account. An account can have both a Google link and a single sign-on link; each can be unlinked there or by an admin.
- **The sign-in page no longer says anything about accounts.** A sign-in that finds no account, or a turned-off one, gets the same message, without the address it tried: before, it named the address and told apart an account that didn't exist from one that was turned off, to anyone who could reach the page (and the message went into proxy logs with the address). The add-on's log still has the details.
- Single sign-on also finds an account whose username is the email address, not only its email field.
- The sign-in page shows the username and password first, with the single sign-on buttons under them (above them only when passwords are for admins only).
- **Allow password sign-in for everyone** moved to a **Passwords** card of its own, since it applies to Google too.

## 0.20.11

- **The Falls is now called Flows**: in the menu, the heading, the phone's tab bar, **Trace in Flows** on a monitor's page, tooltips, help text and the docs. Nothing else changes, and your saved layout, height and zoom are kept.

## 0.20.10

- **Fixed: single sign-on from the home-screen app ended up in the wrong place.** On an iPhone, the provider's page opened in a separate browser view, and after signing in Upstream Kuma loaded inside that view instead of the app, which stayed signed out. Now the app opens the sign-in in a window of its own and waits, and signs in once you're through. That view on an iPhone has its own cookies, so it asks you to confirm first, showing a 4-digit code the app shows too: a link someone sent you can't sign their app in as you. In a normal browser nothing changes.

## 0.20.9

- **Fixed: opening a monitor's page froze the whole add-on for seconds.** The page's uptime figures (24 hours, 7 and 30 days) added up the history of every monitor, not just that one, and the page asked again every 15 seconds. Saving an edit opens that page, so saves looked like they took 10 seconds or more, and meanwhile nothing else ran: other pages, checks (whose timeouts ran out, so healthy monitors could look down) and alerts. With 407 monitors and two weeks of history at one CPU core, the page's request went from 13 seconds (with every other request waiting) to under 0.1 second.
- The dashboard's 24-hour uptime is now counted as checks come in, instead of being read from the whole history every 30 seconds (over half a second each time on that test).
- Old history is deleted in small batches, so the cleanup every 6 hours doesn't hold the add-on up either.

## 0.20.8

- **Big setups no longer bog down when a lot changes at once.** When a monitor high up comes back, everything below it is checked straight away, and at startup everything is. That used to start every check at the same moment: hundreds of pings and every SNMP walk together. On a small host that starved the CPU, so healthy SNMP devices timed out and went down (false alerts), alerts sent at that moment (resolved ones especially) timed out, and the add-on could take the host down with it. Now at most 16 checks run at once (4 SNMP), and the rest wait their turn; a check's timeout starts when it runs. On a 407-monitor test at half a CPU core, bringing the top monitor back went from 47 false alerts and a stalled server to none.
- **Edits and Check now go first.** They overtake routine checks in the queue, as do the re-checks of a parent before a monitor is called down.
- **Fixed: changing a monitor's address back could leave it down for a minute.** If a check with the old address was still running, the edit (or Check now) got that check's result. Now it gets a check of its own.
- Monitors with the same interval no longer all check in the same second: each check is scheduled a few percent early or late, so they spread out.

## 0.20.7

- **Failed alerts are tried again.** If a service doesn't answer (the "operation was aborted due to timeout" some resolved alerts hit), can't be reached, or is busy, the alert is sent again after 5 seconds, 30 seconds and 2 minutes. If it refuses the alert (a wrong URL or token), it isn't. Send test still reports at once.
- **Clearer reasons when a send fails**: "No answer from chat.googleapis.com within 20s (tried 3 times)" or "Couldn't reach chat.googleapis.com: EAI_AGAIN" instead of "The operation was aborted due to timeout" or "fetch failed".
- **The Alerts page shows alerts as they happen**: a new alert appears with its channels marked as sending (…), then delivered (✓) or failed (✗), without reloading the page.

## 0.20.6

- **Fixed: resolved alerts could go missing.**
  - A resolved alert now goes to every channel its down alert went to. Its channels used to be picked again by the rules at recovery, so a rule that matched the down alert through the monitors it listed (a tagged group or monitor downstream) could match nothing then, and the resolved alert went nowhere.
  - A monitor that went down, then was blocked because its parent went down too, never sent its own resolved alert when it came back. It does now.
  - After a restart, "up again after …" counted from the last check, not from when it went down.

## 0.20.5

- **Google Chat alerts are cards.** The status as a coloured line, the details (target, reason, time, value) each with an icon, and the **flow**: the monitors above the one at fault, it, and the tree of everything it took down, in the Falls' colours (a long tree folds). If Chat ever refuses the card, the alert is sent as text instead, so it still arrives. **Send test** shows an example card.
- **A public address** (Settings → General): where people open Upstream Kuma. Google Chat alerts then get an **Open in Upstream Kuma** button that opens the monitor, and the webhook's JSON a `url`. If single sign-on has a public URL, that is used until you set one.
- The webhook's JSON also carries `upstream` (the monitors above) and `facts` (the details one by one).

## 0.20.4

- **New notification channel: Google Chat.** Add a webhook to the space (Apps & integrations → Webhooks) and paste its URL. Alerts arrive as a bold title with the details below.
- **Fixed: a Webhook channel pointed at Google Chat failed** with "Invalid JSON payload received. Unknown name "kind"". Google Chat only takes its own message format, so a webhook to a Google Chat URL now sends that.

## 0.20.3

- **The Users page shows which single sign-on identity each account is linked to** (its email address, or its username, as the provider gave it at the last sign-in), under **Signs in with** and in the account's editor, and Settings → Account says who you signed in as. A link always wins over the email address, so an identity linked to the wrong account was hard to spot; now it shows, and **Unlink** fixes it. Accounts linked before this show their identity after their next sign-in.
- **Every SSO sign-in is logged**: who the provider said it was, which account that became, and how (an existing link, by email, or a new account). Refused and failed sign-ins are logged too.
- **New: Ask which account every time** (Settings → Users → Single sign-on). The provider shows its account picker instead of signing in whoever is already signed in there, so switching between two accounts (an everyday one and an admin one, say) doesn't need a private window. Microsoft Entra and Google support it.

## 0.20.2

- **Viewers can filter by every tag on the monitors they see.** Tags decide which monitors are in a viewer's scope; those monitors then decide which tags the viewer can filter by. A viewer scoped to Cabin whose monitors are also tagged Virtual can filter by Virtual, and tags on the monitors upstream of them (the WAN's ISP tag, say) now show too. Before, a tag that was only on upstream monitors was hidden.

## 0.20.1

- **The sign-in page fits a phone's screen** without scrolling or bouncing (it only scrolls if the form can't fit, e.g. with the keyboard up on a small phone).
- **Fixed: on a phone, streams on the sign-in page could start away from the node.** Each now starts exactly where the node is drawn.

## 0.20.0

- **Accounts and sign-in.** Upstream Kuma run on its own now asks you to sign in. The first time you open it after updating, it asks you to create the admin account: do that straight away, since until then whoever opens it can. Under Home Assistant nothing changes in the sidebar: Home Assistant has signed you in, so you're an admin there. The add-on's direct port (`allow_direct_access`) now shows the sign-in page instead of the app.
- **Viewers.** Under **Settings → Users**, make accounts that are admins (everything) or viewers. A viewer has a **scope**, picked by tag like the filter (tags, any or all, or an expression): it sees those monitors and everything upstream of them, so it can tell when the cause is further up, and only the tags its monitors carry, the problems open on them and the alerts about them. Viewers can't add, edit, pause, move or tag anything, and their Settings page is just **Account**: their password, and signing out.
- **Single sign-on with OpenID Connect** (Authentik, Authelia, Keycloak, Google, Microsoft Entra, …), under Settings → Users. A sign-in finds the account by its linked identity or its email address; optionally it creates a viewer for anyone new, makes members of a group admins, and turns password sign-in off for everyone but admins.
- **The sign-in page** has the warbling node, with streams flowing out of it now and then.
- **`AUTH=off`** (Docker) turns accounts off, for a proxy that signs people in itself.

## 0.19.0

- **Groups are round in the Falls**, showing just their icon, big: a logo fills a light disc, ringed in the group's status colour. Hover a group (or Tab to it) to see its name in a label under it; a traced group keeps its label. Groups usually stand for a place, a site or a building, so they now stand out as the points where things branch. In the tree, a row with a group in it is as tall as the group.
- **Image icons can be resized**, from 50% to 200%: a slider under a monitor's image icon (URL, upload, or its automatic favicon), with a preview of how it sits in a group's circle and on a card. Make a logo fill the circle, or give one with no margin some room. It's in the CSV as `icon_size`.
- **Built-in icons can have a colour**, for monitors and for tags: pick one under the icons, e.g. a yellow bolt for a *UPS* tag. Leave it on the first swatch for the usual light blue.
- **Tags have an order.** **Settings → Tags → Edit order**: drag the tags, or use the arrows. When a monitor has several tags with icons, the one highest in the order gives it its icon (before, the first in alphabetical order did). Existing tags start in alphabetical order; new ones go to the end.
- **The browser tab's icon** is just the node now. The home-screen icon is unchanged.

## 0.18.0

- **Tags and Notifications are now in Settings.** Settings has sections, listed on the left where the monitor list usually is (on a phone, as tabs along the top): General, Notifications, Tags, Import & export and MIB library, so there's room for more as Upstream Kuma grows, and tags and notifications are out of the way of everyday use. The old addresses (`#/tags`, `#/notifications`) still work.
- **Fixed: zooming far out could crash the page on an iPhone.** After zooming in, the diagram was kept as a finely drawn picture; zooming far out brought all of it into view at that detail, which on an iPhone ran out of memory. On phones and tablets, below 50% zoom the diagram is now drawn at the size it's shown rather than drawn full-size and shrunk (so memory stays about the same at any zoom), it's redrawn at the new zoom as soon as you zoom out, and the source's layers are only as big as the source.
- **A phone layout.** On a phone the Falls fills the screen: the up, down, blocked and pending counts are across the top in small boxes like the desktop's, and a menu along the bottom has the monitor list, Alerts (with a badge for unresolved problems), the warbling source in the middle to get back to the Falls, Add (a new monitor) and Settings. A funnel at the top left of the Falls filters by tag. The monitor list, the filter and a monitor's details come up as sheets over the map (swipe the details or the filter down to close them); pinch to zoom and drag to move. A traced monitor's name stays put at the top while the rest of its line scrolls like a news ticker.
- **Add to Home Screen** on an iPhone opens it full screen like an app, around the notch and the home indicator. Use the direct address (`http://<home-assistant-ip>:8099`, with direct access on), since a home-screen app can't sign in through Home Assistant.

## 0.17.3

- **Fixed: the Falls looked pixelated after zooming in** (until you traced a monitor and went back). The diagram is moved as one picture since 0.17.2, and the browser kept that picture at the zoom it was first drawn at. Now it's drawn again, sharp, a moment after you stop zooming.

## 0.17.2

- **The Falls flows at every zoom**, however many monitors are on screen. Before, the water stopped once more than 300 streams were in view.
- **A much lighter Falls, stress-tested to over 4,000 monitors.** On 413 monitors the browser does a third to a half of the work it did; with 2,000 it stays at 60 frames a second, panning and zooming, and with 4,000 close to it. What moves (the water and foam, drawn on the GPU, and the ripples and pulses) is drawn on canvases instead of in the diagram, and the diagram is moved as one picture rather than redrawn on every frame of a pan. Streams and cards out of view aren't drawn at all (cards keep an outline, so you can still Tab to them), and the warbling source is drawn on its own.
- **Fit** and bringing a monitor into view glide with everything in step.
- **The list keeps up**: with hundreds of monitors, the update every few seconds rebuilt every row and froze the page for a moment; now only the rows that changed are touched. Formatting thousands of heartbeat tooltips is faster too, and the list's streams only flow where it's scrolled to.
- Browsers without WebGL2 draw the water on a regular canvas, as before.

## 0.17.1

- **On a monitor's full page, clicking another monitor in the list opens its full page** (as before 0.17.0), instead of jumping to the Falls. Elsewhere, a click still traces it in the Falls with its details open.

## 0.17.0

- **Rings is the default layout** of the Falls (the tree is one click away, top-right). A layout you picked before is kept.
- **Trace from the source.** Click the blue pool at the top (or centre) of the Falls: everything stays, and each monitor gets a little smaller with each step away from the source, just like tracing a monitor. Click it again or use **Show all** to go back.
- **The list's lines are streams now**, drawn like the Falls': a soft bed with flowing water and foam, red dashes below a monitor that's down, grey below one that's paused or blocked.
- **A more compact list.** Less indentation and tighter rows, and the list starts 380px wide so the full heartbeats and uptime fit; a width you dragged it to is kept (double-click the handle for the new default). With room, each monitor shows its last 10 heartbeats and its uptime; drag the list narrower and the heartbeats get shorter (7, then 4 beats, with the uptime in their tooltip) and finally become a status dot, so names keep their room.
- **The valve** (left of the search box) turns the list's hierarchy off: closed, it lists every monitor alphabetically, like search results, and the streams stop. Open it again for the hierarchy. Your choice is remembered.
- **Clicking a monitor in the list traces it in the Falls** with its details panel open, instead of opening its page (**Full details →** in the panel still does). Its row stays highlighted.
- **The details panel's buttons** (*Check now*, *Edit*, *Full details*) sit near the top, under the status, so a monitor with a long *Depends on* or *Feeds* list doesn't push them out of reach.
- **Fixed:** in the rings layout, tracing a monitor that branches straight away (a core router with nothing above it, say) could draw one of its children over the source.
- **Moving monitors in the list needs Edit.** Dragging a monitor's icon or name could still move it onto another monitor outside Edit mode; now only Edit mode moves anything, and **Move…** for selected monitors is there too.

## 0.16.1

- **A filter keeps your trace.** Filtering while you trace a monitor no longer jumps elsewhere when that monitor doesn't match: it stays (faded, with the monitors above it) and shows nothing below it, and the bar says how many monitors downstream match the filter. It drops out once you leave the trace, as it would if you'd filtered the whole view.

## 0.16.0

- **New add-on id, image and repository.** Everything that still said *waterfall* now says *upstream-kuma*: the repository is `github.com/big-barlowe/upstream-kuma`, the add-on's id is `upstream_kuma`, and the Docker image is `ghcr.io/big-barlowe/upstream-kuma`.
- **Home Assistant:** this is a new add-on, so it starts empty. To move your monitors, use **Export all monitors (CSV)** on the old one's Settings page, add the repository again with the new address, install *Upstream Kuma* and import the file there. Notification channels and rules aren't in the CSV, so set those up again. Then uninstall the old add-on.
- **Docker:** change the image in your compose file to `ghcr.io/big-barlowe/upstream-kuma`. Keep the same data folder: the database (`waterfall.db`, now `upstream-kuma.db`) is renamed on first start, so nothing is lost.
- Browser preferences (layout, filters, sizes) start over once, since their keys are renamed.

## 0.15.0

- **BlueHole is now Upstream Kuma.** New name and header (with its streams flowing like the Falls', including the ones running between the letters). The sidebar entry in Home Assistant is now *Upstream Kuma*; the logo and the Falls' source are unchanged.
- Updating keeps everything: the add-on's id, the Docker image (`ghcr.io/big-barlowe/waterfall-alert`) and the repository address are unchanged, so it updates in place.

## 0.14.0

- **Waterfall Alert is now BlueHole.** New name, logo (the add-on icon in Home Assistant and the browser tab icon) and header, with the stream in the header flowing like the streams in the Falls. The sidebar entry in Home Assistant is now *BlueHole*.
- **The Falls' source is the blue hole**: the dot everything flows from is now the BlueHole node, whose rim and water warble like the edge of a pool.
- Updating keeps everything: the add-on's id, the Docker image (`ghcr.io/big-barlowe/waterfall-alert`) and the repository address are unchanged, so it updates in place.

## 0.13.0

- **Pick a value from All data.** Every row of a monitor's *All data* has **+ Problem**: choose the values that mean trouble (named from the MIB, with the value it has now underlined) or a number to compare with, and add it as a reading to a problem definition, or start a new definition from it with the monitor's tags filled in.
- A monitor that a definition **can't read** gets **Pick a value** (on the definition's card and the monitor's *Monitored data*), which opens its *All data* with a banner saying what you're looking for, so an unusual UPS is one click away from being covered.
- A reading can be kept to **devices of one model** (`sysObjectID`) or **certain monitors**, for when makes disagree about what a value means.
- **Wording:** what you set up on the Notifications page is now a **problem definition**; a **problem** is one that's happening (open on a monitor). Buttons, headings and the docs follow.

## 0.12.1

- **Monitored data** on a monitor's page: every problem that reads a value from it, with the reading it answered (and the OID's name), the value now, what opens the problem, and whether it's open, OK or can't be read.

## 0.12.0

- **SNMP value problems.** Besides a monitor going down, a problem can now watch a value on the SNMP monitors with certain tags: **+ Add problem** on the Notifications page. Start from a ready-made one (*UPS on battery*, *UPS battery low*, *UPS on bypass*, *CPU busy*, *Disk almost full*, *Memory almost full*) or a blank one. A problem has several **readings**, since makes report the same thing in different places, and each monitor uses the first one it answers. The UPS ones read the standard UPS-MIB and APC's, Eaton's and CyberPower's own values, so one problem covers a mixed fleet tagged *UPS*. Values are listed by name from the MIB library.
- A problem can **open after N checks in a row**, **list everything downstream in its alert** (without marking any of it down), and send a resolved alert when it clears. Its card shows what it watches, what's open, and which tagged monitors **can't be read**.
- **Severity**: problems are *Info*, *Warning* or *Severe* (Monitor down is always severe). A warning makes the monitor's card pulse yellow in the Falls and marks it in the list; severe pulses red. Rules can alert on *warning or worse* or *any severe problem*, and ntfy, Discord, Pushover and Gotify send severe problems at the same priority as a monitor going down.
- **Unresolved** on the Alerts page: every monitor that's down and every open problem, with its value and how long it's been open, filterable by severity and by tag.
- The webhook payload has a `problem` field, and alert kinds `problem` and `resolved`.

## 0.11.0

- **Notification rules.** Alerts are now set up on the **Notifications** page instead of with checkboxes on every monitor. Each rule reads *Alert* [channels] *when* [problems] *for* [tags], and you pick the tags with the same pills (any/all) and **Advanced** expressions as the tag filter. Rules are listed as a table, one row each, with edit and delete icons at the end of every row; edits only apply when you press **Save**. A rule can also fire when the fault is upstream of its tagged monitors, so a *Critical* rule hears about the switch that took a critical server down.
- **Problems.** What a rule alerts about is now an object of its own. There is one for now, the built-in **Monitor down** (alert, reminders and resolved alert), which you can rename and whose resolved alerts you can turn off.
- **Channels** are listed under the rules, each with how many rules send to it. A new channel can start with a rule that sends it everything. *Default for new monitors* is gone, since rules cover new monitors by their tags.
- The monitor form shows where that monitor's alerts go, and updates as you change its tags. Deleting a tag warns when rules use it.
- **Upgrading keeps your alerts going where they went.** A channel every monitor used becomes a rule for all monitors. A channel only some used gets a tag on those monitors (*Alerts: Email*) and a rule for it.
- CSV: the `notifications` column is gone. Importing an older file with it still works; the column is ignored with a warning.

## 0.10.0

- **SNMP values named from MIBs.** About 70 standard MIBs are built in, so **All data** names everything standard and shows values the way the MIB defines them: *up* instead of `1`, *41.5 degrees C*, *8022576 kB*, MAC addresses, dates, and the names of OID values (*hrStorageRam*). Click a name for its description, MIB, type, units and access.
- **MIB library.** Add your devices' own MIBs under **Settings → MIB library**, or with **Add MIB files…** in **All data**. They apply to every SNMP monitor, and the library says when a MIB needs another one it imports. Values on the Falls card and the monitor's page pick up units and names too.
- **Finding a MIB.** All data lists where the values it can't name are, with links to look them up on oidref.com and Observium's MIB browser.

## 0.9.0

- **SNMP monitors (v1/v2c).** Up when the device answers. Every check also collects what it advertises: system name, description, location, contact and uptime; every interface with status, speed, traffic in and out and errors; CPU, memory and disks where offered; and extra values you list as `Label = OID`. It all shows on the monitor's page, with a summary in its details panel in the Falls. SNMPv3 and alerting on these values are still to come.
- **All SNMP data.** A button on the monitor's page reads everything the device reports, live and searchable, with readable names for common objects. Add any value to the page (**+ Page**) or to the monitor's card in the Falls (**+ Card**).
- **Customize.** Hide device facts, interfaces, resources or whole sections you don't need, and pick up to two values for the Falls card, like *CPU 13% · Mem 18%* or an interface's traffic, the way Minecraft cards show players.
- CSV import and export carry the SNMP settings (`snmp_version`, `community`, `snmp_oids`, `snmp_hide`, `snmp_card`).

## 0.8.1

- **Much more compact rings layout.** Rings now centre on the first monitor that branches out (e.g. the core switch), with the chain above it as a short trunk, instead of on the top-level monitor. Devices are stacked a few rows deep around their switch, and each monitor sits only as far out as it needs to. A network with a core switch, 14 closets and about 200 devices went from roughly 13,000 px square to about 3,200 × 2,300, so it fits on screen when zoomed out.
- **Traced monitors stand out.** While tracing a monitor, everything downstream of it gets a little smaller with each step away (down to 65%). In the rings layout the smaller cards also pack tighter.
- **Smooth with hundreds of monitors.** Streams no longer use a blur filter (their soft bed is the glow), and only what's on screen animates. Zoomed out below 30%, monitors show just their icon and name. On the 200-monitor test network the Falls went from about 11 to 60 frames per second.

## 0.8.0

- **Tag icons.** Give a tag a default icon on the **Tags** page (built-in, emoji, image URL or upload). Monitors with that tag that are left on the *Automatic* icon show it, e.g. a switch icon for everything tagged *Switch*. A monitor's own icon still wins.
- **Advanced tag filter.** **Advanced** next to the tag pills takes a filter like `Switch & (Home | Cabin)` or `Camera & !Retired`, with `&`/and, `|`/or, `!`/not and parentheses. Type it, or click the operator buttons and tags to build it. It checks as you type and shows how many monitors match. **+ Filter** next to the Falls title opens the same filter controls as the list (tag pills, with **Advanced** for an expression), and clicking a filter shown there edits it.
- **Rings layout for the Falls.** The buttons in the diagram's top-right corner switch between the tree and a concentric layout: levels on circles around the source, streams winding outward like rivers. Wide, multi-site setups fit on screen far better. The choice is remembered.
- **Resize the Falls.** Drag the gap between the Falls and **Recent events** to make the diagram taller or shorter; double-click it for automatic again.
- **Include downstream** in the Falls selection bar now starts unticked for every new selection, instead of remembering the last choice.

## 0.7.0

- **Resizable monitor list.** Drag the gap between the list and the page to make it wider or narrower (double-click to reset). The width is remembered.
- The monitor list no longer cuts names short. When it is too narrow, it scrolls sideways. The search box, tag filter and selection stay in place above it while it scrolls.
- **Pop out** the monitor list or the Falls to fill the window, with the new button beside **Edit** and beside **Select**. <kbd>Esc</kbd> puts it back.

## 0.6.1

- Leaving a traced view in the Falls (clicking empty space, <kbd>Esc</kbd> or **Show all**) keeps the monitor you traced where it is, at the same zoom, instead of jumping back to the overview. The fit button still shows everything.

## 0.6.0

- **The Falls is now a map.** Drag to move around, and zoom with ctrl/⌘ + scroll, a pinch, or the zoom buttons. It fits itself to the space when you trace a monitor or change the filter, and otherwise keeps your zoom and position.
- Drawing a selection box in the Falls now needs <kbd>Shift</kbd> held (plain dragging moves the map). On touch screens, **Select** mode still draws boxes with one finger.
- **Tag filter: any or all.** With several tags in the filter, Venn-diagram buttons choose between monitors with *any* of them (union) and only those with *all* of them (intersection), e.g. *Cabin* + *Camera* for the cabin's cameras.
- **Move several monitors at once.** Shift-click (or ctrl/⌘-click) monitors in the list to select them, then drag one in Edit mode or use **Move…**. The selection is shared with the Falls, so a box selection there can be moved too. Selected branches move as a whole.

## 0.5.1

- Running without Home Assistant: a ready-made Docker image, `ghcr.io/big-barlowe/waterfall-alert` (amd64 and arm64), a `compose.yaml` and a [Docker guide](https://github.com/big-barlowe/WaterfallAlert/blob/main/docs/docker.md).
- Outside Home Assistant, a push monitor's edit page shows its real push URL instead of the add-on placeholder.

## 0.5.0

- **Import and export monitors as CSV** under **Settings → Import & export monitors**. Exports and imports use the same columns, so an export imports as it is into another install: the hierarchy, settings, tags (with colours), icons (uploaded ones included) and notification choices all come along.
- Import modes for names that already exist: add as new, update (bulk-edit in a spreadsheet and import again) or skip.
- Choosing a file checks it first and shows what would change, with any problems by line number. Imports are all-or-nothing.
- A blank template, an example file, a column reference on the Settings page, and a [full guide](https://github.com/big-barlowe/WaterfallAlert/blob/main/docs/csv.md).
- Tag names can no longer contain `|`, which separates list items in CSV files.

## 0.4.0

- **Tags.** Give monitors coloured tags, shown as small pills along the bottom of each monitor in the Falls, as coloured dots in the monitor list, and on the monitor page. Manage them on the new **Tags** page (rename, recolour, delete).
- Filter the monitor list and the Falls by tag with the tag chips at the top of the sidebar. Monitors above a match stay visible (faded) so the hierarchy still makes sense.
- Select several monitors in the Falls to tag them at once: shift-click (or ctrl/⌘-click), drag a box over empty space, or use the **Select** button on touch screens. The selection bar adds or removes tags, optionally including everything downstream.
- The monitor form has a Tags field, with an option to add new tags to everything downstream too.

## 0.3.0

- New **Minecraft** monitor type (Java Edition). It follows the server's SRV record like the game does and asks the server for its status, so it is only up when the server actually answers, not just when the port is open. Shows players online and the version, and uses the server's own icon automatically.
- DNS monitors can check SRV records.

## 0.2.0

- Monitor icons, shown in the monitor list, the falls diagram and the monitor page. HTTP monitors use the website's favicon automatically and groups show a folder. You can also pick a built-in icon, an emoji, an image URL or upload an image. Images are fetched and cached by the add-on, so the browser never has to reach the site.
- The Falls: click a monitor to trace it, showing only what it depends on and what depends on it. Click it again, press Esc or use **Show all** to go back. The traced view is in the URL, so it can be bookmarked.
- The Falls: the expand button on a monitor opens a details panel with its status, response times, heartbeats and its full upstream and downstream lists.
- Monitor page: **Trace in Falls** button.
- Fixed straight vertical streams in the falls diagram losing their glow.

## 0.1.0

- First release: hierarchical monitors with multiple parents, root-cause alerting with downstream summaries, recovery cascade, drag-and-drop hierarchy editing, heartbeat history and charts, HTTP/TCP/ping/DNS/HA entity/push/group monitors, and nine notification providers.
