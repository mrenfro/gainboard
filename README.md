# Gainboard

Turn fitness clients' check-ins into branded Instagram and TikTok posts.

This one project contains three things:

| Part | What it is | Folder |
|---|---|---|
| **Server** | Node.js + SQLite. Handles coach accounts, client data, check-in links and photo storage. | `server/` |
| **Web app** | The coach studio and the client check-in page. The server hosts it. | `web/` |
| **Mobile apps** | iOS and Android apps built with Capacitor from the same web app. | `ios/`, `android/` (you generate these) |

Clients **don't need an account**. Each client gets a private link (`https://your-domain/#join-…`) where they log their weight, workouts, photos and sharing permission.

---

## 1. Try it on your computer

You need [Node.js 24 or newer](https://nodejs.org).

```bash
npm install
npm start
```

Open http://localhost:3000 and create an account. Three sample clients load so you can try everything.
Data is saved in `./data/` (the database plus uploaded photos).

---

## 2. Host it on your own server

You need:
- Any Linux VPS with 1 GB of RAM (DigitalOcean, Hetzner, Linode, Lightsail and similar all work)
- A domain name
- Docker installed on the server

1. **Point your domain at the server.** Add a DNS `A` record such as `app.yourdomain.com` that points to the server's IP.
2. **Copy this folder to the server.** Use `git clone`, `scp` or `rsync`.
3. **Set your domain.** Edit `Caddyfile` and replace `app.yourdomain.com` with your domain.
4. **Fill in settings:** `cp .env.example .env`, then edit `.env`. At minimum, set `PUBLIC_URL`.
   Sections 3 and 4 below cover email and payments.
5. **Start it:**
   ```bash
   docker compose up -d --build
   ```
   Caddy fetches a free HTTPS certificate on its own. Your app is now live at `https://app.yourdomain.com`.

**Updating:** run `git pull && docker compose up -d --build`.

**Backups:** everything lives in the `proof-data` Docker volume. Back it up daily, for example:
```bash
docker run --rm -v proof-app_proof-data:/data -v $PWD:/backup alpine tar czf /backup/proof-$(date +%F).tgz /data
```

### Without Docker (PM2 + Nginx), including DreamHost

**DreamHost note:** DreamHost *shared* hosting can't run this app, because it has no way to keep a Node.js server running.
Use a **DreamHost VPS** with the *Node.js* app selected at setup. It comes with Node 24, PM2, Nginx and Certbot. Any Ubuntu VPS works the same way.

1. **DNS:** in the DreamHost panel, point `app.yourdomain.com` at the VPS.
2. **Upload and install** over SSH:
   ```bash
   # from your computer
   scp gainboard.zip youruser@your-vps:~
   # on the VPS
   unzip gainboard.zip && cd gainboard
   npm ci --omit=dev          # if better-sqlite3 fails to build: sudo apt install -y build-essential python3
   cp .env.example .env && nano .env   # set PUBLIC_URL, DATA_DIR=/home/youruser/gainboard-data, email + Stripe keys
   ```
   The server reads `.env` on its own.
3. **Keep it running:**
   ```bash
   pm2 start ecosystem.config.cjs
   pm2 save
   pm2 startup        # run the command it prints, so the app restarts after a reboot
   ```
4. **HTTPS:** edit `deploy/nginx-gainboard.conf` with your domain, then:
   ```bash
   sudo cp deploy/nginx-gainboard.conf /etc/nginx/sites-available/gainboard
   sudo ln -s /etc/nginx/sites-available/gainboard /etc/nginx/sites-enabled/
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot --nginx -d app.yourdomain.com
   ```
5. **Updates:** upload the new files, then run `npm ci --omit=dev && pm2 restart gainboard`.
   **Backups:** copy your `DATA_DIR` folder (database + photos) somewhere safe regularly.

---

## Coaching tools (v1.3)

**Goals & wins for each client.** On a client's card, tap **Goals & contact** to set:
- **The main goal:** lose, gain or maintain weight, or any number you choose, such as Squat in lb, Waist in inches or 5K time in minutes, with "better when it goes up or down".
- **An optional target.**
- **What counts as a win:** every X units of progress, reaching the target, a new personal best, holding steady, an N-week check-in streak, N or more workouts in a week, before/after photos, and new quotes.

Clients with a custom number see that field on their check-in page.

**Inbox.**
- **New check-ins:** each with the change since last time, the photo and the note, plus a reply box and **Mark reviewed**.
- **Late clients:** reach them by **Email** (if you added their email), **Text** (opens your phone's messages app with the reminder filled in) or **Copy**.
- **Post approval answers** and **two-way messages.**

Replies appear on the client's check-in page. If the client has an email on file, they're also emailed a link (this needs the email setup in section 3).

**Private wins.** In the Board, tap **Send to client privately** to put the image on the client's check-in page only.

**Client approval.** Tap **Ask client to approve**. The client sees the exact image and caption and taps **👍 Approve this post** or **Ask for changes** with a note. Approved posts are unlocked for sharing, and batch save uses the exact image the client approved.

**Batch save.** In **Content plan**, tick posts, or tap **Select all ready** to pick everything with the client's OK. Tap **Prepare**, then **Save**:
- **iPhone or Android:** the share sheet opens, so you can save all the images to Photos in one go.
- **Computer:** a zip downloads with every image plus `captions.txt`.

Then work down the list: tap **Copy caption** on each row, paste it into Instagram or TikTok, and tap **Posted**.

---

## Meals and progress photos (v1.4)

**Meals tab (coach).**
- **Plan library:** build a plan with a name, daily targets (calories, protein, carbs, fat, water), meals (name, time, foods and amounts, calories, protein) and notes. You can **Duplicate** a plan to make variations.
- **Assigning plans:** give each client a plan from the dropdown. Clients see changes to a plan straight away.
- **Tracking:** each client has a 7-day strip (green on plan, orange mostly, red off plan, grey not logged), their on-plan days, and average protein against target. **Details** shows the last 14 days, including meals eaten and their notes.

**Meals tab (client check-in page).**
- Clients see their plan, then log each day: on plan, mostly or off plan, which planned meals they ate, and optional calories, protein and notes.
- A 14-day calendar shows their streak. They can go back and edit any earlier day.

**Progress photos.**
- **Client side:** clients use the **Photos** tab on their check-in page to send photos any time, with a pose (front, side, back) and a note. They can delete their own photos.
- **Coach side:** new photos appear in the **Inbox**. Under **Check-ins & photos** there's a gallery of every photo from that client. Tick two to **Compare** them side by side, then **Use for before/after post** to make the Before/after template use exactly those photos, labelled with their dates.

**Sign out** is now in the top-right of the app header, as well as under Account.

---

## Owner dashboard (`/admin`)

You run the business from a separate dashboard at `https://yourdomain.com/admin`. It has its own login, and coach accounts can't open it.

**Create your admin login** (on the server, in the app folder):
```bash
npm run admin -- create you@example.com     # asks for a password (12+ characters)
pm2 restart gainboard                            # only needed the first time
```
Running the same command again resets that admin's password.
To see who has access, run `npm run admin -- list`. To remove someone, run `npm run admin -- remove them@example.com`.

**What you can see:**
- Number of coaches and new coaches this week
- Paying coaches, failed payments and estimated monthly revenue
- Coaches on a trial and coaches whose trial ended
- Coaches active in the last 7 days
- Total clients and client check-ins
- A chart of new coaches per week
- A searchable, filterable list of every coach

**What you can do for each coach:**
- Give or remove **free access**, for you, friends, testers or partners
- **Extend a trial** by 7, 14 or 30 days
- **Sign them out** of every device
- Open them in **Stripe**
- **Delete** them. You must type their email to confirm, and any subscription is cancelled first.

Admin sessions last 12 hours. Sign-in attempts are rate-limited. Use a strong, unique password.

---

## 3. Password reset emails

Coaches tap **Forgot password?** and get an emailed link. The link works once and expires after 1 hour, and using it signs the coach out on all their devices.
The server sends this email through an email API. Pick one provider:

- **[Resend](https://resend.com):** verify your domain, create an API key, then set `EMAIL_PROVIDER=resend`.
- **[Postmark](https://postmarkapp.com):** verify your domain, copy the *Server API token*, then set `EMAIL_PROVIDER=postmark`.

Then set `EMAIL_API_KEY`, and set `EMAIL_FROM` to an address on your verified domain, e.g. `Gainboard <no-reply@mygainboard.io>`.
While you test, `EMAIL_PROVIDER=console` prints the reset link in the server log (`docker compose logs proof`) instead of sending it.

---

## 4. Payments (Stripe subscriptions)

New coaches get a free trial (`TRIAL_DAYS`, 14 by default). After it ends they can still **view** everything, but saving changes and uploading photos are paused until they subscribe.
Client check-in links keep working either way, so clients are never caught out.

If `STRIPE_SECRET_KEY` is empty, billing is off and everything is free, which is handy for running it just for yourself.

**Setup (start in Stripe *test mode*):**
1. Create a [Stripe](https://dashboard.stripe.com) account.
2. **Product catalogue → Add product**, for example "Gainboard Pro". Add a **recurring** monthly price and, optionally, a yearly one. Copy each price ID (`price_…`) into `STRIPE_PRICE_MONTHLY` and `STRIPE_PRICE_YEARLY`.
3. **Developers → API keys:** copy the secret key (`sk_test_…`) into `STRIPE_SECRET_KEY`.
4. **Developers → Webhooks → Add endpoint:**
   - URL: `https://app.yourdomain.com/api/stripe/webhook`
   - Events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
   - Copy the signing secret (`whsec_…`) into `STRIPE_WEBHOOK_SECRET`.
5. **Settings → Billing → Customer portal:** turn it on and allow customers to cancel, switch plans and update their card. This powers the **Manage billing** button.
6. Restart the server with `docker compose up -d`. Then test with Stripe's card `4242 4242 4242 4242` and any future date and CVC.
7. When everything works, switch Stripe to live mode, create live prices, a live webhook and a live key, and update `.env`.

**Testing webhooks on your computer:** install the [Stripe CLI](https://docs.stripe.com/stripe-cli) and run
`stripe listen --forward-to localhost:3000/api/stripe/webhook`. Use the `whsec_…` it prints.

**What the coach sees, under Account → Your plan:** trial days left, plan cards with prices pulled live from Stripe, Stripe's hosted checkout, a **Manage billing** button (change plan, update card, invoices, cancel), and warnings for failed payments or a plan that's about to end. Deleting an account also cancels its subscription.

### The sales and sign-up page

Visitors who aren't signed in see a full sales page at your domain. It has:
- what the app does and how it works
- how it helps coaches and their clients
- your plans and an FAQ

Sign-up happens in a pop-up. There are two ways to join:
- **Start free trial:** no card needed. The coach picks a plan inside the app later.
- **Choose a plan card:** the coach creates an account and goes straight to Stripe Checkout to enter a card. They still get the rest of their free trial and are charged when it ends.

Prices and the trial length come live from your Stripe prices and `TRIAL_DAYS`, so changing a price in Stripe updates the page within about 5 minutes.
If billing is off, the page shows a single free plan.

To edit the wording, look for `id="v-land"` in `web/index.html`. The phone apps show only a sign-in screen, never prices, unless you turn on `nativePurchaseLinks`.

### Payments inside the iOS and Android apps

By default the **phone apps show plan status only**: no prices, no "Choose a plan" button and no billing links. Coaches subscribe on the website and simply sign in on the app. This is the safest setup for app review everywhere.

The rules on linking from an app to web payments now differ by country and change often:
- On the **US** App Store, apps may link to web checkout.
- Outside the US, Apple generally still forbids it unless you hold a special entitlement.
- Google Play has its own regional programs and fees for external links.

If you confirm that linking is allowed for every country you ship to, set `nativePurchaseLinks: true` in `web/config.js`. If it isn't allowed somewhere, ship separate builds or use in-app purchases. Read the current [App Review Guidelines 3.1](https://developer.apple.com/app-store/review/guidelines/#payments) and [Google Play Payments policy](https://support.google.com/googleplay/android-developer/answer/9858738) before turning it on.

---

## 5. Build the iOS and Android apps

The apps are the same web app running inside a native shell, and they talk to your server.
They also use the phone's native share sheet, so coaches can send a post straight to Instagram or TikTok, or save it to Photos.

### One-time setup

1. **Point the apps at your server.** Edit `web/config.js`:
   ```js
   window.PROOF_CONFIG = { apiBase: "https://app.yourdomain.com", publicUrl: "https://app.yourdomain.com" };
   ```
   This change is harmless for the hosted web version too. Redeploy after editing it.
2. **Set your app ID.** In `capacitor.config.json`, change `appId` to a reverse domain you own, such as `com.yourbusiness.gainboard`.
   You can't change it after you publish.
3. **Create the native projects, icons and splash screens:**
   ```bash
   npm install
   npm run app:add      # creates ios/ and android/
   npm run app:assets   # makes every icon and splash size from assets/
   npm run app:sync     # copies web/ into both apps
   ```
   The icons and splash screens in `assets/` already use the Gainboard logo. Other logo files (SVG mark, horizontal logos for light and dark backgrounds, and a 1024px store icon) are in `brand/`.

Run `npm run app:sync` again every time you change anything in `web/`.

### Android (any computer)

1. Install [Android Studio](https://developer.android.com/studio) and run `npm run android`.
2. Test it on an emulator or a phone with the ▶ button.
3. For release, go to **Build → Generate Signed App Bundle** and create a keystore. **Keep the keystore and its password safe.** You need them for every future update.
4. The output is an `.aab` file, which is what you upload to Google Play.

### iOS (needs a Mac)

1. Install Xcode from the Mac App Store and run `npm run ios`.
2. In Xcode, select the **App** target. Under **Signing & Capabilities**, pick your Apple Developer team.
3. In Info.plist, add a **Photo Library usage** description (`NSPhotoLibraryUsageDescription`) and a **Camera usage** description (`NSCameraUsageDescription`), for example *"Used to add client progress photos."* Without these, the app crashes the moment someone picks a photo.
4. Go to **Product → Archive**, then **Distribute App → App Store Connect**.

---

## 6. Submit to the app stores

### Accounts and costs
- **Apple Developer Program:** US$99 per year, at https://developer.apple.com/programs/
- **Google Play Console:** US$25 once, at https://play.google.com/console
- New *personal* Google Play accounts must run a closed test with at least 12 testers for 14 days before going public. Registering as an organization avoids this, but requires a D-U-N-S number.

### What both stores ask for
- [ ] **Privacy policy URL.** Fill in every blank in `web/privacy.html`. It's then served at `https://app.yourdomain.com/privacy.html`.
- [ ] **Account deletion.** Already built in, under Brand → Account → Delete account. Google also wants a web page or email address where people can ask for deletion. Use your support email.
- [ ] **Data safety (Google) and App Privacy (Apple) forms.** Declare email, name, photos and health and fitness data (weight), used for app functionality only, with no tracking and no ads. Data is deleted on request.
- [ ] **Screenshots.** For Apple: 6.9" iPhone at 1320×2868, plus 13" iPad screenshots if you support iPad. For Google: phone screenshots, plus a 1024×500 feature graphic.
- [ ] **App icon:** a 1024×1024 PNG with no transparency (`assets/icon-only.png` works).
- [ ] **Support URL or email**, a short description and a full description.
- [ ] **Content rating questionnaire** (Google) and **age rating** (Apple).
- [ ] **A demo account for reviewers.** Create a coach account on your live server and put the email and password in the review notes. **Reviews fail without a working login.**

### Avoiding rejection
- **Apple Guideline 4.2 (minimum functionality).** Apple rejects apps that are "just a website." Gainboard has real app features: the native share sheet, photo uploads, offline caching of your data, and a full coach workflow. In the review notes, point out that the share sheet sends posts straight to Instagram and TikTok.
- **Apple Guideline 5.1.1 (account deletion).** Already handled.
- **Payments.** The apps don't sell anything by default: coaches pay on your website (section 4). Tell reviewers that subscriptions are bought on the web and the app only lets existing coaches sign in.
- **Server uptime.** Your server must be up during review.

---

## How it works

**API, all under `/api`:**

| Route | Auth | Purpose |
|---|---|---|
| `POST /auth/signup`, `POST /auth/login`, `POST /auth/logout` | – / token | Coach accounts (bcrypt-hashed passwords, 60-day bearer tokens) |
| `POST /auth/forgot`, `POST /auth/reset` | – | Password reset (one-time, 1-hour tokens, stored hashed) |
| `GET /me`, `POST /me/password`, `DELETE /me` | token | Account and billing status, password change, account deletion (cancels the subscription) |
| `POST /billing/checkout`, `POST /billing/portal` | token | Open Stripe Checkout or the Customer Portal |
| `/admin/*` | admin token | Owner dashboard: login, overview, coach list and actions (separate admin accounts and sessions) |
| `POST /stripe/webhook` | Stripe signature | Keeps subscription status in sync |
| `GET /coach`, `PUT /coach` | token | The coach's whole workspace (brand, clients, coach-entered check-ins, content plan) |
| `GET /coach/submissions` | token | Check-ins clients sent through their links |
| `POST /uploads` | token | Upload a photo (JPEG, PNG or WebP, up to 8 MB) |
| `GET /join/:code`, `POST /join/:code/checkins`, `POST /join/:code/photo`, `POST /join/:code/consent` | link code | The client check-in page |

**Security notes:**
- Client links are 16-character random codes. Removing a client disables their link.
- Photos are served from long random URLs. Anyone who has a photo's exact URL can view it, which is the same model most photo-sharing apps use.
- Auth routes are rate-limited per IP.
- If a coach edits on two devices at the same moment, the last save wins.

**Things to add as you grow:**
- Welcome and receipt emails (Stripe can send receipts for you under Settings → Emails)
- Push notifications for check-in reminders (`@capacitor/push-notifications`)
- Error monitoring
