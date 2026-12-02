# Voisin

Share files between computers and phones on a trusted local network. Windows and macOS hosts discover each other automatically. Pair computers by code, or scan the QR code to join from a phone.

[Download for macOS](https://github.com/anisayari/voisin-partage/releases/latest/download/Voisin-macOS.zip) · [Get the Windows project](https://github.com/anisayari/voisin-partage/archive/refs/heads/main.zip)

![The host dashboard with the file drop area and device pairing card](docs/media/desktop.png)

## Pair computers

![Pair devices showing two nearby computers, one temporary pairing and one saved favorite](docs/media/desktop-pairing.png)

1. Start Voisin 1.4 or later on each computer on the same trusted network. **Pair devices** beside **Host computer** shows the number of other online Voisin instances. Open it to see their names and addresses.
2. Select a computer and enter the eight-digit code from its host page. Choose **Save as favorite** to remember the authorization on both computers across restarts. Leave it unchecked for a temporary pairing.
3. Choose **Open exchanges** to open that computer’s shared files in a browser tab. Repeat for as many computers as you need. Each host keeps its own exchanges.
4. Offline favorites stay listed and are excluded from the available count. **Forget** revokes access to the local computer and requests removal on the other computer when reachable. Use **Pair again** to change a pairing.

Discovery uses signed UDP multicast announcements to 239.255.47.83 on port 47831 every three seconds. Entries time out after eleven seconds. Only the trusted IPv4 interface participates. Allow inbound UDP 47831 for discovery and TCP 47831 for transfers on the private network. If the network filters multicast, the host’s address and QR code still support browser pairing.

## From pairing to download

![A host pairs a second browser, sends two files, receives a reply, and downloads the exchange as a ZIP](docs/media/exchange.gif)

1. **Pair.** Open **Show QR code** on the host. Scan it on the other device, or open the displayed address and enter the eight-digit code.
2. **Send.** Drag one or more files onto the dashed **Drag & drop files here** area. When it turns green and shows **Drop to send**, release the files. You can also select **Choose files**. A batch starts one exchange. Either device can send first.
3. **Reply.** On the receiving device, select the curved reply arrow beside the exchange to add files. Keep the page open to see incoming files and transfer progress.
4. **Save.** Use the download arrow beside a file to save it directly. Exchanges with two or more files also have an archive icon for their ZIP. When at least two files are shared, the archive icon in the header downloads them all. Duplicate names get numbered inside the archive.

5. **Clean up.** Clicking a trash icon immediately removes the shared copies from Voisin for everyone. Files already saved on your devices stay there. The host can remove any shared file. Paired browsers can remove the files they downloaded during their session, including ZIP contents. Removing the last file clears the exchange.

<img src="docs/media/mobile-exchange.png" width="300" alt="Mobile exchange with inline reply, download, ZIP and cleanup icons beside the files">

![The dashed drop zone turns green and shows “Release to send 2 files” when two files are dragged over it.](docs/media/drop-zone.gif)

The walkthrough uses two isolated browser sessions and sample files. The pairing code shown in the images has expired.

## Install

| Host | First launch | Desktop controls |
| --- | --- | --- |
| Windows | Install Node.js 22 or later. Extract the project ZIP and double-click **Open Voisin.cmd**. The first launch installs dependencies, builds the tray app and adds Voisin to Start. | Click the purple arrows near the clock. The icon may be under **Show hidden icons**. |
| macOS 13 or later | Extract **Voisin-macOS.zip**, move **Voisin.app** to **Applications** and open it. The download includes the runtime for Intel and Apple Silicon. | Click the arrows in the menu bar. On your home network, select **Trust this home network…** to enable sharing. |
| Phone or another computer | Join the same network and open the host’s invitation in a browser. | Send, reply and download from the web interface. |

Both desktop menus can show the QR code, open the web interface, turn sharing on or off, and toggle **Launch at login**. Login launch is off by default. After setup, local transfers work offline. The macOS app is ad-hoc signed and has not been notarized by Apple.

## Network access

- **Windows:** Voisin opens its LAN port on the selected private IPv4 address when Windows marks the network **Private**. On a Public, Domain or unknown profile, only the host can open the interface.
- **macOS:** Voisin remembers the home network you explicitly trust, using the interface, local address and router IP and hardware address. An address change may require approval again. **Forget trusted network** revokes that approval.
- **Pairing:** Every paired device can see and download **all exchanges**. Files travel over plain HTTP, so use a trusted network. Browser sessions expire after 24 hours or a server restart. Favorite computers use their saved identity to open a fresh session. Only the host sees the QR code and management controls.
- **Network changes:** When the monitor detects loss of trust, Voisin closes the LAN listener, interrupts remote transfers, revokes remote sessions and rotates the pairing code. A silent probe loses authorization after 6.5 seconds. After switching network adapters, turn sharing off and on to select the new interface.

## Storage

Files are stored under `~/Downloads/Voisin` on the host. Each upload has its own directory, with the original file under `contenu/` and its metadata in `info.json`. Interrupted shutdowns can leave temporary `.part-` directories that can be removed while the server is stopped.

## Development

From the repository root, run `npm ci`, then `npm start` to launch the foreground server. Open the loopback address printed in the terminal. Run `npm test` for transfer, session and network-isolation checks. The tests use two loopback addresses. On macOS, the CI workflow adds the second one with `sudo ifconfig lo0 alias 127.0.0.2`.

Each installation keeps its desktop identity and favorite public keys in the user’s .voisin configuration directory. Pairing codes are never stored. The desktop menus use TCP port 47831. The command-line server also accepts these environment variables.

| Variable | Purpose |
| --- | --- |
| `VOISIN_IP` | Select a private IPv4 address on the host. |
| `VOISIN_PORT` | Choose the TCP port. |
| `VOISIN_CONFIG_DIR` | Choose a private directory for this instance’s identity and favorites. |
| `VOISIN_DIR` | Choose a dedicated upload directory. |

To rebuild the Mac app from source on macOS, install Node.js and the Apple developer tools, then run `npm ci` and `bash macos/build.sh`.
