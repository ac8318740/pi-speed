# pi-speed

Pi extension that toggles fast mode for Claude and OpenAI models. Fast mode generates tokens faster at a higher price.

- `/speed` turns fast mode on or off for every model in the current session.
- `/speed settings` opens a menu to set it for all models, a provider, or one model, either for this session or as a saved default.

Fast mode is off until you turn it on, and `⚡ fast` shows above the editor while it applies.

A model's setting beats its provider's, which beats "All models". Session settings beat saved defaults and end on restart or `/reload`. Saved defaults live in `pi-speed.json` in Pi's agent folder (usually `~/.pi/agent`) and apply to every new Pi session, including background agents that load this extension:

```json
{ "all": false, "anthropic": true, "anthropic/claude-opus-5": false }
```

- Models: any `anthropic` or `openai` model that [models.dev](https://models.dev) lists with a fast mode. `/speed` downloads the list when you turn it on, when you open settings, and at startup if a saved default is on, so new models work once models.dev has them.
- Claude: subscription plans pay for fast mode from usage credits, not the plan allowance.
- Price: shown next to the marker, usually 2x. Pi's cost display includes it, except with ChatGPT sign-in: OpenAI reports those requests as standard tier even though they run faster, so Pi shows the standard price.
- Compaction runs at standard speed.
- If Claude has no usage credits, fast requests fail instead of falling back to standard speed. Turn fast mode off to continue.

## Install

```sh
pi install npm:pi-speed
```

Restart Pi or run `/reload`.

## Develop

```sh
npm ci
npm run check
npm test
```

The tests run real Pi against a local stub, so they cost nothing.

To release, raise `version` in `package.json` and merge to `main`. GitHub Actions stages the package on npm, and it goes public once approved there with 2FA. In npm's trusted publisher settings, select GitHub Actions for `ac8318740/pi-speed`, workflow `publish-npm.yml`, and environment `npm`. Leave direct publishing and dist-tag management disabled.
