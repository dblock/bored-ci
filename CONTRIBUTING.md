# Contributing

Thanks for helping. Open an issue to discuss larger changes before sending a pull request.

## Setup

Install Node 24 or later and Docker, then install dependencies.

```sh
npm install
```

## Test

Tests need a Valkey server, on port 6379 by default or on `VALKEY_PORT`, and Docker to start one from the coordinator's code.

```sh
docker run --detach --rm --name valkey --publish 6379:6379 valkey/valkey:9.2
npm test
```

`npm test` reports coverage in `coverage`, and the `Test` workflow uploads it to [Coveralls](https://coveralls.io/github/dblock/bored-ci). The tunnel and artifact steps that need GitHub Actions and the internet run end to end in the `Test` workflow, where a coordinator and three workers run the RSpec specs in [demo](demo).

## Lint

```sh
npm run lint
npm run format
```

`npm run lint` type-checks, runs ESLint and Prettier, and checks Markdown with markdownlint and cspell. Add real words that cspell rejects to [.spellcheck.txt](.spellcheck.txt). CI also checks workflows with [actionlint](https://github.com/rhysd/actionlint). Each workflow cancels its superseded pull request runs, but never runs on `main`.

TypeScript stays on 6.0 until typescript-eslint supports TypeScript 7.

## Build

Each action runs a bundle in its `dist` directory, which is committed. Rebuild and commit it with every source change; the `Package` workflow fails when it is out of date.

```sh
npm run build
```

[scripts/logo.ts](scripts/logo.ts) draws the logo in [assets/logo.svg](assets/logo.svg). Redraw it after changing the script, since a test fails when the two differ.

```sh
npm run logo
```

## Changelog

Add a line to [CHANGELOG](CHANGELOG.md) for each feature, improvement or fix.
