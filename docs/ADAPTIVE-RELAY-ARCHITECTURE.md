# Adaptive Peer-Relay Screen Sharing

## Executive summary

Screen Room is a static, browser-only screen-sharing app. A host captures a screen and sends it to guests over WebRTC. The goal is to preserve that peer-to-peer media design while reducing the host's upload burden: if direct delivery strains the host, eligible guests forward the stream to other guests. Guests are eligible by default but can opt out at any time.

This is **cooperative bandwidth redistribution**, not bandwidth creation. A relay tree can reduce the source host's fan-out, but participating relays take on the upload work. If the group has insufficient upload capacity, the app must keep some viewers direct, lower quality, or eventually use a media server.

The repository currently contains a **tested adaptive prototype**, not a general-purpose large-room implementation. Direct mode remains the default. Automatic mode can select **at most two relays** and still uses an eight-person room cap.

## Product idea

1. Start with direct host-to-guest delivery when it is working well.
2. Make guests eligible by default, with a clear notice and an immediate opt-out control; the planner assigns forwarding only to the nodes it needs.
3. Measure outgoing media rates and WebRTC quality-limitation signals.
4. If the host remains under upload pressure, move viewers behind willing relays.
5. If a relay becomes constrained, rebalance its children across the selected relays; viewers that do not fit remain direct.
6. If direct delivery is sustainably within budget again, return to direct mode to avoid unnecessary hops.

The routing objective is **quality first, subject to declared upload budgets and a shallow path**. The current controller does not lower capture quality automatically; it changes routes and leaves overflow direct.

## Current and intended topologies

### Current default: direct delivery

The host sends a separate stream copy to each guest. For `V` viewers and a per-viewer stream rate `B`, the host's RTP payload send rate is approximately `V × B`.

```mermaid
flowchart LR
    H[Host / screen source] --> G1[Guest 1]
    H --> G2[Guest 2]
    H --> G3[Guest 3]
    H --> G4[Guest 4]
    H --> G5[Guest 5]
```

This is still the default behavior in the app. It has the shortest path and does not require guests to upload the stream onward.

### Implemented prototype: one or two eligible relays

For an eight-person room, the host may choose two eligible guests. The automatic controller can also choose one relay when its estimated capacity makes that route useful. Eligibility is on by default for guests; the participant can opt out at any time.

```mermaid
flowchart LR
    H[Host / screen source] --> R1[Relay A]
    H --> R2[Relay B]
    R1 --> G1[Guest 1]
    R1 --> G2[Guest 2]
    R1 --> G3[Guest 3]
    R2 --> G4[Guest 4]
    R2 --> G5[Guest 5]
```

The route is represented as a parent map. The host publishes the route in Trystero shared state restricted to the verified room admin. Each recipient accepts a screen stream only from its assigned parent; a relay sends the received stream only to its assigned children. The host can restore direct delivery manually.

When relay budgets cannot carry all children, the remaining viewers are assigned directly to the host:

```mermaid
flowchart LR
    H[Host] --> R1[Relay A]
    H --> R2[Relay B]
    H --> G5[Direct overflow guest]
    R1 --> G1[Guest 1]
    R1 --> G2[Guest 2]
    R2 --> G3[Guest 3]
    R2 --> G4[Guest 4]
```

### Intended scale target: capacity-aware relay tree

The intended architecture generalizes the current fixed relay count. **Two is not a permanent limit in the final design.** The coordinator should select a bounded-fan-out tree from eligible peers, based on optional user caps and periodically adjusted capacity estimates, with a configurable maximum depth. A small room may need only two relays (or none); a larger or more constrained room may need more relays overall, often in downstream tiers rather than all directly connected to the host. The number should be capacity-driven, not a hard-coded constant.

```mermaid
flowchart TD
    H[Host / source] --> R1[Relay A]
    H --> R2[Relay B]
    H --> G1[Direct leaf]
    R1 --> R3[Relay C]
    R1 --> G2[Leaf]
    R2 --> G3[Leaf]
    R3 --> G4[Leaf]
    R3 --> G5[Leaf]
```

A future control mesh can help find alternate parents and repair branches, while media follows the tree. Trystero's `scale()` plugin is **not** a media relay: its multi-hop overlay handles control/state messages, while media streams still use direct links to their recipients. The app does not currently enable `scale()`.

## Capacity model and current controller

Let:

- `B` be the measured outgoing stream rate per child connection.
- `U_H` be the host's optional upload cap, or its learned safe-capacity estimate when no cap is set.
- `U_i` be a relay's optional upload cap, or its learned child-slot estimate when no cap is set.

A rough safe fan-out estimate is:

```text
host root slots  ≈ floor(0.75 × U_H / B)
relay child slots ≈ floor(safetyShare × U_i / B)
```

For configured caps, the planner initially reserves 25% headroom and reduces its safe share when recent telemetry reports encoder pressure, a near-exhausted candidate-pair outgoing-bitrate estimate, or cap usage above 80%. With no cap, each relay starts at one child and probes upward only after sustained healthy forwarding; pressure reduces its estimate and healthy reports can later probe recovery. The host learns from its highest observed healthy send rate and plans with headroom. Candidate-pair bitrate estimates are only pressure signals, not measured spare uplink. These are **placement heuristics**, not hard transport rate limits. RTP stats do not include all network overhead, and the browser cannot see all competing household traffic.

### Automatic mode behavior in this prototype

- Automatic balancing is **enabled by default**, but the initial topology is still direct. Routing changes only after sustained pressure.
- The host upload cap and each guest forwarding cap are **optional and blank by default**. A configured host cap triggers pressure at 80% while direct and 85% while relayed; with no cap, the host uses its learned safe-send estimate and more conservative pressure thresholds.
- The host learns an automatic capacity estimate from stable outgoing RTP samples, encoder-limitation signals, and candidate-pair outgoing-bitrate pressure signals. With no cap, three consecutive diagnostics samples near 90% of the learned estimate can trigger a routing attempt.
- All guests are **eligible by default**, not all are assigned as relays. A guest can opt out at any time. The host auto-selects at most two relays in this prototype; manual routing still requires two.
- With no relay cap, a relay begins at one child. It reports outgoing rate, source rate, encoder limitation, BWE pressure, child count, and learned child-slot capacity about every four seconds. After sustained healthy use, it may add one child slot; sustained bandwidth/CPU/BWE pressure reduces capacity. Reports older than 16 seconds are treated as stale. A zero-capacity relay can be probed again after a recovery cooldown.
- A configured relay cap is an upper placement ceiling; estimated relay capacity can be lower. The host uses relay reports when assigning branches. Overflow viewers remain direct.
- While relayed, the host rebalances after sustained host/relay pressure, with cooldowns between capacity and route changes. Automatic return to direct mode requires sustained estimated headroom (ten diagnostics samples, about 20 seconds).
- A manual host route change pauses automatic changes for 30 seconds.
- If no eligible relay route fits the current estimates, the app reports that condition and falls back to direct delivery. It does **not** lower capture quality automatically.

A blank cap does not mean unlimited capacity. It means “estimate and probe cautiously.” User caps are placement ceilings, not network shapers; the application cannot promise that other household traffic will be unaffected.

## Implementation status

### Done

- Static direct WebRTC screen sharing remains the default.
- Host-created rooms use Trystero's `roles()` plugin and self-certifying host/admin identity for route state.
- Guests are eligible to forward by default, see a clear upload-use notice, and can opt out at any time.
- Host can manually apply a two-relay route or restore direct delivery.
- On topology changes, outgoing streams are added on new edges before old edges are removed. A failed replacement add keeps the existing route and retries with backoff. Viewers snapshot the last decoded frame and acknowledge the new parent only after `requestVideoFrameCallback()` (or a decoded-frame fallback); the old parent retains the viewer until that acknowledgement. A 15-second failure report asks the host to restore direct delivery.
- Relay opt-out is enforced locally: the guest stops forwarding immediately, independent of host signaling. The host processes opt-out, peer departure, and membership updates urgently, even during the manual-route hold; deferred non-urgent refreshes are rescheduled rather than dropped.
- Adaptive mode monitors per-peer RTP rates and `qualityLimitationReason`; optional caps constrain placement, while automatic estimates learn from stable host send and periodic relay child-capacity reports.
- Relay reports are sent to the host over a Trystero action; route changes are published through admin-only room state.
- Direct overflow is preserved if relay capacity is insufficient.
- The diagnostics panel reports direct peer state, send/receive estimates, RTT, video FPS, packet loss, and encoder limitation reason.
- `capacity.mjs` contains pure helpers for optional caps, safe child slots, and host/relay capacity learning; `tests/capacity.test.mjs` covers those transitions.
- `stream-routing.mjs` contains the outgoing-edge reconciliation helper; `tests/stream-routing.test.mjs` covers replacement-add rollback, retry, removal retry, and room changes during async setup.
- `tests/relay_acceptance.py` is a checked-in Playwright/Chromium suite for relay opt-out and guest join during manual hold, delayed handoff acknowledgement, and timeout-triggered direct fallback. Install its pinned dependency from `tests/requirements-browser.txt`.
- README documents automated and manual relay testing plus current limitations.

### Not done / known limitations

- **Not arbitrary relay count yet:** topology validation and automatic relay selection cap the current prototype at two relay nodes (or one in the specific single-relay case). The manual test button requires two. The final design is intended to support a variable number of relays and downstream relay tiers.
- **Not large-room ready:** `maxUsers` remains eight. The app still has no generalized topology controller or large-room media scaling.
- **No Trystero `scale()` plugin:** current room connections use the existing small-room topology. Enabling `scale()` alone would not relay media.
- **No automatic media quality reduction:** no sender `maxBitrate`/resolution policy is applied. Upload budgets influence placement only.
- **Limited handoff/recovery:** the viewer now acknowledges a decoded frame before the old parent retires its edge, and the host requests direct fallback if the new path times out. There is no acknowledgement-of-retirement or general alternate-parent search; failures of signaling or the fallback path can still leave a viewer frozen.
- **No hard upload enforcement:** user budgets are advisory inputs. WebRTC congestion control and shared network use can cause actual rates to differ.
- **Limited validation:** The checked-in Playwright suite uses isolated contexts on one machine and synthetic canvas capture. It verifies selected route behavior, not WAN latency, actual screen-picker behavior, or real shared audio quality.
- **External services remain:** Trystero public signaling relays and default STUN are used; TURN is not configured. Test runs logged some signaling WebSocket 403/503 responses even though sessions connected.

## Infrastructure, authority, and privacy

- There is no app-owned media server. GitHub Pages serves static files; Trystero's public relays provide discovery/signaling, and WebRTC carries each media edge between browsers. Default STUN is used; TURN is not configured.
- The host browser remains the source and topology authority. Trystero `roles()` signs/authorizes the shared route state without an application account server. If the host closes, screen capture ends; the app does not elect a new source.
- Guests are eligible by default and can opt out at any time. The upload cap is optional and is a placement ceiling, not an operating-system or network traffic shaper. The UI warns that relaying uses upload/data and relays are trusted viewers.
- A relay is a room participant receiving the screen stream and forwarding it. Treat relays as trusted viewers; this design does not hide the screen from a relay.
- Invite links contain the room password in the URL fragment and should be shared privately. New rooms use the self-certifying host-role room ID; older room links may need to be recreated.

## Validation performed

The following are observations from checked-in tests and Playwright/Chromium runs. They are useful integration checks, not controlled WAN benchmarks.

### Direct baseline

- Eight isolated contexts joined: host plus seven guests.
- Host had seven direct peers; all guests received the stream.
- One synthetic eight-context run reported about 3.65 Mbps host aggregate send and roughly 0.51–0.56 Mbps per guest.
- A later direct run reported about 1.29 Mbps aggregate. These runs used different synthetic content, so they are not directly comparable.

### Fixed relay prototype

- Eight contexts joined and all seven guests received the stream in the two-relay route.
- The two relays showed outgoing traffic; switching back to direct restored delivery.
- A four-context relay-exit test triggered best-effort direct fallback for remaining guests.
- No page-level JavaScript errors were reported.

### Adaptive prototype

- A four-context run (host plus three guests) routed through a relay; one guest forwarded to two viewers.
- Controller enabled relaying after sustained host pressure and used relay reports for a capacity-based branch rebalance.
- Direct and relayed diagnostics in that run were about 2.27 Mbps and 2.05 Mbps respectively, but the synthetic canvas changed over time. Do not interpret that as a controlled 9.7% improvement.
- With default 2 Mbps relay budgets, the high-bitrate synthetic case did not fit; raising budgets to 5 Mbps allowed the route. No JavaScript errors were reported.
- Reported local RTTs were around 1–7 ms, which are not representative of users on separate networks.

### New default-eligible / optional-cap implementation

- Seven pure capacity tests pass: optional cap parsing, cap-to-slot calculation, healthy-load growth, no-traffic protection, overload backoff/recovery, BWE-pressure handling, and host capacity learning.
- Four stream-routing tests pass: failed replacement adds roll back partial additions, retries keep the old edge until setup succeeds, failed removals stay tracked, and room changes clean up newly added edges.
- Three checked-in Playwright tests pass with synthetic capture: opting out an active relay during the manual-route hold stops its RTP send and triggers a host replan; joining a new guest during that hold adds them to the live route; and handoff tests delay the first-frame acknowledgement to verify the old host->viewer send remains active until release, then withhold acknowledgement to verify direct fallback. The successful handoff route remains active beyond the 15-second fallback timeout. All scenarios assert decoded video and no page-level JavaScript errors.
- Headless Playwright/Chromium with four isolated contexts (host plus three guests) confirmed the default UI: all guests eligible, host auto-balancing enabled, and host/relay caps blank. A synthetic moving canvas reached all guests in direct mode. The test then set the host cap to 0.25 Mbps to force pressure while leaving relay caps blank; automatic relay routing activated in successful runs.
- Relay reports increased one relay's assignment from one child to two after sustained forwarding. With the deliberately low host cap, the status showed a projected root rate around 600 kbps above the safe target around 188 kbps; the P2P path still delivered, but the configured target was infeasible even for one source copy. Some repeated runs did not find a feasible relay within the timeout, correctly reporting no eligible estimated headroom.
- Before the handoff fix, one opt-out run showed a viewer without decoded frames for roughly 18–21 seconds. The handoff now snapshots the last frame, keeps old edges until replacement adds succeed and a decoded-frame acknowledgement arrives, retries failed stream reconciliation with bounded backoff, and requests direct fallback after 15 seconds without a decoded frame.
- A four-context synthetic-canvas run opted out an active relay while automatic balancing remained enabled and the 30-second manual-route hold was active. The relay's outbound diagnostics fell to zero, the host rebalanced to one relay plus direct overflow, all viewers decoded again, and no uncovered-video sample occurred during five seconds of 100 ms sampling. There were no page-level JavaScript errors. This is a same-machine integration check, not a WAN guarantee.
- No page-level JavaScript exceptions occurred. Browser console errors were present (about 6–12 per context); individual messages were not captured/classified. Sessions connected despite them.
- `node --input-type=module --check < app.js`, syntax checks for the helper/test modules, HTML parsing, DOM-ID checks, and `git diff --check` pass.
- These were same-machine Chromium contexts with a synthetic canvas capture shim—not real screen-picker/audio testing or WAN validation.

## Recommended next steps

1. **Expand the browser regression suite:** Add relay departure during handoff, forced handoff timeout/direct fallback, stream stop/restart, no-feasible-capacity status, and repeated opt-out/re-enable cases. Capture/classify signaling console errors as well as `pageerror`; helper tests already cover failed edge setup, rollback, and retry.
2. **Validate handoff churn:** Exercise relay and viewer departures at each handoff phase, including an old parent leaving before acknowledgement and a new parent failing after topology publication. Verify no stale stream continues beyond the bounded fallback and that downstream children recover.
3. **Capacity edge cases:** Test a set host cap, a set relay cap below stream rate, a relay reporting zero slots, recovery after cooldown, and no feasible relay route. Confirm that the controller reports when even one source copy exceeds the host target rather than implying the target is met.
4. **Controlled A/B and real WAN:** Use a deterministic moving source for direct versus auto routing, then actual `getDisplayMedia()` and audio with host, relay, and leaf on separate networks. Record host/relay egress, receive FPS/loss, added delay, freezes, and rejoin time.
5. **Eight-person failure test:** Exercise relay departure, overload, cap changes, opt-out, no eligible relays, and direct overflow with all eight current participant slots.
6. **Generalize the tree:** Replace the fixed one/two-relay assignment with a capacity-aware variable-relay tree. Set explicit maximum fan-out and media-hop depth; use alternate parents or direct fallback when an edge fails.
7. **Add quality adaptation:** If available peer upload cannot support the chosen routes, implement per-sender bitrate/resolution limits and a user-visible text/detail versus motion preference. Test encoder behavior across supported browsers before treating any cap as reliable.
8. **Scale membership only after measurement:** Evaluate Trystero `scale()` for control-plane state/actions and connection counts, while retaining direct media links only for selected parent-child edges. Increase `maxUsers` in stages after WAN and churn testing.
9. **Revisit signaling reliability:** Evaluate alternative/configurable signaling relays and TURN options if join/rejoin failures persist. These can be introduced without routing media through an application-owned media server.

## References and what they informed

### Prior art: peer-assisted multicast

- [fybrrStream: A WebRTC based Efficient and Scalable P2P Live Streaming Platform (2021)](https://arxiv.org/abs/2105.07558) — closest architectural reference: logical mesh plus physical tree, with peer placement informed by bandwidth, latency, and stability. This is a research reference, not an integrated library.
- [Narada: A Case for End System Multicast](https://doi.org/10.1109/JSAC.2002.803066) — mesh-first control/topology ideas and multicast trees derived over an end-system overlay.
- [NICE: Scalable Application Layer Multicast](https://doi.org/10.1145/964725.633045) — hierarchical application-layer multicast and membership reorganization concepts.
- [SplitStream: High-Bandwidth Content Distribution in Cooperative Environments](https://doi.org/10.1145/1165389.945474) — related multi-tree load distribution. Its striped-content approach is not implemented here and is not the first choice for one screen-share stream.

### Project transport and browser APIs

- [Trystero media streams](https://trystero.dev/docs/media-streams/) — `addStream`, targeted delivery, and the fact that media upload scales with recipients.
- [Trystero scaling](https://trystero.dev/docs/scaling/) — `scale()` routes control/state traffic; media streams still use direct links. This is why the app implements explicit media forwarding rather than assuming the plugin solves it.
- [Trystero roles](https://trystero.dev/docs/roles/) and [API reference](https://github.com/dmotz/trystero/blob/main/docs/api.md) — self-certifying host/admin identity, role-gated shared topology state, peer connection inspection, and targeted media APIs.
- [MDN: `RTCPeerConnection.getStats()`](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/getStats) — diagnostics inputs for bitrate, connection, and RTP observations.
- [MDN: `RTCRtpSender.setParameters()`](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpSender/setParameters) — future reference for per-sender bitrate and resolution adaptation; not currently used to enforce the upload budgets.
- [MDN: `MediaStreamTrack.contentHint`](https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrack/contentHint) and [MDN: `getDisplayMedia()`](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia) — future screen-content/detail versus motion tuning and capture constraints.
