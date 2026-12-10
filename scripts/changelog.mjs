import { execFileSync } from 'node:child_process';

const categories = [
  [/\b(fix|repair|correct|bug)\b/i, 'Fixes'],
  [/\b(data|source|record|survey|transcri|metadata|catalog|import)\b/i, 'Data & sources'],
  [/\b(map|atlas|city|navigation|page|design|interface|search|browse)\b/i, 'Site improvements'],
];
export function getChangelog({ max = 60 } = {}) {
  try {
    const output = execFileSync('git', [
      'log', '--first-parent', '-n', String(max + 30),
      '--format=%H%x1f%aI%x1f%s%x1e', 'HEAD',
    ], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
    return output.split('\x1e').map(raw => {
      const [sha, date, subject] = raw.trim().split('\x1f');
      if (!/^[0-9a-f]{40}$/.test(sha || '') || !subject) return null;
      if (/^(merge (pull request|branch)|bump |chore\(deps\)|dependabot)/i.test(subject)) return null;
      const category = categories.find(([pattern]) => pattern.test(subject))?.[1] || 'Project updates';
      return { sha, date: date?.slice(0, 10) || '', subject, category };
    }).filter(Boolean).slice(0, max);
  } catch {
    return [];
  }
}
