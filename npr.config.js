// Releases the root, coordinator and worker actions and the bored-ci npm package with npm-package-release: each release
// tags a build commit that adds the bundles on top of the release commit, so main keeps only source, and packs the
// npm package from that build commit. See RELEASING.md.
import { setTimeout } from 'node:timers/promises';
import { GitHubAction, HookValidator, IntrideaChangelog, NpmPackage, ReleaseWorkflow } from 'npm-package-release';

// Runs the tests against a Valkey container, as CI does, then lints.
async function validate({ run }) {
  const container = (
    await run('docker', ['run', '--detach', '--rm', '--publish', '127.0.0.1::6379', 'valkey/valkey:9.2'])
  ).trim();
  try {
    const port = (await run('docker', ['port', container, '6379/tcp'])).trim().split('\n')[0].split(':').pop();
    for (let attempt = 1; ; attempt++) {
      try {
        await run('docker', ['exec', container, 'valkey-cli', 'ping']);
        break;
      } catch (error) {
        if (attempt === 30) throw error;
        await setTimeout(1000);
      }
    }
    // The tests take longer on a runner than the two minutes that a command of a hook gets unless it says otherwise.
    await run('npm', ['test'], { env: { VALKEY_PORT: port }, timeout: 0 });
  } finally {
    await run('docker', ['rm', '--force', container]);
  }
  await run('npm', ['run', 'lint'], { timeout: 0 });
}

// Runs the bored-ci command from the npm package installed in a consumer; the action zip needs no check here.
async function validateArtifact({ archive, consumer, version, run }) {
  if (!archive.endsWith('.tgz')) return;
  const output = await run('npm', ['exec', '--offline', '--', 'bored-ci', '--version'], { cwd: consumer });
  if (output.trim() !== version) throw new Error(`bored-ci --version printed ${output.trim()}, not ${version}.`);
}

export default new ReleaseWorkflow({
  changelog: new IntrideaChangelog(),
  projects: [
    new GitHubAction({
      actions: ['.', 'coordinator', 'worker'],
      output: ['dist', 'coordinator/dist', 'worker/dist', 'cli/dist'],
    }),
    new NpmPackage(),
  ],
  floatingTags: ['major'],
  validator: new HookValidator({ validate, validateArtifact }),
});
