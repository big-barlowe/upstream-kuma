<p align="center"><img src="docs/brand/header-animated.svg" alt="Upstream Kuma" width="640"></p>

# Upstream Kuma
>Inspired by the **wonderful** project Uptime Kuma. 

Simple hierarchical monitoring and alerts deployable on Home Assistant or on its own with Docker. Flow based monitors that visualize dependency in your network. Intuitive filtering and custom alerts without onerous templating. 

Need something **more** than Uptime Kuma but *less* than Zabbix?

>Disclaimer that ai was used to create this. This wasn't anywhere near a one shot, but I'm not going to pretend it was handcrafted. Some elements are, especially artistically and I hope to implement more as time goes on. 
### 🌊 Goodbye Alert Storms

Managing 13 sites in a town with tissue-paper power lines, alert storms were **fierce**. Our phones would bing in enormous waves. We tried implementing a hierarchy in Zabbix, but we simply weren't smart enough. 

In Upstream Kuma, monitors form a hierarchy, like folders. Checks run top-down:  
If `Host 2` is unreachable, nothing beneath it gets checked, and you get **one** alert:

```
Alert: Host 2 is unreachable

Host 2 is unreachable.

Target: 192.168.1.20:22
Reason: Connection to 192.168.1.20:22 timed out
Time: Nov 5, 2026, 3:23:28 PM

Other affected monitors (3):
- Service 2.1
-- Microservice 2.1.1
- Service 2.2
```

<p align="center"><img src="docs/images/flows.png" alt="Upstream Kuma: the monitor list, status counts and Flows in the rings layout, with the Library switch down and its devices blocked" width="100%"></p>

## Flows

Flows is a live map of the hierarchy. Streams flow while everything upstream is healthy, run dry below a monitor that is down, and go still where monitors are blocked or paused. Click a monitor to trace what it depends on and what depends on it; the details panel shows its status, history and neighbours. Choose a rings or tree layout, pan and zoom like a map, or pop it out to fill the window. It works on phones too.

<p align="center"><img src="docs/images/trace.webp" alt="Clicking the Library switch in Flows traces it: its upstream chain and blocked dependents, then its details panel" width="100%"></p>

## Sources

<table align="center">
<tr>
<td align="center"><img src="docs/brand/source-local.svg" width="88" alt=""><br><b>Local</b></td>
<td align="center"><img src="docs/brand/source-homeassistant.svg" width="88" alt=""><br><b>Home Assistant</b></td>
<td align="center"><img src="docs/brand/source-zabbix.svg" width="88" alt=""><br><b>Zabbix</b></td>
</tr>
</table>

Upstream Kuma checks monitors itself (**Local**), and it can also use monitoring you already run. Connect Home Assistant instances and Zabbix servers under **Settings → Sources**, then pick the entities or hosts you want. They keep doing the checking; Upstream Kuma reads the results, places them in your hierarchy and alerts once for the root cause.

Each source gets a monitor of its own, drawn in Flows as its mark. If the source goes down, everything read from it is blocked instead of alerting one by one.

<p align="center"><img src="docs/images/sources.png" alt="Settings → Sources: Local, a Home Assistant instance and a Zabbix server" width="100%"></p>

A Zabbix host's page shows what Zabbix knows about it: reachability, open problems with Zabbix's severities, CPU, memory and disks, and every item with its history. Problem definitions can test any item, the same way they test SNMP values.

<p align="center"><img src="docs/images/zabbix-host.png" alt="A Zabbix host in Upstream Kuma: Zabbix host details, an open warning problem, and resources" width="70%"></p>

## Notifications

Rules read as *alert these channels when this happens to monitors with these tags*. A rule can also cover problems upstream of the tagged monitors, so a switch failing still reaches the people who look after the cameras behind it.

<p align="center"><img src="docs/images/rules.png" alt="Notification rules: Google Chat for every monitor down and for CPU busy, an ntfy phone for down network and SCADA monitors" width="100%"></p>

Channels: Google Chat, Home Assistant notify services, ntfy, Pushover, Discord, Slack, Telegram, Gotify, email, a generic webhook, and Web push to phones. Google Chat gets a card; Pushover, ntfy and Home Assistant phone notifications carry the same content as text.

<p align="center"><img src="docs/images/google-chat.png" alt="A test alert in Google Chat: status, target, reason and time, then the flow from the Internet down to the monitor and everything below it" width="380"></p>

## Scale

Tested with 1,016 monitors across 13 sites, each checked once a minute. The server averaged 7% of one CPU core and 58 MB of memory. In the browser, Flows held 60 fps when idle and 45–55 fps while panning the whole map (measured in headless Chrome on a Mac). Development testing went up to about 4,000 monitors.

<p align="center"><img src="docs/images/stress.webp" alt="Flows with 1,016 monitors, zoomed out to the whole network, then zooming in on a site whose router is down and whose devices are blocked" width="100%"></p>

## Features

**Monitoring**
- Monitor types: HTTP(S), TCP port, ping, DNS (including SRV), SNMP v1/v2c, Minecraft Java servers, push (heartbeat URL), Home Assistant entities and Zabbix hosts. Groups act as folders.
- Multiple parents per monitor, blocked when *any* parent is down or only when *all* are (redundant links).
- Recovery cascades: when a monitor comes back, the level beneath it is checked straight away.
- Heartbeat bars, response-time charts (1 hour to 30 days), uptime and an event log.
- SNMP: interfaces with traffic rates, CPU, memory, disks and custom OIDs, named from built-in and uploaded MIBs.
- Problem definitions beyond up and down: an SNMP value or Zabbix item on every monitor with a tag, such as *UPS on battery* or *disk almost full*, as info, warning or severe.

**Organising**
- Drag monitors to rearrange the hierarchy; select several to move, tag, pause or edit them together.
- Tags with colours and icons, and a filter that takes expressions like `Switch & (Home | Cabin)`.
- Icons: site favicons automatically, built-in icons, emoji, image URLs or uploads.
- An Actions log of every configuration change, with undo.
- CSV import and export (see the [CSV guide](docs/csv.md)).

**Access**
- Admins, and viewers limited to the monitors their tags select.
- Sign in with a password, Google, or an OpenID Connect provider (Authentik, Authelia, Keycloak, Entra and others).

## Install

Upstream Kuma runs as a Home Assistant add-on, or on its own on any machine with Docker.

### As a Home Assistant add-on

1. In Home Assistant go to **Settings → Add-ons → Add-on Store → ⋮ → Repositories**.
2. Add `https://github.com/big-barlowe/upstream-kuma`.
3. Install **Upstream Kuma**, start it, and open **Upstream Kuma** from the sidebar.

See [upstream_kuma/DOCS.md](upstream_kuma/DOCS.md) for configuration and usage details.

### With Docker (no Home Assistant needed)

Download [`compose.yaml`](compose.yaml) into an empty folder, set your time zone (`TZ`) in it, and start it:

```sh
mkdir upstream-kuma && cd upstream-kuma
curl -O https://raw.githubusercontent.com/big-barlowe/upstream-kuma/main/compose.yaml
docker compose up -d
```

Or without Compose:

```sh
docker run -d --name upstream-kuma --restart unless-stopped \
  -p 8099:8099 -v /srv/upstream-kuma:/data -e TZ=America/Chicago \
  ghcr.io/big-barlowe/upstream-kuma:latest
```

Then open `http://<your-server>:8099`. Data is stored in `./data` (or the folder you mounted at `/data`). Every monitor type and notification channel works, except the two that talk to Home Assistant, which need its address and an access token if you want them (**Settings → Sources**).

> **Sign in first.** Under Home Assistant, HA handles sign-in. Run on its own, the first visit asks you to create the admin account, so do that straight away.

The **[Docker guide](docs/docker.md)** covers:
- image tags and pinning a version
- building from source
- configuration (time zone, connecting to Home Assistant)
- backups and updates
- accounts, HTTPS with a reverse proxy, or your proxy's own sign-in
- networking (monitoring the Docker host itself, ping capabilities)
- moving between the add-on and Docker

## Development

Requires Node.js ≥ 22.13 (for the built-in `node:sqlite`).

```sh
cd upstream_kuma/app
npm install
npm start            # http://localhost:8099, data in ./data
npm test
```

No local Node? Build and run your working copy with Docker:

```sh
docker build -t upstream-kuma:dev upstream_kuma
docker run --rm -p 8099:8099 -v "$PWD/data:/data" upstream-kuma:dev
```

## License

MIT
