import { execFileSync } from 'node:child_process';

const categories = [
  [/\b(fix|repair|correct|bug)\b/i, 'Fixes'],
  [/\b(data|source|record|survey|transcri|metadata|catalog|import)\b/i, 'Data & sources'],
  [/\b(map|atlas|city|navigation|page|design|interface|search|browse)\b/i, 'Site improvements'],
];
// GitHub's merge commits carry the pull request title on the first line of the body.
export function parseChangelog(output, max = 60) {
  return output.split('\x1e').map(raw => {
    const [sha, date, commitSubject, body = ''] = raw.trim().split('\x1f');
    if (!/^[0-9a-f]{40}$/.test(sha || '') || !commitSubject) return null;
    const subject = /^merge pull request #\d+/i.test(commitSubject)
      ? body.split('\n').map(line => line.trim()).find(Boolean) : commitSubject;
    if (!subject || /^(merge (pull request|branch|remote-tracking branch)|bump |chore\(deps\)|dependabot)/i.test(subject)) return null;
    const category = categories.find(([pattern]) => pattern.test(subject))?.[1] || 'Project updates';
    return { sha, date: date?.slice(0, 10) || '', subject, category };
  }).filter(Boolean).slice(0, max);
}
export function getChangelog({ max = 60 } = {}) {
  try {
    const output = execFileSync('git', [
      'log', '--first-parent', '-n', String(max + 30),
      '--format=%H%x1f%aI%x1f%s%x1f%b%x1e', 'HEAD',
    ], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
    return parseChangelog(output, max);
  } catch {
    return [];
  }
}
