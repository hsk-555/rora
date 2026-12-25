# Rora Drop-in Jobs

To add a new feature without editing `rora.mjs`:

1. Create a `.mjs` file in `~/rora/jobs/` (for example, `~/rora/jobs/quote.mjs`).
2. Run `rora restart` (or `rora test quote` to test it immediately).

## Minimal Example (`jobs/quote.mjs`)

```js
export const schedule = { type: "daily", time: "08:00" }; // or { type: "every", min: 60 }

export async function run({ send, get, log }) {
  const data = JSON.parse(await get("https://zenquotes.io/api/today"));
  const q = data[0];
  await send(`💡 ${q.q}\n— ${q.a}`);
}
```

## Available helpers in `run(ctx)`
- `send(text)` — sends a Telegram message (or logs in `rora test` mode)
- `get(url)` — fetches a URL as text
- `clean(html)` — strips HTML tags/entities into plain text
- `log(...args)` — writes to `rora.log`
- `state` & `save()` — persistent JSON state across restarts
- `cfg` & `jobCfg` — `config.json` and optional `config.json[name]` settings
- `TEST` — `true` when running via `rora test <name>`
