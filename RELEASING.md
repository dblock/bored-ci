# Releasing

Releases use [npm-package-release](https://github.com/dblock/npm-package-release), configured in [`npr.config.js`](npr.config.js). One version releases the actions, as a GitHub release, and the `bored-ci` npm package, which installs the `bored-ci` command. Workflows use the actions through a major version tag, such as `dblock/bored-ci@v0` or `dblock/bored-ci/coordinator@v0`, which points at the latest release. Only the maintainer releases, and publishing to npm requires their explicit authorization.

`main` holds only source. A release commits the dated changelog and version as `Prepare release 0.1.0` on `main`, then builds the actions and the command, commits `dist`, `coordinator/dist`, `worker/dist` and `cli/dist` on top as `Build release 0.1.0`, and tags that commit `v0.1.0`. It packs the npm package from that build commit, installs it in an empty project to check that `bored-ci --version` prints the release version, and publishes it with npm Trusted Publishing. It moves `v0` to the same commit, attaches the zip of the actions and the npm package to the GitHub release, and commits `Prepare next development iteration, 0.1.1` on `main`. Release tags such as `v0.1.0` never move, and `main` never contains the bundles.

Before the first npm release, the maintainer reserves the `bored-ci` name on npm and trusts the `Release` workflow to publish it, once, with their npm login and two-factor authentication:

```sh
npm exec --offline -- npr bootstrap
```

1. Check that CI passes on `main` and that [CHANGELOG](CHANGELOG.md) lists the changes under `## 0.1.0 (Next)`.
2. Run the `Release` workflow from `main`. It tests against a Valkey container, lints, and releases the version in `package.json`; pass `version` to release another one.

   ```sh
   gh workflow run release.yml
   ```

   To check a release without making it, pass `dry-run`. It builds, validates and uploads the release as an artifact of the run, and pushes and publishes nothing.

   ```sh
   gh workflow run release.yml --field dry-run=true
   ```

   The workflow comes from npm-package-release at the version in [`release.yml`](.github/workflows/release.yml). Keep that version and the `npm-package-release` version in `package.json` the same, since the workflow passes its flags to the installed package. Dependabot updates them together in one pull request.

3. Check the release: the `v0.1.0` and `v0` tags point at its build commit, the GitHub release has the zip and the npm package, npm serves the version, and `main` has a `## 0.1.1 (Next)` section.

   ```sh
   gh release view v0.1.0
   git ls-remote --tags origin v0 v0.1.0
   npm view bored-ci@0.1.0 version
   ```

The workflow pushes to `main` directly, so the ruleset on `main` does not require pull requests, but it still blocks force pushes and deletion with no bypass. The `release` environment that the workflow runs in deploys only from `main`. If a release fails partway, run it again: it reuses what it already pushed and never moves a release tag.

## GitHub Marketplace

GitHub Marketplace lists the action in [`action.yml`](action.yml) at the root of the repository, whose `name`, `bored-ci`, must be unique there. Listing it cannot be done from the command line: the maintainer edits a release on GitHub and checks "Publish this Action to the GitHub Marketplace", which needs two-factor authentication on their account and their acceptance of the GitHub Marketplace Developer Agreement.
