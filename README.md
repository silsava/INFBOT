<p align="center">
  <img src="utils/banners/banner_neon_tech.png" alt="Infinity MD banner" width="100%">
</p>

<h1 align="center">Infinity MD</h1>

<p align="center">
  WhatsApp multi-device bot and web dashboard powered by Node.js and Baileys.
</p>

## Getting started

Requires Node.js 22 or newer.

```sh
npm install
npm start
```

For local development, run `npm run dev`. Use `npm run check` to syntax-check the application and command files. See [`.env.example`](.env.example) for environment variable names; configure secrets through your host or local environment rather than committing them.

## Project layout

| Path | Contents |
| --- | --- |
| [`commands/`](commands/) | Bot commands, grouped by category: admin, AI, converter, fun, general, media, owner, and utility |
| [`utils/`](utils/) | Shared bot, media, storage, and command helpers |
| [`utils/banners/`](utils/banners/) | Menu and command banner images |
| [`views/`](views/) | Dashboard and web pages |
| [`data/`](data/) | Bot data and source artwork |
| [`assets/player-scripts/`](assets/player-scripts/) | Archived player script snapshots |
| [`archive/`](archive/) | Legacy, inactive movie command source |
| [`scripts/`](scripts/) | Repository maintenance scripts |
| [`logs/`](logs/) | Application log files |

The application entry point is `index.js`. Core modules and deployment configuration remain at the repository root because the runtime and hosting platforms expect those paths.

## Deployment

The repository includes deployment configuration for Railway and Replit. Set the required environment variables from [`.env.example`](.env.example) in the deployment's environment settings, and keep credentials out of source control.
