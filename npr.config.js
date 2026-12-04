// Releases the coordinator and worker actions with npm-package-release: each release tags a build commit that adds
// their bundles on top of the release commit, so main keeps only source. See RELEASING.md.
import { setTimeout } from 'node:timers/promises';
import { GitHubAction, HookValidator, IntrideaChangelog, ReleaseWorkflow } from 'npm-package-release';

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
    await run('npm', ['test'], { env: { VALKEY_PORT: port } });
  } finally {
    await run('docker', ['rm', '--force', container]);
  }
  await run('npm', ['run', 'lint']);
}

export default new ReleaseWorkflow({
  changelog: new IntrideaChangelog(),
  project: new GitHubAction({ actions: ['coordinator', 'worker'], output: ['coordinator/dist', 'worker/dist'] }),
  publisher: null,
  floatingTags: ['major'],
  validator: new HookValidator({ validate }),
});
