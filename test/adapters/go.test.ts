import { describeRunner, hasCommand } from './helpers.js';

describeRunner('go', {
  available: hasCommand('go', ['version']),
  fixture: 'go',
  list: { files: ['./fail', './pass'] },
  split: { files: ['./fail', './pass'], tests: ['./fail:TestFails', './fail:TestPasses', './pass:TestPasses'] },
  passes: ['./pass', './fail:TestPasses'],
  fails: ['./fail:TestFails'],
});
