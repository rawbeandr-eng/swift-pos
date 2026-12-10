# SwiftPOS

A free, self-hosted retail & grocery point of sale. One codebase runs:

- **Offline as a desktop app** (Windows, macOS, Linux) with the server built in. No internet needed to sell.
- **Online as a web app** in any browser, for remote back-office access, extra registers, tablets and customer displays.

Total cost to run: **$0**. No subscriptions, no paid SaaS, no native database to install.

## Features

| Area | What you get |
|---|---|
| Register | Barcode/SKU scan (USB scanners work as keyboards), search, categories, custom items, % or amount discounts, held sales, cash/card/mobile tender with quick-cash buttons and change due, F2/F12 shortcuts |
| Back office | Dashboard with live sales feed, sales history with void + CSV export, products CRUD + CSV import/export, employees, roles & per-permission control, password resets, settings, database backup |
| Time clock | PIN-based clock in/out on any device, shift and weekly hours shown to the employee, admin editing of entries, payroll with weekly overtime (1.5×) and CSV export |
| Customer display | Second monitor (auto full-screen in the desktop app) or any tablet browser. Live items, discount, tax and total; idle full-screen slideshow of admin-uploaded images/videos; 5-second thank-you + change-due screen after each sale |
| Receipts | 80 mm or 58 mm. Logo, store details, header, itemized lines, discount, tax breakdown, tender, change, footer/return policy, QR or Code 128 for returns lookup. Print preview, silent desktop printing, direct ESC/POS to network printers (with cash-drawer kick), or raw `.bin` download |

## Tech stack (all free and open source)

| Layer | Choice | Why |
|---|---|---|
| Server | Node.js 18+ and Express | Runs anywhere, including inside Electron |
| Database | SQLite via **sql.js** (WebAssembly) | Zero install, no native compile, single file you can back up |
| Real time | Socket.IO | Register → customer display sync, live dashboard |
| Auth | bcrypt + JWT, HMAC-hashed PINs | Passwords and PINs never stored in plain text |
| Receipts | Hand-built ESC/POS encoder, bwip-js (QR/barcodes), pngjs (logo raster) | Works with any ESC/POS thermal printer |
| Frontend | Plain HTML/CSS/JS, no build step | Loads instantly, works offline |
| Desktop | Electron + electron-builder | Installers for Windows/macOS/Linux |

## Quick start

Requires [Node.js 18 or newer](https://nodejs.org) (20 LTS recommended).

```bash
npm install
```

### Run as a web app

```bash
npm start            # http://localhost:3000
PORT=8080 npm start  # different port
```

### Run as a desktop app

```bash
npm run desktop
```

### Build desktop installers

```bash
npm run dist:win     # Windows .exe installer (build on Windows)
npm run dist:mac     # macOS .dmg (build on a Mac)
npm run dist:linux   # Linux AppImage
```

Installers land in `dist/`. Each platform is best built on that platform.

## First sign-in

| Username | Password |
|---|---|
| `admin` | `admin123` |

You'll be forced to set a new password immediately. Then in **Back office → Employees & roles**:

1. Add employees with a role (admin, manager, cashier, or your own custom role), an hourly rate, and a 4–8 digit time-clock PIN.
2. New employees get a temporary password and must change it at first sign-in.

## Pages

| URL | Who | Sign-in |
|---|---|---|
| `/` | Everyone | — |
| `/pos.html` | Cashiers | Yes (`pos` permission) |
| `/admin.html` | Managers/admins | Yes (any back-office permission) |
| `/clock.html` | Employees | PIN only |
| `/display.html?register=1` | Customer-facing screen | None (read-only) |
| `/receipt.html?id=N` | Print preview | Yes |

## Permissions

Admin always has everything. Built-in roles can be edited; custom roles can be added.

| Permission | Allows |
|---|---|
| `pos` | Use the register, print receipts |
| `products` | Add/edit/delete products, stock, CSV import |
| `sales` | View sales history, void sales |
| `reports` | Dashboard, live sales feed |
| `users` | Employees, roles, passwords, PINs |
| `timeclock` | Edit time entries, run payroll |
| `media` | Customer-display slideshow |
| `settings` | Store, tax, receipt, printer settings, backups |

## Customer-facing display

- **Second monitor (desktop app):** click **Open customer display** on the register. It opens full-screen on the second monitor automatically.
- **Tablet or other PC:** open `http://<register-ip>:3000/display.html?register=1` on the same network. Tap once to go full-screen. The register number must match the one shown in the register's top bar (click it to change). Each register pairs with its own display.
- **Slideshow:** upload images (1920×1080 landscape works best) or MP4/WebM videos under **Back office → Display slideshow**. Set order, per-slide seconds, and show/hide. Changes appear on displays instantly.

The display shows: slideshow when the cart is empty → live items/discount/tax/total while ringing up → thank-you and change due for 5 seconds after payment → back to the slideshow (or straight to the next customer's cart).

## Receipt printing

Configure under **Back office → Settings → Receipt / Printing**.

| Printer type | Setup |
|---|---|
| **Network (Ethernet/Wi-Fi) ESC/POS** | Enter its IP (port usually 9100). Receipts print directly, the cash drawer opens on cash sales, and "Print automatically" makes it hands-free. Best option. |
| **USB thermal printer, desktop app** | Install the printer's OS driver, pick it under "Desktop app: printer for silent printing". Receipts print without a dialog. |
| **USB thermal printer, browser** | Install the driver, set it as default, use **Print preview**. In the print dialog choose the thermal printer, margins *None*, scale 100%. |
| **Raw ESC/POS** | **Download ESC/POS** saves the exact bytes, e.g. `copy /b receipt.bin \\.\USB001` on Windows or `cat receipt.bin > /dev/usb/lp0` on Linux. |

The logo prints best as a high-contrast **PNG**. It's converted to black-and-white for thermal printers. The QR/barcode encodes the receipt number (e.g. `R000042`), which you can scan or type into **Sales** to find the sale for returns.

## Time clock & payroll

- Employees open `/clock.html` (any device), enter their PIN and tap **Clock in** or **Clock out**. They see shift length and hours this week.
- For breaks, clock out and back in.
- Five wrong PINs from one device lock it for one minute.
- **Back office → Time & payroll** shows hours, regular vs overtime (over 40 h per Monday–Sunday week by default, configurable), gross pay, and lets you fix or add entries. Run payroll on whole weeks so overtime is calculated correctly.

## Remote back office (free options)

The desktop app at the store is the source of truth, so all data stays on your hardware.

**Option A: Cloudflare Tunnel (recommended, free, persistent data).** On the register PC:

```bash
# install cloudflared: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
cloudflared tunnel --url http://localhost:3000
```

It prints a public `https://….trycloudflare.com` URL. Open it anywhere and sign in to the back office. For a permanent URL on your own domain, create a named tunnel (free Cloudflare account). Consider adding Cloudflare Access (free for small teams) for an extra login layer.

**Option B: Tailscale (free personal plan).** Install Tailscale on the register PC and your phone/laptop; open `http://<tailscale-ip>:3000`. Nothing is exposed to the public internet.

**Option C: Host the web app online (e.g. Render free web service).** Build command `npm install --omit=dev`, start command `npm start`. Caveat: free instances sleep when idle and their disk is wiped on redeploy/restart, so data is lost unless you attach a paid persistent disk. Good for demos, not for live stores.

## Multiple registers

Run the desktop app (or `npm start`) on one machine, the "server". Other registers open `http://<server-ip>:3000` in a browser (or Chrome's "Install app") and give each one a different register number. **Back office → Settings → Connect other devices** lists the addresses. Allow port 3000 through the server's firewall when prompted.

## Data, backups and restore

| Run mode | Data folder |
|---|---|
| `npm start` | `./data/` (or set `DATA_DIR=/path`) |
| Desktop, Windows | `%APPDATA%\SwiftPOS\data\` |
| Desktop, macOS | `~/Library/Application Support/SwiftPOS/data/` |
| Desktop, Linux | `~/.config/SwiftPOS/data/` |

The folder holds `swiftpos.sqlite` (everything) and `uploads/` (logo, slides).

- **Backup:** Back office → Settings → **Download backup**, or copy the data folder. Do this daily and keep copies off the machine.
- **Restore:** quit SwiftPOS, replace `swiftpos.sqlite` with the backup (copy `uploads/` too if you have it), start again.

The database is saved atomically a fraction of a second after every change, so a power cut can't corrupt it.

## Security notes

- Change the default admin password (enforced on first sign-in).
- Passwords: bcrypt. PINs: HMAC-SHA256 with a per-install secret. JWT sessions expire after 12 hours.
- Prices, tax and totals are recalculated on the server; the register can't alter them.
- Users are re-checked on every request, so deactivating someone or changing their role takes effect immediately.
- Login and PIN attempts are rate-limited per device.
- Over the internet, always use HTTPS (Cloudflare Tunnel and Tailscale handle this).

## API overview

All endpoints are under `/api`, JSON in/out, `Authorization: Bearer <token>`.

| Method | Path | Permission |
|---|---|---|
| POST | `/auth/login`, `/auth/password` | — / signed in |
| GET/POST/PUT/DELETE | `/products`, `/products/:id`, `/products/import` | products (GET also pos) |
| POST | `/sales` | pos |
| GET | `/sales`, `/sales/:id` | sales/reports (single sale also pos) |
| POST | `/sales/:id/void`, `/sales/:id/print` | sales / pos |
| GET | `/sales/:id/escpos` | pos/sales |
| GET | `/reports/summary?from&to` | reports |
| GET/POST/PUT/DELETE | `/users`, `/roles` | users |
| POST | `/timeclock/punch` | PIN |
| GET/POST/PUT/DELETE | `/timeclock/entries`, `/timeclock/payroll` | timeclock |
| GET/PUT | `/settings`, POST `/settings/logo`, GET `/backup` | settings |
| GET/POST/PUT/DELETE | `/media` | media |
| GET | `/public/display`, `/public/info`, `/barcode` | — |

Socket.IO events: `cart:update` (register → display), `display:join`, `sale:complete` (server → display), `sale:new` (server → dashboards), `media:changed`.

## Project structure

```
swiftpos/
├── electron/        main.js (desktop shell, 2nd-monitor display, silent print), preload.js
├── server/
│   ├── index.js     Express + Socket.IO bootstrap
│   ├── db.js        sql.js database, schema, seed data, atomic saves
│   ├── auth.js      JWT + permission middleware
│   ├── routes.js    REST API
│   ├── realtime.js  register ↔ display relay
│   └── receipt.js   ESC/POS encoder + network printing
└── public/          index (login), pos, admin, clock, display, receipt + css/js
```

## Troubleshooting

| Problem | Fix |
|---|---|
| "Port already in use" | Another copy is running, or start with `PORT=3001`. |
| Tablet display won't connect | Same network? Firewall allows port 3000? Use the exact address from Settings → Connect other devices. |
| Display shows the wrong register | Match `?register=` in the display URL to the register number in the register's top bar. |
| Network printer error | Check the IP prints a self-test page, port 9100, and that the PC can ping it. |
| Receipt prints too small/wide in browser | Print dialog: paper = 80 mm (or 58 mm) roll, margins None, scale 100%. |
| Locked out of admin | Stop SwiftPOS, restore a backup; or delete `swiftpos.sqlite` to start fresh (resets everything to `admin`/`admin123`). |

## License

MIT. Use it, change it, sell with it.
