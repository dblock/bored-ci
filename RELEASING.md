# Releasing

Workflows use the actions through a major version tag, such as `dblock/bored-ci/coordinator@v0`, which points at the latest release. Only the maintainer releases.

1. Check that CI passes on `main` and that the committed `dist` is current.
2. On a release branch, change `## 0.1.0 (Next)` in [CHANGELOG](CHANGELOG.md) to today's date, as `## 0.1.0 (2026/12/04)`, and update `version` in `package.json` and `package-lock.json`. Open a pull request, since `main` requires one, and merge it by rebase once CI passes.
3. Tag the merged commit on `main` and push the tag.

   ```sh
   git switch main
   git pull
   git tag v0.1.0
   git push origin v0.1.0
   ```

4. Move the major version tag to the release. Only `v0` moves; release tags such as `v0.1.0` never do.

   ```sh
   git tag --force v0 v0.1.0
   git push --force origin v0
   ```

5. Create a GitHub release from the tag with the changelog entries.

   ```sh
   gh release create v0.1.0 --title v0.1.0 --notes-file -
   ```

6. In another pull request, add a `## 0.1.1 (Next)` section with `- Your contribution here.` to the changelog and bump `version`.
