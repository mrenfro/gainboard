# Launch Gainboard on a new VPS (mygainboard.io)

Replace `USER` with your VPS login name (for example `debian`) and `1.2.3.4` with the VPS IP address.

## 1. Point the domain at the server
In the DreamHost panel, open the DNS settings for **mygainboard.io** and set `A` records for `@` and `www` to the VPS IP.

## 2. Upload and install
```bash
# on your computer, in the folder with the zip
scp gainboard.zip USER@1.2.3.4:~

# on the server
ssh USER@1.2.3.4
sudo apt update && sudo apt install -y unzip
unzip gainboard.zip && cd gainboard
node -v                      # should say v20 or newer
npm ci --omit=dev
```

## 3. Free up port 3000 (DreamHost's sample app uses it)
```bash
pm2 delete all; sudo pm2 delete all; sudo pm2 save --force
systemctl list-units --type=service | grep -i -E "node|pm2"   # disable any sample service shown:
# sudo systemctl disable --now <service-name>
sudo ss -ltnp | grep 3000    # should print nothing
```

## 4. Settings
```bash
mkdir -p ~/gainboard-data
cp .env.example .env
nano .env
```
Fill in: `DATA_DIR=/home/USER/gainboard-data`, `PUBLIC_URL=https://mygainboard.io`, your email settings and your Stripe keys and price ID (copy them from the old server's `.env`).

## 5. Start it
```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup                  # run the sudo command it prints
curl localhost:3000/healthz  # should say {"ok":true}
npm run admin -- create you@example.com   # your owner-dashboard login
```

## 6. Web server and HTTPS
```bash
sudo cp deploy/nginx-gainboard.conf /etc/nginx/sites-available/gainboard
sudo ln -sf /etc/nginx/sites-available/gainboard /etc/nginx/sites-enabled/
ls /etc/nginx/sites-enabled/          # remove every link except "gainboard":
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d mygainboard.io -d www.mygainboard.io   # choose "redirect"
```

## 7. Outside services
- **Stripe:** Developers → Webhooks → edit your endpoint URL to `https://mygainboard.io/api/stripe/webhook`.
- **Resend:** add `mygainboard.io` as a domain, add its DNS records in DreamHost, then set `EMAIL_FROM=Gainboard <no-reply@mygainboard.io>`.
- Restart after any `.env` change: `pm2 restart gainboard`

## Updating later
Updates deploy automatically: every push to `main` on GitHub runs `.github/workflows/deploy.yml`, which copies the code to `~/gainboard`, runs `npm ci` when packages change and restarts PM2. Your `.env` and `data/` are never touched. It needs three repository secrets: `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`.

Manual fallback with a zip:
```bash
cd ~ && unzip -o gainboard.zip && cd gainboard && npm ci --omit=dev && pm2 restart gainboard
```

## Account types
- **Coach**: the main paid plan (`STRIPE_PRICE_MONTHLY` / `STRIPE_PRICE_YEARLY`).
- **Solo**: one person tracking their own progress and posting their own wins. Paid with `STRIPE_PRICE_SOLO`, same free trial. Solo accounts can't add clients.
- **Client**: free. Three ways in: (1) "Create free account" on a coach's per-client check-in link (linked straight away); (2) the coach's public join link, `mygainboard.io/c/<name>`; (3) the Client box on the landing page, then search by name or type the coach code. Ways 2 and 3 send the coach a join request to accept or decline in their Inbox. Signing in later opens the client's check-in page on any device.

## Coach join links
Every coach gets a join link (`/c/<name>`) and a coach code (like `DANA-4821`) on their Brand page. They can rename the link and choose whether to appear in client search (off by default). Accepting a request adds the person to Clients and links their account. Request and acceptance emails are sent when email is set up.

## Sign in with Google, Apple and Facebook
Add the keys to `.env` and run `pm2 restart gainboard --update-env`. Each button appears on its own once its keys are set. Register this redirect URL with each provider: `https://mygainboard.io/api/oauth/<provider>/callback`.
- **Google**: Google Cloud Console → APIs & Services → Credentials → OAuth client ID (Web application). Put the redirect URL under "Authorized redirect URIs".
- **Facebook**: Meta for Developers → your app → Facebook Login → Settings → Valid OAuth Redirect URIs. Data deletion callback URL: `https://mygainboard.io/api/oauth/facebook/delete`.
- **Apple**: Apple Developer → Identifiers → Services ID (turn on Sign in with Apple, add the domain and the return URL), then Keys → a key with Sign in with Apple. Put the Services ID, Team ID, Key ID and the .p8 contents (line breaks as `\n`) in `.env`.
Social sign-in buttons show on the website only for now; the iOS and Android apps keep email sign-in until native sign-in is added.

## Legal pages
Your Privacy Policy (`/privacy.html`) and Terms of Service (`/terms.html`) fill in your details from `.env`.
Add these, then `pm2 restart gainboard`:
```
LEGAL_NAME=Your legal business name
LEGAL_ADDRESS=Your business mailing address
CONTACT_EMAIL=support@mygainboard.io
LEGAL_STATE=Your state, USA
```
Until they're set, the pages show a short note and highlighted blanks. Updates never overwrite these pages' details, because they live in `.env`.
