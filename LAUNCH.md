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
```bash
cd ~ && unzip -o gainboard.zip && cd gainboard && npm ci --omit=dev && pm2 restart gainboard
```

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
