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
- Direct delivery remains the default. The room also has an experimental two-relay mode: two guests explicitly opt in, the host assigns them, and each forwards the screen only to its assigned viewers.
- The current prototype is capped at eight people total (one host plus up to seven viewers). Peer-to-peer upload demand is redistributed to opted-in relays; it is not eliminated. Eight is a test limit, not a guarantee of smooth playback for every group.
- Invite links contain a private key in the URL fragment; treat them like secrets.

This app depends on public third-party Trystero signaling relays and default STUN services. Those services are outside GitHub and have no availability guarantee. Some firewalls/NATs require TURN, which is not configured in this MVP.

## Browser and privacy notes

- Use a current desktop browser and HTTPS (GitHub Pages provides HTTPS).
- Screen capture always requires a user action and browser permission. The host chooses the screen, window, or tab; the app cannot choose silently.
- Audio capture depends on browser, operating system, and the selected share source. Select a tab and enable its audio option where available. The viewer may need to click **Enable sound** because browsers can block audible autoplay.
- The host's screen and captured audio are sent to guests directly or through opted-in relay guests. Close private windows and notifications before sharing; treat relays as trusted viewers.
- The guest can watch and use the video player's local controls (volume/fullscreen); this app does not give the guest remote mouse or keyboard control.
- Protected streaming services may block capture. This project does not attempt to bypass those protections.
- No screen recording, account, persistent room database, or chat is included.

## Relay experiments

The room view includes a **Network diagnostics** panel for recording a direct-delivery baseline before experimenting with peer relays. It reports per-peer connection state, short-interval send/receive rates, video frame rate, packet loss, and encoder limitation reason. Rates are browser-reported RTP estimates, not exact network line rates.

For a useful comparison, test with 1, 3, and 7 viewers on the same host/network, keep a moving screen visible while capturing, and record the host's aggregate send rate and each viewer's receive rate. A static desktop may naturally transmit very little, so do not treat a low instantaneous bitrate as a broken connection.

To test the experimental tree, have two guests check **Allow this browser to relay**, set each forwarding upload cap, then select both peers on the host and click **Apply two-relay test**. Compare the host and relay send rates with direct mode. **Enable automatic balancing** to allow route changes: it reacts after three consecutive 2-second samples at 80% of the host budget or a bandwidth/CPU encoder limit. For example, with a measured direct send near 1.29 Mbps, a 1.5 Mbps host budget should exercise the load trigger; the default is 2 Mbps. Relay load reports arrive about every four seconds; capacity-aware placement reserves headroom and sends overflow directly. Direct mode is restored only after the estimated direct load stays below 55% of budget for about 20 seconds. These are prototype heuristics; the host upload budget and guest relay caps are conservative targets, not hard network shapers. Auto mode currently uses at most two relays and does not lower capture quality automatically. Use only trusted test rooms. Old room links created before host-role links were introduced may need to be recreated.

## Testing

1. Deploy or serve the site on `localhost`.
2. Open it in two or more different browser profiles or devices. (A private/incognito window is useful for same-computer tests.)
3. Create a room in one and open the copied invite in the other browsers.
4. Click **Share screen + audio** on the host. Choose a tab/window and enable audio if the browser offers that option.
5. Confirm the guest sees the stream, tests sound with **Enable sound**, and can use local volume/fullscreen controls.
6. Stop sharing and verify the guest returns to the waiting screen. Leave the room and verify capture ends.
7. Test on different networks. Some network pairs may require a TURN relay.
