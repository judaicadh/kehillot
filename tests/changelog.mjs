import assert from 'node:assert/strict';
import { parseChangelog } from '../scripts/changelog.mjs';

const commit = (n, subject, body = '') => [String(n).repeat(40), '2026-12-28T22:00:00-05:00', subject, body].join('\x1f') + '\x1e\n';
const entries = parseChangelog([
  commit(1, 'Merge pull request #7 from judaicadh/people-index-layout', 'Rework People and city pages\n\nMore detail\n'),
  commit(2, 'Correct a founding date', 'Longer explanation'),
  commit(3, 'Merge pull request #8 from judaicadh/untitled'),
  commit(4, "Merge branch 'main' into topic"),
  commit(5, "Merge remote-tracking branch 'origin/topic'"),
  commit(6, 'Merge pull request #9 from dependabot/npm', 'Bump leaflet from 1 to 2'),
].join(''));

assert.deepEqual(entries.map(entry => entry.subject), ['Rework People and city pages', 'Correct a founding date']);
assert.deepEqual(entries.map(entry => entry.category), ['Site improvements', 'Fixes']);
assert.equal(entries[0].date, '2026-12-28');
assert.equal(parseChangelog(commit(1, 'One') + commit(2, 'Two'), 1).length, 1);

console.log('Verified change log titles for merged pull requests, skipped maintenance commits, categories and limit.');
