# ShareLoc

Share Google Street View panoramas with **zero location information** (no street names, no address box, no coordinates in the URL) — plus built-in **guessable links with shared leaderboards** and **free GeoGuessr-style multi-round challenges**.

*Courtesy of the University of Waterloo GeoGuessr Club — [Discord](https://discord.gg/mWvW7aRqVQ) · [Instagram](https://www.instagram.com/uwgeoguessr/) · [Linktree](https://linktr.ee/uwgeoguessr)*

---

## Run Locally

Requires only Python 3 (zero external packages or API keys):

```bash
cd /Users/ernest/.gemini/antigravity/scratch/blindview
python3 server.py
```

Then open **http://127.0.0.1:8080**.

---

## Deploy Online for Free (Render + Upstash Redis)

Everything is pre-configured with [`render.yaml`](render.yaml), [`Dockerfile`](Dockerfile), and [`Procfile`](Procfile).

### Step 1 — Push to GitHub
1. Create a new GitHub repo (e.g., `blindview` or your chosen name).
2. Push this project:
   ```bash
   cd /Users/ernest/.gemini/antigravity/scratch/blindview
   git remote add origin https://github.com/<YOUR_USERNAME>/<YOUR_REPO>.git
   git push -u origin main
   ```

### Step 2 — Free Persistent Database (Upstash Redis — 1 minute, no credit card)
*(Without this, links & leaderboards still work, but reset whenever Render's free server sleeps or redeploys.)*
1. Sign up free at [upstash.com](https://upstash.com) and click **Create Database** (pick a region near your users).
2. Copy the two REST credentials from the database dashboard:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`

### Step 3 — Deploy on Render (Free Web Service — 2 clicks)
1. Sign up free at [render.com](https://render.com) → **New +** → **Blueprint** (or **Web Service**).
2. Connect your GitHub repository — Render automatically reads `render.yaml`.
3. Paste your `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` when prompted (or leave blank to use local file storage).
4. Click **Deploy** — you'll get a live free HTTPS URL like `https://blindview.onrender.com` (and can attach a custom domain for free in Render Settings).

### Alternative: Instant Temporary Link (No Deploy)
Share your locally running server immediately with Cloudflare Tunnel:
```bash
brew install cloudflared
cloudflared tunnel --url http://127.0.0.1:8080
```

### Alternative: Docker / Fly.io / Railway / VPS
```bash
docker build -t blindview .
docker run -p 8080:8080 -v blindview_data:/app/data blindview
```

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` (or `0.0.0.0` when `PORT` is set) | Bind address |
| `PORT` | `8080` | Listening port |
| `DATA_DIR` | `./data` | Directory for local `store.json` fallback |
| `UPSTASH_REDIS_REST_URL` | *(empty)* | Optional Upstash Redis REST URL for free cloud persistence |
| `UPSTASH_REDIS_REST_TOKEN` | *(empty)* | Optional Upstash Redis REST bearer token |
| `UPSTASH_STORE_KEY` | `shareloc:store:v1` | Redis key name for stored links & challenges |
