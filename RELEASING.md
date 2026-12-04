# Releasing

Releases use [npm-package-release](https://github.com/dblock/npm-package-release), configured in [`npr.config.js`](npr.config.js), and publish only GitHub releases, not npm packages. Workflows use the actions through a major version tag, such as `dblock/bored-ci/coordinator@v0`, which points at the latest release. Only the maintainer releases.

`main` holds only source. A release commits the dated changelog and version as `Prepare release 0.1.0` on `main`, then builds both actions and tags a `Build release 0.1.0` commit that adds `coordinator/dist` and `worker/dist` on top of it as `v0.1.0`. It moves `v0` to the same commit, attaches a zip of both actions to the GitHub release, and commits `Prepare next development iteration, 0.1.1` on `main`. Release tags such as `v0.1.0` never move, and `main` never contains the bundles.

1. Check that CI passes on `main` and that [CHANGELOG](CHANGELOG.md) lists the changes under `## 0.1.0 (Next)`.
2. Run the `Release` workflow from `main`. It tests against a Valkey container, lints, and releases the version in `package.json`; pass `version` to release another one.

   ```sh
   gh workflow run release.yml
   ```

3. Check the release: the `v0.1.0` and `v0` tags point at its build commit, the GitHub release has the zip, and `main` has a `## 0.1.1 (Next)` section.

   ```sh
   gh release view v0.1.0
   git ls-remote --tags origin v0 v0.1.0
   ```

The workflow pushes to `main` directly, so the ruleset on `main` does not require pull requests, but it still blocks force pushes and deletion with no bypass. The `release` environment that the workflow runs in deploys only from `main`. If a release fails partway, run it again: it reuses what it already pushed and never moves a release tag.
