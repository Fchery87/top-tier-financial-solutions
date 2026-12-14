// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const PORTAL_API_DIR = path.resolve(process.cwd(), 'src/app/api/portal');

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return entry === 'route.ts' ? [full] : [];
  });
}

describe('portal API session guard', () => {
  const files = routeFiles(PORTAL_API_DIR);

  it('finds the portal route files', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it('no portal route reads the session with auth.api.getSession; they use getPortalSessionUser (it checks bans)', () => {
    const offenders = files
      .filter((file) => /auth\s*\.\s*api\s*\.\s*getSession\b/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(process.cwd(), file).split(path.sep).join('/'));
    expect(offenders).toEqual([]);
  });
});
