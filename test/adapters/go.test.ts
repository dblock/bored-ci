import { describeRunner, hasCommand } from './helpers.js';

describeRunner('go', {
  available: hasCommand('go', ['version']),
  fixture: 'go',
  list: { files: ['./fail', './pass'] },
  passes: ['./pass'],
  fails: ['./fail'],
});
