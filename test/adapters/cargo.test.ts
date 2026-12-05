import { describeRunner, hasCommand } from './helpers.js';

const tests = ['tests::adds', 'tests::fails', 'works'];

describeRunner('cargo', {
  available: hasCommand('cargo'),
  fixture: 'cargo',
  list: { files: tests, tests },
  passes: ['tests::adds', 'works'],
  fails: ['tests::fails'],
});
