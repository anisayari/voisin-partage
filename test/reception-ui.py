"""Exercise the shipped browser UI with metadata only; no server or file operations.

Run with Python 3.11+ and Playwright's Chromium. RECEPTION_CHROMIUM may
point to an existing Chromium executable instead of Playwright's default.
"""

import json
import os
import unittest
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


ORIGIN = "https://reception.example.test"
SCREEN = (1500, 900)
MOBILE = (320, 568)
PUBLIC = Path(__file__).resolve().parents[1] / "public"
ASSETS = {
    "/": ("index.html", "text/html"),
    "/style.css": ("style.css", "text/css"),
    "/app.js": ("app.js", "text/javascript"),
    "/recovery.js": ("recovery.js", "text/javascript"),
}
STUBS = {
    "/pairing.js": "export function updatePeers() {}",
    "/verify.js": "export function createVerifier() { return {open: fixture.block, close() {}, update() {}}; }",
    "/upload.js": "export function upload(...args) { return (fixture.upload || fixture.block)(...args); }",
}
SETUP = r"""
(() => {
  const block = () => { fixture.forbidden++; throw Error('Unexpected non-reading action'); };
  const fixture = window.fixture = {
    sessionId: 'fixture', pending: [], states: [], ...SCENARIO,
    forbidden: 0, pulls: 0, writes: [], calls: [], block,
    async refresh(files) {
      this.files = files;
      if (!this.tick) throw Error('No scheduled refresh');
      await this.tick();
    }
  };
  // No real pairing, activity, browser storage, user selections or downloads.
  window.fetch = async (url, opts = {}) => {
    const target = new URL(url.url || url, location.href);
    const method = opts.method || url.method || 'GET';
    const headers = new Headers(opts.headers);
    if (location.hash || target.origin !== location.origin || target.search || target.hash || opts.body) block();
    fixture.calls.push(method + ' ' + target.pathname);
    // Only an explicitly scripted, synthetic invitation may be consumed.
    if (method === 'POST' && target.pathname === '/api/pair' && fixture.pair) {
      const {code, status = 200, error} = fixture.pair;
      if (headers.get('X-Voisin') !== '1' || headers.get('X-Voisin-Code') !== code) block();
      fixture.pair = null;
      if (!status) throw new TypeError('Response lost');
      return Response.json(status === 200 ? {ok: true} : {error}, {status});
    }
    if (method === 'POST' && fixture.peerAction && target.pathname === fixture.peerAction) {
      if (headers.get('X-Voisin') !== '1' || headers.get('X-Voisin-Code') !== '12345678') block();
      fixture.peerAction = null;
      return Response.json({ok:true});
    }
    if (method !== 'GET' || target.pathname !== '/api/state' || headers.has('X-Voisin-Code')) block();
    fixture.pulls++;
    let status = fixture.states.shift() ?? 200;
    if (status === 'hold') status = await new Promise(resolve => { fixture.releaseState = resolve; });
    if (!status) throw new TypeError('Offline');
    if (status !== 200) return Response.json({}, {status});
    return Response.json({
      onPC: !!fixture.guests, device: 'here', sessionId: fixture.sessionId, guests: fixture.guests || [],
      accessLimits: true, computers: fixture.computers || [], computerName: fixture.computerName || 'Local',
      files: fixture.files, uploads: [], downloads: [], pending: fixture.pending
    });
  };
  window.WebSocket = window.EventSource = window.XMLHttpRequest = class { constructor() { block(); } };
  navigator.sendBeacon = window.open = window.confirm = block;
  for (const key of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(window, key, { value: {
      getItem() { return null; },
      setItem(name, value) { fixture.writes.push({ name, value }); },
      removeItem: block, clear: block
    }});
  }
  const schedule = window.setTimeout;
  window.setTimeout = (fn, delay, ...args) => {
    if (fn.name === 'tick') { fixture.tick = fn; return 0; }
    return schedule(fn, delay, ...args);
  };
})();
"""

# Opt in per test. The browser only sees file-shaped metadata. The real upload
# module is never served; a request to any transfer endpoint fails the test.
SENDER = r"""
() => {
  const f = fixture;
  f.attempts = [];
  f.prompts = [];
  f.answers = [];
  window.confirm = text => {
    f.prompts.push(text);
    if (!f.answers.length) f.block();
    return f.answers.shift();
  };
  f.drop = name => {
    const event = new Event('drop', {bubbles:true, cancelable:true});
    Object.defineProperty(event, 'dataTransfer', {value:{types:['Files'], files:[{name, size:32}]}});
    document.getElementById('drop').dispatchEvent(event);
  };
  f.upload = async (job, update, signal) => {
    signal.throwIfAborted();
    f.attempts.push({name:job.resume?.name || job.file.name, exchange:job.exchange,
      session:job.session, recipient:job.recipient});
    if (f.hold) {
      f.hold = false;
      await new Promise((resolve, reject) => {
        f.finish = resolve;
        signal.addEventListener('abort', () => reject(signal.reason), {once:true});
      });
    }
  };
}
"""


def record(key, name, *, group=None, mine=False, sent=False, minute=0, size=741_820, proof=True):
    instant = datetime(2026, 3, 16, 17, 34, 25, tzinfo=timezone.utc) - timedelta(minutes=minute)
    entry = {
        "id": key, "exchange": group or key, "name": name, "size": size,
        "source": "Phone" if mine else "PC", "device": "here" if mine else "elsewhere",
        "downloaded": sent, "date": instant.isoformat(),
    }
    if proof:
        entry["sha256"] = "ab" * 32
    return entry


@contextmanager
def chromium():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            headless=True,
            executable_path=os.getenv("RECEPTION_CHROMIUM"),
            args=["--disable-background-networking", "--disable-component-update", "--disable-gpu",
                  "--disable-sync", "--host-resolver-rules=MAP * ~NOTFOUND"],
        )
        try:
            yield browser
        finally:
            browser.close()


@contextmanager
def inbox(browser, files, size=SCREEN, *, fragment="", scenario=None):
    context = browser.new_context(
        viewport=dict(zip(("width", "height"), size)), service_workers="block", offline=True,
        reduced_motion="reduce", accept_downloads=False, locale="en-GB", timezone_id="UTC",
    )
    unexpected = []

    def serve(route):
        req = route.request
        url = urlsplit(req.url)
        if req.method == "GET" and url.scheme + "://" + url.netloc == ORIGIN and not url.query:
            if url.path in ASSETS:
                name, mime = ASSETS[url.path]
                return route.fulfill(body=(PUBLIC / name).read_bytes(), content_type=mime + "; charset=utf-8")
            if url.path == "/pairing.js" and (scenario or {}).get("computers"):
                return route.fulfill(body=(PUBLIC / "pairing.js").read_bytes(), content_type="text/javascript; charset=utf-8")
            if url.path in STUBS:
                return route.fulfill(body=STUBS[url.path], content_type="text/javascript")
            if url.path == "/favicon.ico":
                return route.fulfill(status=204, body="")
        unexpected.append("request")
        return route.abort()

    context.route("**/*", serve)
    page = context.new_page()
    page.set_default_timeout(12_000)
    for event in ("download", "filechooser", "pageerror", "popup"):
        page.on(event, lambda *_, name=event: unexpected.append(name))
    page.add_init_script(script=SETUP.replace("SCENARIO", json.dumps({"files": files, **(scenario or {})})))
    try:
        page.goto(ORIGIN + ("/#" + fragment if fragment else ""), wait_until="load", timeout=40_000)
        page.wait_for_function("() => !!window.fixture.tick")
        if not scenario:
            expect(page.locator("#room")).to_be_visible()
        yield page
        if unexpected or page.evaluate("fixture.forbidden"):
            raise AssertionError((unexpected, page.evaluate("fixture.forbidden")))
    finally:
        context.unroute_all(behavior="wait")
        context.close()


def refresh(page, files):
    page.evaluate("files => fixture.refresh(files)", files)


def examples():
    return [
        record("east12", "Façade est — détail 12.pdf", group="atelier", size=2_215_034),
        record("south", "Façade sud — coupe A.pdf", group="plan", sent=True, minute=12, size=1_523_150),
        record("note", "Compte rendu — atelier.pdf", group="atelier", mine=True, minute=20),
        record("east9", "Façade est — détail 9.pdf", group="atelier", minute=45, size=2_215_032),
        record("west", "Façade ouest — vue depuis le jardin.pdf", minute=50, size=1_311_520),
        record("old", "Façade est — détail 12.pdf", group="plan", sent=True, minute=120, size=2_215_035),
        record("roof", "Fenêtre de toit — détail 7.jpg", mine=True, sent=True, minute=150),
        record("faq", "Façade — éclairage.pdf", mine=True, minute=190),
        record("list", "Points à valider.csv", group="plan", proof=False, minute=270),
    ]


def search(page, text="facade .pdf", source="received", delivery=""):
    page.locator("#file-query").fill(text)
    page.locator("#file-source").select_option(source)
    page.locator("#file-delivery").select_option(delivery)


def visible_ids(page):
    return page.locator("#threads .file-line:visible").evaluate_all(
        "rows => rows.map(row => row.id.slice('shared-file-'.length))"
    )


class ReceiverUI(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.browser = cls.enterClassContext(chromium())

    def open(self, files=None, size=SCREEN, **options):
        return self.enterContext(inbox(self.browser, examples() if files is None else files, size, **options))

    def sender(self, **scenario):
        page = self.open([], scenario={"sessionId": "1234abcd-session", **scenario})
        page.evaluate(SENDER)
        return page

    def computers(self, size=MOBILE):
        phones = [{"id": key, "mark": mark, "name": "Same name", "address": key + ".test:81",
                   "online": True, "favorite": False, "paired": False}
                  for key, mark in [("a", "ALFA-HEEL"), ("b", "BETA-PLAN")]]
        page = self.open([], size, scenario={"guests": [], "computers": phones})
        page.locator("#peer-menu").press("Enter")
        return page

    def test_comparison_is_explicit_and_never_automatically_persists_both_computers(self):
        page = self.computers()
        expect(page.locator("#peer-form")).to_be_hidden()
        for mark, key, action in [("ALFA-HEEL", "a", "once"), ("BETA-PLAN", "b", "favorite")]:
            page.get_by_role("button", name="Pair · Same name · " + mark).press("Enter")
            check = page.locator("#peer-matches")
            expect(check).to_be_focused()
            expect(page.locator("#compare-local")).to_have_text("Local")
            expect(page.locator("#compare-mark")).to_have_text(mark)
            expect(check).not_to_be_checked()
            expect(page.locator("#peer-favorite")).not_to_be_checked()
            page.locator("#peer-pin").fill("12345678")
            page.locator("#peer-submit").press("Enter")
            expect(check).to_be_focused()
            check.press("Space")
            if action == "favorite":
                page.locator("#peer-favorite").press("Space")
            page.evaluate("action=>{fixture.peerAction=action}", "/api/peers/" + key + "/" + action)
            page.locator("#peer-submit").press("Enter")
            expect(page.locator("#peer-feedback")).to_contain_text(mark)
            expect(page.locator("#peer-form")).to_be_hidden()
            self.assertIsNone(page.evaluate("fixture.peerAction"))

    def test_peer_changes_and_ambiguous_marks_clear_the_first_comparison(self):
        page = self.computers()
        page.get_by_role("button", name="Pair · Same name · ALFA-HEEL").press("Enter")
        page.locator("#peer-matches").press("Space")
        page.locator("#peer-pin").fill("12345678")
        page.evaluate("fixture.computers[0].address='new.test:81'")
        page.locator("#peer-submit").press("Enter")
        expect(page.locator("#peer-feedback")).to_contain_text("changed")
        expect(page.locator("#peer-pin")).to_have_value("")
        expect(page.locator("#peer-matches")).not_to_be_checked()
        page.evaluate("fixture.computers[0].mark=fixture.computers[1].mark")
        refresh(page, [])
        page.locator("#peer-list button").first.press("Enter")
        expect(page.locator("#peer-feedback")).to_contain_text("No unique pair mark")
        expect(page.locator("#peer-form")).to_be_hidden()

    def test_host_always_chooses_even_after_losing_a_target_and_reloading(self):
        page = self.open([], MOBILE, scenario={"guests": ["12345678-bbbb"]})
        def verify():
            expect(page.locator("#choose")).to_be_disabled()
            self.assertNotEqual(page.locator("#recipient").input_value(), "")
        verify()
        page.evaluate("fixture.guests.push('12345678-aaaa')")
        refresh(page, [])
        for field in page.locator("#guests input").all():
            field.fill("Phone")
        page.locator("#recipient").select_option("12345678-aaaa")
        page.locator("#read-limit").select_option("15")
        expect(page.locator("#recipient-warning")).to_contain_text("aaaa (Phone)")
        expect(page.locator("#recipient-warning")).to_contain_text("15 min")
        expect(page.locator("#choose")).to_be_enabled()
        page.evaluate("fixture.guests.pop()")
        refresh(page, [])
        verify()
        page.reload()
        expect(page.locator("#my-session")).to_contain_text("(1)")
        verify()

    def test_paused_send_to_everyone_needs_fresh_consent_without_losing_the_job(self):
        page = self.sender()
        page.locator("#recipient").select_option("")
        page.evaluate("fixture.answers.push(true, false, true); fixture.hold = true; fixture.drop('Map.pdf')")
        page.wait_for_function("() => !!fixture.finish")
        audience = "All paired devices, including future guests"
        expect(page.locator("#outgoing")).to_contain_text(audience)
        page.get_by_role("button", name="Pause this file").press("Enter")
        page.locator("#recipient").select_option("1234abcd-session")
        expect(page.locator("#errors")).to_contain_text(audience)
        resume = page.get_by_role("button", name="Resume sending · Map.pdf · " + audience)
        resume.press("Enter")
        expect(resume).to_be_focused()
        self.assertEqual(len(page.evaluate("fixture.attempts")), 1)
        prompt = page.evaluate("fixture.prompts[1]")
        self.assertIn("Map.pdf", prompt)
        self.assertIn("all paired devices, including future guests", prompt)
        resume.press("Enter")
        expect(page.locator("#outgoing")).to_contain_text("1 file verified on host")
        expect(page.locator("#errors li")).to_have_count(0)
        first, second = page.evaluate("fixture.attempts")
        self.assertEqual(first["recipient"], "")
        self.assertEqual(first, second)
        self.assertEqual(page.evaluate("fixture.prompts[2]"), prompt)

    def test_private_resume_ignores_a_new_all_device_selection(self):
        page = self.sender()
        page.evaluate("fixture.hold = true; fixture.drop('Private.pdf')")
        page.wait_for_function("() => !!fixture.finish")
        page.get_by_role("button", name="Pause this file").click()
        page.locator("#recipient").select_option("")
        expect(page.locator("#errors")).to_contain_text("Host + session 1234abcd")
        page.get_by_role("button", name="Resume sending").click()
        expect(page.locator("#outgoing")).to_contain_text("1 file verified on host")
        first, second = page.evaluate("fixture.attempts")
        self.assertEqual(first["recipient"], "1234abcd-session")
        self.assertEqual(first, second)
        self.assertEqual(page.evaluate("fixture.prompts"), [])

    def test_reselected_original_confirms_the_saved_name_and_all_devices(self):
        page = self.sender(pending=[{"id": "p", "name": "Original.pdf", "size": 32, "offset": 16, "secondsLeft": 120}])
        page.evaluate("""() => {
          fixture.answers.push(false, true);
          const input = document.querySelector('#unfinished input');
          Object.defineProperty(input, 'files', {value:[{name:'Renamed.pdf', size:32}]});
          input.click = () => input.dispatchEvent(new Event('change'));
        }""")
        choose = page.get_by_role("button", name="Choose original · Original.pdf")
        choose.click()
        self.assertEqual(page.evaluate("fixture.attempts"), [])
        self.assertIn("Original.pdf", page.evaluate("fixture.prompts[0]"))
        self.assertIn("including future guests", page.evaluate("fixture.prompts[0]"))
        choose.click()
        expect(page.locator("#outgoing")).to_contain_text("1 file verified on host")
        self.assertEqual(page.evaluate("fixture.attempts.map(j => j.recipient)"), [""])

    def test_slow_state_does_not_block_or_parallelise_batches_or_report_stale_errors(self):
        page = self.sender()
        page.evaluate("fixture.states.push('hold'); fixture.drop('First')")
        page.wait_for_function("() => !!fixture.releaseState")
        expect(page.locator("#outgoing")).to_contain_text("1 file verified on host")
        page.evaluate("fixture.hold = true; fixture.drop('Second'); fixture.drop('Third')")
        page.wait_for_function("() => !!fixture.finish")
        names = "fixture.attempts.map(j => j.name)"
        self.assertEqual(page.evaluate(names), ["First", "Second"])
        page.evaluate("fixture.finish()")
        expect(page.locator("#outgoing")).to_contain_text("1 file verified on host")
        self.assertEqual(page.evaluate(names), ["First", "Second", "Third"])
        self.assertEqual(page.evaluate("fixture.calls"), ["GET /api/state"] * 2)
        refresh(page, [record("latest", "Latest.pdf")])
        page.evaluate("fixture.releaseState(0)")
        expect(page.locator("#shared-file-latest")).to_contain_text("Latest.pdf")
        expect(page.locator("#notice")).to_have_text("")
        self.assertEqual(page.evaluate(names), ["First", "Second", "Third"])

    def test_qr_first_visit_then_rescan_keeps_private_files_and_resumes(self):
        session = "1234abcd-session"
        qr = "00345678"
        first = self.open([], MOBILE, fragment=qr, scenario={
            "sessionId": session, "states": [401], "pair": {"code": qr},
        })
        calls = ["GET /api/state", "POST /api/pair", "GET /api/state"]
        self.assertEqual(first.evaluate("fixture.calls"), calls)
        expect(first.locator("#room-intro")).to_contain_text("New session")
        expect(first.locator("#my-session")).to_contain_text(session[:8])
        # Model the same authenticated browser returning with an exchange and
        # a partial upload. Any attempt to pair again is a forbidden action.
        page = self.open([dict(record("a", "Plan.pdf"), recipient=session)], MOBILE, fragment=qr, scenario={
            "sessionId": session,
            "pending": [{"id": "p", "recipient": session, "name": "Notes.pdf", "size": 20,
                         "offset": 10, "secondsLeft": 120}],
        })
        self.assertEqual(page.evaluate("fixture.calls"), ["GET /api/state"])
        self.assertEqual(page.evaluate("fixture.writes"), [])
        self.assertEqual(page.url, ORIGIN + "/")
        expect(page.locator("#room-intro")).to_contain_text("Keeping session " + session[:8])
        expect(page.locator("#my-session")).to_contain_text(session[:8])
        expect(page.locator("#shared-file-a")).to_contain_text("Plan.pdf")
        expect(page.get_by_role("button", name="Choose original · Notes.pdf")).to_be_enabled()
        page.locator("#session-help summary").press("Enter")
        expect(page.locator("#session-help small")).to_contain_text("not a particular session")
        expect(page.locator("#session-help small")).to_contain_text("ask the host")

    def test_qr_connection_failure_rechecks_without_pairing(self):
        for failure in (503, 0):
            page = self.open([], MOBILE, fragment="00000000", scenario={"states": [failure]})
            expect(page.locator("#pairing")).to_be_hidden()
            expect(page.locator("#notice")).to_contain_text("Could not check your session")
            page.locator("#retry-connection").press("Enter")
            expect(page.locator("#room")).to_be_visible()
            self.assertEqual(page.evaluate("fixture.calls"), ["GET /api/state"] * 2)

    def test_qr_lost_pair_response_does_not_submit_twice(self):
        page = self.open([], MOBILE, fragment="12345678", scenario={
            "states": [401], "pair": {"code": "12345678", "status": 0},
        })
        page.locator("#retry-connection").press("Enter")
        expect(page.locator("#room")).to_be_visible()
        self.assertEqual(page.evaluate("fixture.calls"), ["GET /api/state", "POST /api/pair", "GET /api/state"])

    def test_rejected_qr_allows_current_code_after_host_restart(self):
        rejected = "Incorrect code. Check the code on the host computer."
        page = self.open([], MOBILE, fragment="01234567", scenario={
            "states": [401, 401], "pair": {"code": "01234567", "status": 401, "error": rejected},
        })
        expect(page.locator("#notice")).to_have_text(rejected)
        expect(page.locator("#join-help")).to_contain_text("Restarting Voisin")
        expect(page.locator("#pin")).to_have_value("")
        page.evaluate("fixture.pair = {code: '00001234'}")
        page.locator("#pin").fill("00001234")
        page.locator("#pin").press("Enter")
        expect(page.locator("#room")).to_be_visible()
        expect(page.locator("#pin")).to_have_value("")
        self.assertEqual(page.evaluate("fixture.calls"), ["GET /api/state", "POST /api/pair"] * 2 + ["GET /api/state"])

    def test_manual_retry_after_expired_qr_keeps_session_started_in_another_tab(self):
        expired = "That code expired. Use the current code on the host computer."
        page = self.open([], MOBILE, fragment="01234567", scenario={
            "states": [401], "pair": {"code": "01234567", "status": 410, "error": expired},
        })
        expect(page.locator("#notice")).to_have_text(expired)
        page.locator("#pin").fill("00001234")
        page.locator("#pin").press("Enter")
        expect(page.locator("#room-intro")).to_contain_text("Keeping session")
        expect(page.locator("#pin")).to_have_value("")
        self.assertEqual(page.evaluate("fixture.calls"), ["GET /api/state", "POST /api/pair", "GET /api/state"])

    def test_missing_session_cookie_does_not_replay_invitation(self):
        page = self.open([], MOBILE, fragment="01234567", scenario={
            "states": [401, 401], "pair": {"code": "01234567"},
        })
        expect(page.locator("#pairing")).to_be_visible()
        expect(page.locator("#notice")).to_contain_text("cookies")
        self.assertEqual(page.evaluate("fixture.calls"), ["GET /api/state", "POST /api/pair", "GET /api/state"])

    def test_literal_local_search_without_storage_or_markup(self):
        name = "Fac\u0327ade  <img> — [v2.1]+.PDF"
        page = self.open(examples() + [record("literal", name)])
        pulls = page.evaluate("fixture.pulls")
        search(page, "  [v2.1]+    .pdf  FAÇADE  ")
        self.assertEqual(visible_ids(page), ["literal"])
        self.assertEqual(page.locator("#threads strong").text_content(), name)
        expect(page.locator("#threads img")).to_have_count(0)
        search(page, "facade 12")
        self.assertEqual(visible_ids(page), ["east12", "old"])
        expect(page.locator("#shared-file-east12 mark")).to_have_text(["Façade", "12"])
        # Metadata, including the displayed source, is not part of a name.
        search(page, "Host computer")
        expect(page.locator("#file-empty")).to_be_visible()
        expect(page.locator("#empty")).to_be_hidden()
        page.locator("#file-query").press("Escape")
        expect(page.locator("#file-query")).to_be_focused()
        expect(page.locator("#file-options")).to_be_hidden()
        self.assertEqual(page.evaluate("fixture.pulls"), pulls)
        self.assertEqual(page.evaluate("fixture.writes"), [])

    def test_source_and_delivery_are_independent_and_hide_bulk_actions(self):
        page = self.open()
        expect(page.locator("#download-all")).to_be_visible()
        expect(page.locator("#clean-all")).to_be_visible()
        search(page, "", delivery="sent")
        self.assertEqual(visible_ids(page), ["south", "old"])
        expect(page.locator("#file-results")).to_have_text("2 of 9 files")
        expect(page.locator("#file-meta-south")).to_contain_text("Sent to this session")
        expect(page.locator("#download-all")).to_be_hidden()
        expect(page.locator("#clean-all")).to_be_hidden()
        expect(page.locator("#threads a[href^='/zip/'], #threads .danger, #threads [data-action=reply]")).to_have_count(0)
        page.locator("#file-source").select_option("mine")
        self.assertEqual(visible_ids(page), ["roof"])
        page.locator("#file-delivery").select_option("unknown")
        self.assertEqual(visible_ids(page), ["note", "faq"])
        expect(page.locator("#file-meta-note")).to_contain_text("No delivery recorded here")
        page.locator("#file-reset").click()
        expect(page.locator("#download-all")).to_be_visible()
        expect(page.locator("#clean-all")).to_be_visible()
        expect(page.locator("#file-query")).to_be_focused()

    def test_delivery_is_specific_to_the_current_session_not_the_sender(self):
        item = record("shared", "All.pdf", sent=True)
        page = self.open([item], MOBILE, fragment="01234567")
        delivery = page.get_by_role("combobox", name="Delivery to this session")
        expect(delivery).to_have_attribute("aria-describedby", "delivery-help")
        expect(page.locator("#delivery-help")).to_contain_text("doesn’t confirm a saved copy")
        expect(page.locator("#threads .delivery")).to_have_text("Sent to this session")
        expect(page.locator("#threads .danger")).to_be_visible()
        delivery.select_option(label="Sent here")
        self.assertEqual(visible_ids(page), ["shared"])
        page.evaluate("fixture.sessionId = 'second-session'")
        refresh(page, [dict(item, downloaded=False)])
        expect(page.locator("#room-intro")).not_to_contain_text("fixture")
        expect(page.locator("#notice")).to_contain_text("resend missing files")
        expect(delivery).to_have_value("")
        expect(page.locator("#threads .delivery")).to_have_text("No delivery recorded here")
        expect(page.locator("#threads .danger")).to_have_count(0)
        expect(page.locator("#clean-all")).to_be_hidden()
        delivery.select_option(label="Sent here")
        self.assertEqual(visible_ids(page), [])

    def test_exact_copies_and_natural_sort(self):
        page = self.open()
        search(page)
        self.assertEqual(visible_ids(page), ["east12", "south", "east9", "west", "old"])
        for key, size in (("east12", "2,215,034 B"), ("old", "2,215,035 B")):
            item = page.locator("#shared-file-" + key)
            expect(item.locator("a[download]")).to_have_attribute("href", "/f/" + key)
            expect(item.locator("a[download]")).to_have_attribute("aria-describedby", "file-meta-" + key)
            expect(item.locator(".file-meta")).to_contain_text(size)
            expect(item.locator("time")).to_have_count(1)
        for choice, order in (
            ("oldest", ["old", "west", "east9", "south", "east12"]),
            ("name", ["east9", "east12", "old", "west", "south"]),
            ("size", ["old", "east12", "east9", "south", "west"]),
        ):
            page.locator("#file-order").select_option(choice)
            self.assertEqual(visible_ids(page), order)

    def test_keyboard_round_trip_to_exact_file_in_complete_exchange(self):
        page = self.open(size=MOBILE)
        search(page, "12 façade", delivery="sent")
        page.locator("#file-order").select_option("oldest")
        page.locator("#file-query").press("Enter")
        item = page.locator("#shared-file-old")
        expect(item).to_be_focused()
        page.keyboard.press("Tab")
        expect(item.locator(".check-copy")).to_be_focused()
        item.locator(".show-exchange").press("Enter")
        expect(page.locator("#exchange-plan #shared-file-old")).to_be_focused()
        expect(page.locator("#exchange-plan .file-line")).to_have_count(3)
        expect(page.locator("#file-options")).to_be_hidden()
        page.keyboard.press("Tab")
        expect(item.locator(".back-to-results")).to_be_focused()
        page.keyboard.press("Enter")
        expect(item.locator(".show-exchange")).to_be_focused()
        expect(page.locator("#file-query")).to_have_value("12 façade")
        expect(page.locator("#file-delivery")).to_have_value("sent")
        expect(page.locator("#file-source")).to_have_value("received")
        expect(page.locator("#file-order")).to_have_value("oldest")
        self.assertEqual(page.evaluate("fixture.writes"), [])

    def test_arrival_targets_newest_unread_not_newest_group(self):
        page = self.open([
            record("own", "Note.pdf", group="earlier", mine=True),
            record("recent", "Plan 2.pdf", group="current", minute=2),
            record("past", "Plan 1.pdf", group="earlier", minute=5),
        ])
        search(page, "absent")
        expect(page.locator("#arrival-text")).to_contain_text("Plan 2.pdf")
        page.locator("#arrival-open").press("Enter")
        expect(page.locator("#shared-file-recent")).to_be_focused()
        expect(page.locator("#arrival-text")).to_contain_text("Plan 1.pdf")
        # Only the existing read marker, never the active search or other group.
        self.assertEqual(page.evaluate("fixture.writes"), [{"name": "voisin-read", "value": '["recent"]'}])

    def test_refresh_preserves_controls_focus_and_disclosure_by_id(self):
        files = examples()
        page = self.open(files)
        for filtered in (False, True):
            if filtered:
                search(page, "12 facade")
            item = page.locator("#shared-file-old")
            item.locator("summary").press("Enter")
            expect(item.locator("details[open]")).to_have_count(1)
            item.locator("a[download]").focus()
            files = [record("new" + str(filtered), "Ajout.pdf", minute=-30)] + files
            refresh(page, files)
            expect(item.locator("a[download]")).to_be_focused()
            expect(item.locator("details[open]")).to_have_count(1)
            expect(page.locator("#shared-file-east12 details[open]")).to_have_count(0)
            item.locator("summary").press("Enter")
        page.locator("#shared-file-old a").focus()
        refresh(page, [row for row in files if row["id"] != "old"])
        expect(page.locator("#file-query")).to_be_focused()
        self.assertEqual(visible_ids(page), ["east12"])

    def test_filtered_empty_then_no_exchanges_then_new_arrival(self):
        page = self.open([record("a", "Plan.pdf")])
        search(page, "plan", delivery="unknown")
        page.locator("#shared-file-a summary").focus()
        refresh(page, [record("a", "Plan.pdf", sent=True)])
        expect(page.locator("#file-empty")).to_be_visible()
        expect(page.locator("#file-query")).to_be_focused()
        refresh(page, [])
        expect(page.locator("#file-empty")).to_be_hidden()
        expect(page.locator("#empty")).to_be_visible()
        refresh(page, [record("b", "Plan B.pdf")])
        expect(page.locator("#file-query")).to_have_value("plan")
        self.assertEqual(visible_ids(page), ["b"])
        refresh(page, [])
        page.locator("#file-reset").click()
        expect(page.locator("#file-finder")).to_be_hidden()
        expect(page.locator("#exchange-heading")).to_be_focused()

    def test_full_matching_before_paging_and_stable_focused_boundary(self):
        files = [record(f"n{i}", f"Atelier {i:03}.pdf", minute=i, group=f"set{i//4}") for i in range(83)]
        page = self.open(files, size=MOBILE)
        search(page, "atelier")
        expect(page.locator("#file-results")).to_have_text("83 of 83 files · 40 shown")
        self.assertEqual(len(visible_ids(page)), 40)
        page.locator("#file-more").press("Enter")
        expect(page.locator("#shared-file-n40")).to_be_focused()
        page.locator("#file-more").press("Enter")
        expect(page.locator("#shared-file-n80")).to_be_focused()
        expect(page.locator("#file-more")).to_be_hidden()
        page.locator("#shared-file-n82 .show-exchange").press("Enter")
        page.locator(".back-to-results").press("Enter")
        expect(page.locator("#shared-file-n82 .show-exchange")).to_be_focused()
        page.locator("#file-query").fill("082 atelier")
        self.assertEqual(visible_ids(page), ["n82"])
        page.locator("#file-query").fill("atelier")
        page.locator("#shared-file-n39 a").focus()
        refresh(page, [record("n", "Atelier — ajout.pdf", minute=-5)] + files)
        expect(page.locator("#shared-file-n39 a")).to_be_focused()
        self.assertEqual(len(visible_ids(page)), 80)

    def test_focus_when_a_listing_control_disappears(self):
        page = self.open()
        for control, remaining in (
            ("download-all", [record("single", "Plan.pdf")]),
            ("clean-all", [dict(item, downloaded=False) for item in examples()]),
            ("arrival-open", [record("own", "Index.pdf", mine=True)]),
            ("arrival-open", []),
        ):
            refresh(page, examples())
            page.locator("#" + control).focus()
            refresh(page, remaining)
            expected = "file-query" if remaining else "exchange-heading"
            self.assertEqual(page.evaluate("document.activeElement.id"), expected, control)

    def test_long_name_text_zoom_and_incomplete_metadata(self):
        name = "Carte — " + "pépinière" * 22 + " — 版本 04.pdf"
        unknown = record("missing", name, proof=False)
        for key in ("date", "size", "downloaded"):
            unknown.pop(key)
        page = self.open([unknown, record("known", "Carte — version 1.pdf")], size=MOBILE)
        search(page, "carte")
        page.locator("#file-order").select_option("oldest")
        self.assertEqual(visible_ids(page), ["known", "missing"])
        item = page.locator("#shared-file-missing")
        self.assertEqual(item.locator("strong").text_content(), name)
        for text in ("Size unknown", "Time unknown", "No delivery recorded"):
            expect(item.locator(".file-meta")).to_contain_text(text)
        expect(item.locator(".check-copy")).to_have_count(0)
        page.locator("#shared-file-known summary").press("Enter")
        for size in ("100%", "200%"):
            page.evaluate("size => document.documentElement.style.fontSize = size", size)
            self.assertTrue(page.locator(".library").evaluate(
                "el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth"
            ))


if __name__ == "__main__":
    unittest.main(verbosity=2)
