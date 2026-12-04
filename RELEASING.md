# Releasing

Workflows use the actions through a major version tag, such as `dblock/bored-ci/coordinator@v0`, which points at the latest release.

1. Check that CI passes on `main` and that the committed `dist` is current.
2. Change `## 0.1.0 (Next)` in [CHANGELOG](CHANGELOG.md) to today's date, as `## 0.1.0 (2026/12/04)`, and update `version` in `package.json` and `package-lock.json`.
3. Commit, tag and push.

   ```sh
   git commit -am "Release 0.1.0."
   git tag v0.1.0
   git push origin main v0.1.0
   ```

4. Move the major version tag to the release.

   ```sh
   git tag --force v0 v0.1.0
   git push --force origin v0
   ```

5. Create a GitHub release from the tag with the changelog entries.

   ```sh
   gh release create v0.1.0 --title v0.1.0 --notes-file -
   ```

6. Add a `## 0.1.1 (Next)` section with `- Your contribution here.` to the changelog and bump `version`, then commit and push.
