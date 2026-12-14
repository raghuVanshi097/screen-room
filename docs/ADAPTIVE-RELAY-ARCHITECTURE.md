# Adaptive Peer-Relay Screen Sharing

## Executive summary

Screen Room is a static, browser-only screen-sharing app. A host captures a screen and sends it to guests over WebRTC. The goal is to preserve that peer-to-peer media design while reducing the host's upload burden: if direct delivery strains the host, opted-in guests forward the stream to other guests.

This is **cooperative bandwidth redistribution**, not bandwidth creation. A relay tree can reduce the source host's fan-out, but participating relays take on the upload work. If the group has insufficient upload capacity, the app must keep some viewers direct, lower quality, or eventually use a media server.

The repository currently contains a **tested adaptive prototype**, not a general-purpose large-room implementation. Direct mode remains the default. Automatic mode can select **at most two relays** and still uses an eight-person room cap.

## Product idea

1. Start with direct host-to-guest delivery when it is working well.
2. Ask guests to explicitly opt in before using their upload bandwidth to relay.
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

### Implemented prototype: one or two opted-in relays

For an eight-person room, the host may choose two opted-in guests. The automatic controller can also choose one relay in the narrow case where the host can support only one root edge and that relay's declared capacity can cover the remaining viewers.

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

The intended architecture generalizes the current fixed relay count. **Two is not a permanent limit in the final design.** The coordinator should select a bounded-fan-out tree from opted-in peers, based on their declared upload budgets and measured load, with a configurable maximum depth. A small room may need only two relays (or none); a larger or more constrained room may need more relays overall, often in downstream tiers rather than all directly connected to the host. The number should be capacity-driven, not a hard-coded constant.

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
- `U_H` be the host's configured upload budget.
- `U_i` be a relay's configured upload budget.

A rough safe fan-out estimate is:

```text
host root slots  ≈ floor(0.75 × U_H / B)
relay child slots ≈ floor(safetyShare × U_i / B)
```

The default relay safety share is 75%. Recent relay telemetry indicating bandwidth/CPU limitation or use above 80% of its configured budget reduces the planning share. These are **placement heuristics**, not hard transport rate limits. Stats are RTP estimates and do not include all network overhead.

### Automatic mode behavior in this prototype

- It is **off by default**; direct delivery remains active until the host enables it.
- The host upload budget defaults to **2 Mbps**. A host pressure sample is recorded when aggregate outbound RTP reaches 80% of that budget or an outbound video sender reports a `bandwidth` or `cpu` limitation.
- Three consecutive diagnostics samples (about six seconds) trigger an attempt to route through opted-in relays.
- The relay upload budget defaults to **2 Mbps per opted-in guest**. The host chooses up to two eligible relays using their declared budgets, available stats, and recent relay reports.
- Relays report outgoing rate, source rate, encoder limitation, and child count about every four seconds. Reports older than 12 seconds are treated as stale.
- While relayed, the host rebalances after sustained host/relay pressure, with an eight-second minimum interval between route changes. Overflow viewers remain direct.
- Automatic return to direct mode requires the predicted direct load to remain below 55% of the host budget for ten samples (about 20 seconds).
- A manual host route change pauses automatic changes for 30 seconds.
- If no eligible relay route fits the declared budgets, the app reports that condition. It does **not** lower capture quality automatically.

The budgets are supplied by participants; they are not guaranteed measurements of the available home uplink. The browser does not give this app a reliable measurement of all competing traffic on a user's network.

## Implementation status

### Done

- Static direct WebRTC screen sharing remains the default.
- Host-created rooms use Trystero's `roles()` plugin and self-certifying host/admin identity for route state.
- Guests can opt in to forwarding and declare a per-app upload budget.
- Host can manually apply a two-relay route or restore direct delivery.
- Adaptive mode monitors per-peer RTP rates and `qualityLimitationReason`, then uses host/relay budgets to choose and rebalance a route.
- Relay reports are sent to the host over a Trystero action; route changes are published through admin-only room state.
- Direct overflow is preserved if relay capacity is insufficient.
- The diagnostics panel reports direct peer state, send/receive estimates, RTT, video FPS, packet loss, and encoder limitation reason.
- README documents relay testing and current limitations.

### Not done / known limitations

- **Not arbitrary relay count yet:** topology validation and automatic relay selection cap the current prototype at two relay nodes (or one in the specific single-relay case). The manual test button requires two. The final design is intended to support a variable number of relays and downstream relay tiers.
- **Not large-room ready:** `maxUsers` remains eight. The app still has no generalized topology controller or large-room media scaling.
- **No Trystero `scale()` plugin:** current room connections use the existing small-room topology. Enabling `scale()` alone would not relay media.
- **No automatic media quality reduction:** no sender `maxBitrate`/resolution policy is applied. Upload budgets influence placement only.
- **No arbitrary subtree repair:** a relay departure currently uses best-effort direct fallback. There is no general alternate-parent search, make-before-break handoff, or guaranteed recovery.
- **No hard upload enforcement:** user budgets are advisory inputs. WebRTC congestion control and shared network use can cause actual rates to differ.
- **Limited validation:** Playwright tests used isolated contexts on one machine and synthetic canvas capture. They verify route behavior, not WAN latency, actual screen-picker behavior, or real shared audio quality.
- **External services remain:** Trystero public signaling relays and default STUN are used; TURN is not configured. Test runs logged some signaling WebSocket 403/503 responses even though sessions connected.

## Infrastructure, authority, and privacy

- There is no app-owned media server. GitHub Pages serves static files; Trystero's public relays provide discovery/signaling, and WebRTC carries each media edge between browsers. Default STUN is used; TURN is not configured.
- The host browser remains the source and topology authority. Trystero `roles()` signs/authorizes the shared route state without an application account server. If the host closes, screen capture ends; the app does not elect a new source.
- Guests must opt in before the host may assign them as relays. The upload budget is a placement hint, not an operating-system or network traffic shaper.
- A relay is a room participant receiving the screen stream and forwarding it. Treat relays as trusted viewers; this design does not hide the screen from a relay.
- Invite links contain the room password in the URL fragment and should be shared privately. New rooms use the self-certifying host-role room ID; older room links may need to be recreated.

## Validation performed

The following are observations reported from Playwright/Chromium runs by the project owner. They are useful integration checks, not controlled WAN benchmarks.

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

## Recommended next steps

1. **Controlled A/B run:** Use a deterministic moving source and identical duration/conditions for direct versus automatic routing. Record median host send, each relay's send, each leaf's receive, frame rate, and encoder limitation.
2. **Real-device/WAN run:** Test actual `getDisplayMedia()` capture and tab audio with host, relay, and leaf on separate networks. Measure added end-to-end delay, freezes, and join/recovery time.
3. **Eight-person adaptive test:** Exercise relay departure, sustained relay overload, cap changes, no eligible relays, and direct overflow with the full current room size.
4. **Generalize the tree:** Replace the fixed one/two-relay assignment with a capacity-aware variable-relay tree. Set explicit maximum fan-out and depth; use alternate parents or direct fallback when an edge fails.
5. **Add quality adaptation:** If available peer upload cannot support the chosen routes, implement per-sender bitrate/resolution limits and a user-visible text/detail versus motion preference. Test encoder behavior across supported browsers before treating any cap as reliable.
6. **Expand room limits only after measurement:** Test control-plane membership, connection counts, relay churn, and real networks before increasing `maxUsers`.
7. **Revisit signaling reliability:** Evaluate alternative/configurable signaling relays and TURN options if join/rejoin failures persist. These can be introduced without routing media through an application-owned media server.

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
