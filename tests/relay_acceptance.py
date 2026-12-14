"""Browser acceptance tests for the WebRTC relay path.

These tests require Chromium and a reachable public Trystero signaling service.
They use synthetic canvas capture, not a real screen picker or WAN measurement.
Run with: python tests/relay_acceptance.py
"""

import functools
import threading
import time
import unittest
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]

SYNTHETIC_CAPTURE = r"""
(() => {
  const makeStream = async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 540;
    const context = canvas.getContext('2d');
    let frame = 0;
    const draw = () => {
      context.fillStyle = `hsl(${(frame * 5) % 360} 65% 28%)`;
      context.fillRect(0, 0, canvas.width, canvas.height);
      for (let i = 0; i < 180; i += 1) {
        context.fillStyle = `hsl(${(i * 43 + frame * 11) % 360} 80% 58%)`;
        context.fillRect((i * 71 + frame * 13) % 940, (i * 127 + frame * 7) % 520, 20, 20);
      }
      context.fillStyle = 'white';
      context.font = '24px sans-serif';
      context.fillText(`Synthetic frame ${frame}`, 18, 38);
      frame += 1;
      requestAnimationFrame(draw);
    };
    draw();
    return canvas.captureStream(24);
  };
  Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
    configurable: true,
    value: makeStream,
  });
})();
"""

class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass


class RelayAcceptanceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        handler = functools.partial(QuietHandler, directory=str(ROOT))
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.server_thread.start()
        cls.base_url = 'http://127.0.0.1:%s/' % cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.server_thread.join(timeout=2)

    def setUp(self):
        self.playwright = sync_playwright().start()
        self.browser = self.playwright.chromium.launch(headless=True)
        self.contexts = []
        self.pages = []
        self.page_errors = {}

    def tearDown(self):
        for context in self.contexts:
            try:
                context.close()
            except Exception:
                pass
        self.browser.close()
        self.playwright.stop()

    def open_page(self, name):
        context = self.browser.new_context()
        context.add_init_script(SYNTHETIC_CAPTURE)
        page = context.new_page()
        self.contexts.append(context)
        self.pages.append(page)
        self.page_errors[name] = []
        page.on('pageerror', lambda error, label=name: self.page_errors[label].append(str(error)))
        page.goto(self.base_url, wait_until='domcontentloaded')
        return page

    def create_room(self, guest_names):
        host = self.open_page('host')
        guests = [self.open_page(name) for name in guest_names]
        host.get_by_role('button', name='Create a room').click()
        host.wait_for_function(
            "document.querySelector('#inviteLink').value.length > 0", timeout=60_000
        )
        invite = host.locator('#inviteLink').input_value()
        for guest in guests:
            guest.locator('.join-details summary').click()
            guest.locator('#joinLinkInput').fill(invite)
            guest.get_by_role('button', name='Join', exact=True).click()

        expected_peers = len(guests)
        host.wait_for_function(
            "n => document.querySelector('#diagnosticsSummary').textContent.includes(`${n} room peers`) ",
            arg=expected_peers,
            timeout=60_000,
        )
        for guest in guests:
            guest.wait_for_function(
                "document.querySelector('#statusTitle').textContent.includes('connected')",
                timeout=60_000,
            )
        return host, guests, invite

    @staticmethod
    def wait_for_decoded_video(page, timeout=20_000):
        page.wait_for_function(
            """() => {
              const video = document.querySelector('#remoteVideo');
              return !video.hidden && video.videoWidth > 0 && video.readyState >= 2;
            }""",
            timeout=timeout,
        )

    def wait_for_all_decoded(self, pages, timeout=20_000):
        for page in pages:
            self.wait_for_decoded_video(page, timeout)

    def start_capture(self, host, guests):
        host.get_by_role('button', name='Share screen + audio').click()
        self.wait_for_all_decoded(guests, timeout=90_000)

    def apply_two_relay_route(self, host):
        host.wait_for_function(
            "document.querySelectorAll('#relayPeerA option').length >= 3", timeout=20_000
        )
        values = host.locator('#relayPeerA option').evaluate_all(
            "options => options.map(option => option.value).filter(Boolean)"
        )
        self.assertGreaterEqual(len(values), 2)
        self.assertTrue(host.locator('#autoBalanceCheckbox').is_checked())

        host.locator('#relayPeerA').select_option(values[0])
        host.locator('#relayPeerB').select_option(values[1])
        host.get_by_role('button', name='Apply two-relay test').click()
        host.wait_for_function(
            "document.querySelector('#relayControlDetail').textContent.includes('Relay routing active')",
            timeout=30_000,
        )
        return values

    def forwarding_guest(self, guests):
        for guest in guests:
            text = guest.locator('#relayVolunteerCard small').inner_text()
            if 'forwarding to' in text:
                return guest
        return None

    def assert_no_page_errors(self):
        self.assertEqual(self.page_errors, {name: [] for name in self.page_errors})

    def test_opt_out_during_manual_hold_stops_forwarding_and_recovers(self):
        host, guests, _invite = self.create_room(['guest1', 'guest2', 'guest3'])
        self.start_capture(host, guests)
        self.apply_two_relay_route(host)

        deadline = time.monotonic() + 20
        relayed = False
        while time.monotonic() < deadline:
            relayed = any(
                guest.locator('#stageTitle').inner_text() == 'The screen is being relayed'
                for guest in guests
            )
            if relayed:
                break
            time.sleep(0.2)
        self.assertTrue(relayed, 'a guest did not receive the relay stream')
        self.wait_for_all_decoded(guests)

        # Manual routing holds automatic changes for 30 seconds. Opt-out must
        # still stop this relay locally and trigger an urgent host replan.
        relay = self.forwarding_guest(guests)
        self.assertIsNotNone(relay, 'no guest was assigned as a relay')
        relay.locator('#relayConsentCheckbox').uncheck()
        host.wait_for_function(
            "!document.querySelector('#relayControlDetail').textContent.includes('2 relays')",
            timeout=10_000,
        )
        relay.wait_for_function(
            "document.querySelector('#diagnosticsSummary').textContent.includes('aggregate send —')",
            timeout=15_000,
        )
        self.wait_for_all_decoded(guests, timeout=20_000)
        self.assertIn('not eligible to forward', relay.locator('#relayVolunteerCard small').inner_text())
        self.assert_no_page_errors()

    def test_guest_join_during_manual_hold_gets_added_to_topology(self):
        host, guests, invite = self.create_room(['guest1', 'guest2', 'guest3'])
        self.start_capture(host, guests)
        self.apply_two_relay_route(host)

        newcomer = self.open_page('guest4')
        newcomer.locator('.join-details summary').click()
        newcomer.locator('#joinLinkInput').fill(invite)
        newcomer.get_by_role('button', name='Join', exact=True).click()
        newcomer.wait_for_function(
            "document.querySelector('#statusTitle').textContent.includes('connected')",
            timeout=60_000,
        )
        host.wait_for_function(
            "document.querySelector('#diagnosticsSummary').textContent.includes('4 room peers')",
            timeout=60_000,
        )
        self.wait_for_decoded_video(newcomer, timeout=20_000)
        self.assert_no_page_errors()


if __name__ == '__main__':
    unittest.main(verbosity=2)
