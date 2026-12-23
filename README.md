# Voisin

**Use Voisin on a trusted private network.** Default HTTP does not keep files,
pairing codes or sessions confidential. For encrypted LAN connections, use
[HTTPS with a trusted host certificate](#encrypted-lan-transport-optional).
The host can read shared copies in either mode.

The host always chooses a session or all devices, even after a reload or
when only one guest remains. Compare the session markers on both devices.
Optional local names last only in this tab. The guest defaults to sharing
with the host and their own session. Replies retain the original audience.
Sending to everyone requires confirmation and includes future guests.

An optional time limit (15 minutes, 1 hour or 24 hours) applies to **new**
files only, from completion of each upload, by the host clock. Expiry
blocks new guest reads, not downloads already started. Restarting does
not reset the deadline. The host can still read or remove the shared copy;
clear-on-exit and session revocation can end access earlier. Start a new
exchange rather than replying to a timed one. Browser batches are pinned
to their starting session, even when another tab replaces the login cookie.
Older direct API clients omitting the recipient still send to all devices. The server checks listings,
progress, original bytes, range resumes, removal and both ZIP views. An expired
session cannot regain a restricted share by pairing again: ask the host to send
it again. The host can always access its own local copies. Do not downgrade
existing shared folders to older builds that do not understand recipients.

Disconnect ends that session, rotates the invitation and interrupts its HTTP
streams. Also forget a trusted computer to remove its persistent pairing.
Bytes already buffered, committed to storage or saved elsewhere cannot be
recalled. “Sent to this session” describes a complete server response to
this browser session, not a confirmed disk save. Verify the destination
before removing a copy.

On a guest browser, **Leave session** revokes that browser session on the host
and clears its Voisin cookies. It does not remove shared files, disconnect
other guests, rotate the host’s invitation or forget a favorite. The host can
still disconnect another session and rotate the code immediately.


Share files between computers and phones on a trusted local network. Windows and macOS hosts discover each other automatically. Pair computers by code, or scan the QR code to join from a phone.

[Download for macOS](https://github.com/anisayari/voisin-partage/releases/latest/download/Voisin-macOS.zip) · [Get the Windows project](https://github.com/anisayari/voisin-partage/archive/refs/heads/main.zip)

![The host dashboard with the file drop area and device pairing card](docs/media/desktop.png)

## Pair computers

![Pair devices showing two nearby computers, one temporary pairing and one saved favorite](docs/media/desktop-pairing.png)

1. Open **Pair devices** on both computers on the same trusted network. For new desktop pairings use 1.6.1 or later on both sides. A browser guest can still join using the host address and numeric code. Existing favorites do not need to be paired again.
2. Select the other computer. Compare both names **and the two groups of letters** in the corresponding row of each screen. Stop if anything differs. This pair mark is a visual aid, not encryption, proof of identity, the invitation code or the guest session number. Enter the eight-digit code displayed by the other host. Choose **Save as favorite** only to remember the authorization on both computers across restarts. Leave it unchecked for a temporary pairing.
3. Choose **Open exchanges** to open that computer’s shared files in a browser tab. Repeat for as many computers as you need. Each host keeps its own exchanges.
4. Offline favorites stay listed and are excluded from the available count. **Forget** revokes access to the local computer and requests removal on the other computer when reachable. Use **Pair again** to change a pairing.

Discovery uses signed UDP multicast announcements to 239.255.47.83 on port 47831 every three seconds. Entries time out after eleven seconds. Only the trusted IPv4 interface participates. Allow inbound UDP 47831 for discovery and TCP 47831 for transfers on the private network. If the network filters multicast, the host’s address and QR code still support browser pairing.

## From pairing to download

![A host pairs a second browser, sends two files, receives a reply, and downloads the exchange as a ZIP](docs/media/exchange.gif)

1. **Pair.** Open **Show QR code** on the host. Scan it on the other device, or open the displayed address and enter the eight-digit code.
2. **Send.** Drag one or more files onto the dashed **Drag & drop files here** area. When it turns green and shows **Drop to send**, release the files. You can also select **Choose files**. A batch starts one exchange. Either device can send first.
3. **Reply.** On the receiving device, select the curved reply arrow beside the exchange to add files. Keep the page open to see incoming files and transfer progress.
4. **Save.** Use the download arrow beside a file to save it directly. Exchanges with two or more files also have an archive icon for their ZIP. When at least two files are shared, the archive icon in the header downloads them all. Duplicate names get numbered inside the archive.

5. **Clean up.** Choose the trash icon and confirm to remove shared copies for everyone. Files already saved on your devices stay there. The host can remove any shared file. Paired browsers can remove files fully delivered during their session, including ZIP contents. A partial response grants no removal rights. Removing the last file clears the exchange.

## Interrupted transfers

The eight-digit invitation and QR code expire after ten minutes. Get a fresh invitation from the host if needed. Existing sessions stay connected when the code changes.

**Scanning again on a phone.** A QR code opens the host, not a specific
session. If this browser is still paired, Voisin keeps that session, its
private exchanges and any resumable uploads. A connection error alone never
starts a new session: use **Check connection again**. If the host needs a
new pairing, scan the current QR code or enter the current eight digits.

**Missing a file?** Another browser or a host restart can mean a different
session. Compare the number beside **Your session** with the host. Ask the
host to resend files shared only with an earlier session. Unfinished uploads
from that session cannot resume in the new one.

Voisin uses blocks up to 2 MiB. Before sending a multi-block file, the browser checks it locally once to remember its complete SHA-256. This first step can take time on a slow disk. Transient errors are retried automatically.

- **Pause this file** pauses just that upload. Leave the tab open to **Resume sending** without choosing the file again. A block already received by the host may still finish. Other files in a batch can continue.
- **After reloading the page:** in **Unfinished transfers**, select **Choose original**. The host must have acknowledged at least one block, and you must still be in the same browser session on the same host. Voisin checks the source again. A changed file is refused even if the name, length and first blocks match. Only missing blocks are sent. The original shared name and recipients stay fixed, even if the local file was renamed. The host never asks the browser to keep access to a folder.
- **Discard** removes that unfinished copy from the host, not a local original or a completed exchange. You can dismiss a paused row to see the unfinished copy after the next refresh. After 20 minutes of inactivity, disconnection or a restart of the host, start a new upload. Merely viewing or reselecting a file does not reset its timer.
- The host limits unfinished uploads to three per session and 24 overall, accepts eight simultaneous blocks and checks for 32 MiB of free space beyond the incoming block. Older clients without a full upfront digest cannot recover after a page reload.

Voisin verifies each block and rechecks the completed file on disk against the sender's SHA-256 before sharing. A lost final acknowledgement can be replayed without creating a duplicate within the receipt window. Use **Check saved copy** to compare a downloaded file with the host’s record. The selected file is read locally in blocks. Neither the file nor its hash is sent to the server by this check. On a mismatch, keep the shared copy. This comparison does not grant deletion rights. Older exchanges may lack a recorded digest. The integrity check does not encrypt a connection or authenticate the host. Use a trusted network.

**Sent to this session** means the host finished sending the complete response. Check the saved file on your device before removing the shared copy. Single-file downloads support byte ranges for clients that can resume them.

<img src="docs/media/mobile-exchange.png" width="300" alt="Mobile exchange with inline reply, download, ZIP and cleanup icons beside the files">

![The dashed drop zone turns green and shows “Release to send 2 files” when two files are dragged over it.](docs/media/drop-zone.gif)

The walkthrough uses two isolated browser sessions and sample files. The pairing code shown in the images has expired.

### Find a shared file

In **Exchanges**, search names with words in any order. For example, `12 facade .pdf` finds
`Façade est — détail 12.pdf`. Voisin filters the current listing in the browser, without
reading file contents, sending the search terms or storing them.

- **Received** means shared from another device, not downloaded. **Sent here**
  filters for complete downloads served to this browser session, including ZIP
  contents. **No delivery recorded here** means no such response was recorded
  for this session. Neither state tells you whether another session downloaded
  the file or a copy was saved.
- Combine source and delivery filters. Compare individual timestamps and exact byte
  counts in the results, or sort by name, size or date. All names are searched before
  showing the first 40 matches. Use the button below the list to show more.
- In the search field, **Enter** focuses the first match without downloading it;
  **Escape** resets the filters. **Show exchange** jumps to that specific file in its
  complete exchange. **Back to results** restores the search. Exchange actions such as
  reply, ZIP and cleanup are not offered on partial results.

## Install

| Host | First launch | Desktop controls |
| --- | --- | --- |
| Windows | Install Node.js 22 or later. Extract the project ZIP and double-click **Open Voisin.cmd**. The first launch installs dependencies, builds the tray app and adds Voisin to Start. | Click the purple arrows near the clock. The icon may be under **Show hidden icons**. |
| macOS 13 or later | Extract **Voisin-macOS.zip**, move **Voisin.app** to **Applications** and open it. The download includes the runtime for Intel and Apple Silicon. | Click the arrows in the menu bar. On your home network, select **Trust this home network…** to enable sharing. |
| Phone or another computer | Join the same network and open the host’s invitation in a browser. | Send, reply and download from the web interface. |

Both desktop menus can show the QR code, open the web interface, turn sharing on or off, and toggle **Launch at login**. Login launch is off by default. After setup, local transfers work offline. The macOS app is ad-hoc signed and has not been notarized by Apple.

On Windows, after installing dependencies you can also run `powershell.exe -NoProfile -File .\windows\start.ps1 -LaunchAtLogin` from the project directory. This builds and launches the tray app and registers one **Voisin Partage** shortcut in your Windows Startup folder, replacing the older VoisinPartage Run entry. Uncheck **Launch at login** in the tray menu to disable it. The app starts in the background when you sign in, not before sign-in. If you have turned sharing off in the menu, turn it back on to accept transfers.

## Network access

- **Windows:** Voisin opens its LAN port on the selected private IPv4 address when Windows marks the network **Private**. On a Public, Domain or unknown profile, only the host can open the interface.
- **macOS:** Voisin remembers the home network you explicitly trust, using the interface, local address and router IP and hardware address. An address change may require approval again. **Forget trusted network** revokes that approval.
- **Pairing:** All paired devices can read unrestricted exchanges. Restricted exchanges are available only to the host and the selected guest session. LAN traffic uses HTTP unless HTTPS is configured. Browser sessions expire after 24 hours or a server restart. Favorite computers use their saved identity to open a fresh session. Only the host sees the QR code and management controls.
- **Network changes:** When the monitor detects loss of trust, Voisin closes the LAN listener, interrupts remote transfers, revokes remote sessions and rotates the pairing code. A silent probe loses authorization after 6.5 seconds. If the network is not ready at login or the old interface goes away, Voisin retries automatically when a trusted network is available. An explicit `VOISIN_IP` keeps the address pinned.

## Encrypted LAN transport (optional)

Use this mode with a **trusted private network** and a certificate issued for the host's LAN IP. It does not change Windows network profiles, Mac trust decisions, browser trust stores, login items or firewall settings. The local tray still talks to `http://127.0.0.1:<port>`.

1. Choose a stable IPv4 address. Obtain a server certificate for that **IP Subject Alternative Name** from an authority trusted by the joining browsers. Store the PEM certificate chain (leaf first) and matching private key **outside the project and sharing folders**. Limit access to the key to the account running Voisin.
2. Start the server with both file paths. For desktop pairing, supply the root PEM trusted for **other** Voisin computers if the default Node trust store does not include it. Example for the foreground server in PowerShell; adjust paths and address:
   ```powershell
   $env:VOISIN_IP = '192.168.1.20'
   $env:VOISIN_TLS_CERT = 'C:\private\voisin-chain.pem'
   $env:VOISIN_TLS_KEY = 'C:\private\voisin-key.pem'
   $env:VOISIN_TLS_CA = 'C:\private\home-lan-root.pem'
   node server.js
   ```
3. Check every time that the host displays **HTTPS on the local network** and the invitation starts with `https://`. Scan the QR code or type that exact address. If the browser shows a certificate warning, stop and check its trust store, the date and the address. Do not ignore the warning. The peer CA file configures Node's outbound desktop pairing requests, not browsers.
4. Save the settings in the launch environment if you need HTTPS at each start. The check is per process: **without any TLS variables, a later launch uses plain HTTP**. Renew before the expiry shown on the host. Restart after changing certificates. Incomplete settings fail at startup. A valid certificate that doesn't cover the active IP leaves sharing local only, with no HTTP fallback.

HTTPS mode uses separate [host-only secure cookies](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie#cookie_prefixes) and a separate favorites list. Pair computers again after changing mode. Only peers in the same mode appear online. Forgetting a favorite revokes that mode's pairing only. UDP presence announcements (including the computer name and identity) are still visible on the LAN. Files are readable on the host and are **not encrypted at rest by Voisin**. HTTPS does not verify the person who entered a pairing code; still check the session number and recipient.

Implementation notes: [certificate IP matching](https://nodejs.org/docs/latest-v22.x/api/crypto.html#x509checkipip), [TLS verification](https://nodejs.org/docs/latest-v22.x/api/tls.html#tlsconnectoptions-callback) and [HTTPS client options](https://nodejs.org/api/https.html#httpsrequestoptions-callback). Tests generate disposable keys with OpenSSL; nothing is added to a trust store.

## Storage

Files are stored under `~/Downloads/Voisin` on the host. Each upload has its own directory, with a shared copy under `contenu/` and its metadata in `info.json`.

On the host, **Clear shared copies when Voisin stops** is available under **Exchanges**. With this setting on, quitting Voisin or stopping sharing deletes the shared copies for every device. Save any received files you need elsewhere first. The originals you sent, files saved elsewhere, paired favorites and login preferences are preserved. Closing a browser tab or refreshing the page leaves the session running.

The host remembers this choice for the selected upload directory in `storage.json` in its private configuration directory. If Voisin is interrupted, the next startup clears old exchanges before accepting requests. Voisin only removes files identified by upload records. Unrecognized files and links are left alone. Check the sharing folder if Voisin reports a cleanup warning. Hosts that have never enabled this option keep their exchanges across restarts.

## Development

For an optional invitation and receiver check, run `python test/reception-ui.py` with Python 3.11+,
Playwright and Chromium (or set `RECEPTION_CHROMIUM` to an existing Chromium executable).
It exercises the shipped HTML, CSS and JavaScript with simulated session responses
and synthetic metadata in an offline browser. It does not start Voisin, pair
devices, or send, read or download shared files.

From the repository root, run `npm ci`, then `npm start` to launch the foreground server. Open the loopback address printed in the terminal. Run `npm test` for transfer, session and network-isolation checks. The tests use two loopback addresses. On macOS, the CI workflow adds the second one with `sudo ifconfig lo0 alias 127.0.0.2`.

Each installation keeps its desktop identity and favorite public keys in the user’s .voisin configuration directory. Pairing codes are never stored. The desktop menus use TCP port 47831. The command-line server also accepts these environment variables.

| Variable | Purpose |
| --- | --- |
| `VOISIN_IP` | Select a private IPv4 address on the host. |
| `VOISIN_PORT` | Choose the TCP port. |
| `VOISIN_CONFIG_DIR` | Choose a private directory for this instance’s identity and favorites. |
| `VOISIN_DIR` | Choose a dedicated upload directory. |
| `VOISIN_TLS_CERT` | PEM server certificate chain for HTTPS on the LAN. |
| `VOISIN_TLS_KEY` | Path to the matching unencrypted PEM key, readable only by the server account. |
| `VOISIN_TLS_CA` | Optional PEM trust bundle for outbound HTTPS pairing in place of Node's default roots. |

To rebuild the Mac app from source on macOS, install Node.js and the Apple developer tools, then run `npm ci` and `bash macos/build.sh`.
