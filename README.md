# Screen Room

A small-group screen-sharing room for up to eight people. One person creates an invite link and shares their screen; up to seven guests join and watch. The host controls the shared device.

See [Adaptive Relay Architecture](docs/ADAPTIVE-RELAY-ARCHITECTURE.md) for the design, current implementation status, test observations, diagrams, references, and next steps.

## Run locally

This is a static site; there is no Node application server or build step. Use any local static HTTP server, or deploy through GitHub Pages. Screen capture requires HTTPS or `localhost`.

## Deploy on GitHub Pages

1. Create a new GitHub repository and push these files to its `main` branch.
2. In **Settings → Pages**, choose **GitHub Actions** as the deployment source.
3. The included `.github/workflows/pages.yml` deploys the repository root on pushes to `main`.
4. Open the deployed site, create a room, and send the invite link privately to up to seven guests.

## How it works

- The static frontend is hosted on GitHub Pages.
- Trystero (loaded from `esm.run`) handles room discovery/signaling and WebRTC peer connections.
- The host starts capture only after pressing **Share screen + audio** and approving the browser's picker.
- Direct delivery remains the initial route. Automatic balancing is enabled by default and may assign any eligible guest to forward the screen; guests are eligible by default but can opt out at any time.
- The current prototype is capped at eight people total (one host plus up to seven viewers) and uses at most two relays. Peer-to-peer upload demand is redistributed to relays; it is not eliminated. Eight is a test limit, not a guarantee of smooth playback for every group.
- Invite links contain a private key in the URL fragment; treat them like secrets.

This app depends on public third-party Trystero signaling relays and default STUN services. Those services are outside GitHub and have no availability guarantee. Some firewalls/NATs require TURN, which is not configured in this MVP.

## Browser and privacy notes

- Use a current desktop browser and HTTPS (GitHub Pages provides HTTPS).
- Screen capture always requires a user action and browser permission. The host chooses the screen, window, or tab; the app cannot choose silently.
- Audio capture depends on browser, operating system, and the selected share source. Select a tab and enable its audio option where available. The viewer may need to click **Enable sound** because browsers can block audible autoplay.
- The host's screen and captured audio are sent to guests directly or through relay guests (eligible by default, with an opt-out). Close private windows and notifications before sharing; treat relays as trusted viewers.
- The guest can watch and use the video player's local controls (volume/fullscreen); this app does not give the guest remote mouse or keyboard control.
- Protected streaming services may block capture. This project does not attempt to bypass those protections.
- No screen recording, account, persistent room database, or chat is included.

## Relay experiments

The room view includes a **Network diagnostics** panel for recording a direct-delivery baseline before experimenting with peer relays. It reports per-peer connection state, short-interval send/receive rates, video frame rate, packet loss, and encoder limitation reason. Rates are browser-reported RTP estimates, not exact network line rates.

For a useful comparison, test with 1, 3, and 7 viewers on the same host/network, keep a moving screen visible while capturing, and record the host's aggregate send rate and each viewer's receive rate. A static desktop may naturally transmit very little, so do not treat a low instantaneous bitrate as a broken connection.

To test the experimental tree, guests are eligible to relay by default; uncheck **Allow this browser to relay** to opt out. On the host, automatic balancing is enabled by default but starts in direct mode and waits for sustained pressure. Optional host and forwarding caps can be left blank for cautious automatic estimation or set as placement ceilings. The host can also select two eligible peers and click **Apply two-relay test**. Relay health reports arrive about every four seconds. With no cap, each relay starts at one child and cautiously adds capacity after sustained healthy forwarding; pressure reduces its estimate. The host learns a safe observed send level and uses headroom when planning root branches. Direct mode is restored only after sustained estimated headroom. These are prototype heuristics: estimates are not hard network shapers, and no-cap mode cannot know other household traffic. The app still uses at most two relays and does not lower capture quality automatically. Use only trusted test rooms. Old room links created before host-role links were introduced may need to be recreated.

## Automated tests

The helper tests use Node's built-in assertions:

```sh
node --experimental-modules tests/capacity.test.mjs
node --experimental-modules tests/stream-routing.test.mjs
```

The relay acceptance tests use Python Playwright, Chromium, and the public Trystero signaling service. They use synthetic canvas capture (not the browser's real screen picker):

```sh
python -m pip install -r tests/requirements-browser.txt
python -m playwright install chromium
python tests/relay_acceptance.py
```

The browser suite checks relay opt-out/re-enable and guest joins during the manual-route hold, delayed-ack edge retention, timeout-triggered direct fallback with decoded-frame recovery for every viewer, relay departure during handoff, and host stop/restart. It requires internet access to the third-party signaling service and is an integration check, not a WAN benchmark.

## Manual testing

1. Deploy or serve the site on `localhost`.
2. Open it in two or more different browser profiles or devices. (A private/incognito window is useful for same-computer tests.)
3. Create a room in one and open the copied invite in the other browsers.
4. Click **Share screen + audio** on the host. Choose a tab/window and enable audio if the browser offers that option.
5. Confirm the guest sees the stream, tests sound with **Enable sound**, and can use local volume/fullscreen controls.
6. Stop sharing and verify the guest returns to the waiting screen. Leave the room and verify capture ends.
7. Test on different networks. Some network pairs may require a TURN relay.
