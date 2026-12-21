/**
 * /hypersnap is the one page a recovery phrase may be typed into. Its
 * protection is a response policy in public/_headers (the asset layer serves
 * the document without running the worker) and a document with nothing
 * inline. Both are easy to loosen by accident, so both are pinned here.
 */

import { describe, it, expect } from 'vitest';
import headers from '../../public/_headers?raw';
import page from '../../hypersnap.html?raw';

function rulesFor(path: string): Record<string, string> {
  const lines = headers.split('\n');
  const start = lines.findIndex(l => l.trim() === path && !l.startsWith(' '));
  const out: Record<string, string> = {};
  for (let i = start + 1; start >= 0 && i < lines.length && /^\s+\S/.test(lines[i]); i++) {
    const [name, ...rest] = lines[i].trim().split(':');
    out[name.toLowerCase()] = rest.join(':').trim();
  }
  return out;
}

describe('/hypersnap page policy', () => {
  const rules = rulesFor('/hypersnap');
  const csp = Object.fromEntries((rules['content-security-policy'] ?? '').split(';').map(d => {
    const [name, ...values] = d.trim().split(/\s+/);
    return [name, values];
  }));

  it('allows scripts, styles and network access from its own origin only', () => {
    expect(csp['default-src']).toEqual(["'none'"]);
    expect(csp['script-src']).toEqual(["'self'"]);
    expect(csp['style-src']).toEqual(["'self'"]);
    expect(csp['connect-src']).toEqual(["'self'"]);
    expect(csp['frame-ancestors']).toEqual(["'none'"]);
    expect(csp['form-action']).toEqual(["'none'"]);
    expect(csp['base-uri']).toEqual(["'none'"]);
    expect(rules['content-security-policy']).not.toMatch(/unsafe|https?:|\*/);
  });

  it('sends no referrer and cannot be framed', () => {
    expect(rules['referrer-policy']).toBe('no-referrer');
    expect(rules['x-frame-options']).toBe('DENY');
  });

  it('the document has no inline script, no inline style and no off-site reference', () => {
    const scripts = [...page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0][1]).toContain('src="/src/hypersnap/main.tsx"');
    expect(scripts[0][2].trim()).toBe('');
    expect(page).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=/i);
    expect(page.replace(/<!--[\s\S]*?-->/g, '')).not.toMatch(/https?:\/\//);
  });
});
