import fs from 'node:fs';
import path from 'node:path';

const CANDIDATES = [
  'public/apple-touch-icon.png',
  'public/img/logo-512.png',
  'public/img/logo-64.png',
  'public/img/apple-touch-icon.png',
  'public/logo.png',
  'public/icon.png',
  'public/favicon.svg',
  'public/favicon.png',
  'public/favicon-32.png',
  'app/icon.png',
  'app/icon.svg',
  'app/favicon.ico',
  'src/app/icon.png',
  'static/favicon.png',
  'icon.png',
];

/** Best-guess app icon inside a project folder (also looks one level into apps/* and packages/*). */
export function findIcon(cwd: string): string | null {
  const roots = [cwd];
  for (const sub of ['apps', 'packages']) {
    try {
      for (const d of fs.readdirSync(path.join(cwd, sub))) roots.push(path.join(cwd, sub, d));
    } catch {
      /* none */
    }
  }
  for (const root of roots) {
    for (const rel of CANDIDATES) {
      const p = path.join(root, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
};

export function iconDataUrl(file: string | null): string | null {
  if (!file) return null;
  const mime = MIME[path.extname(file).toLowerCase()];
  if (!mime) return null;
  try {
    const buf = fs.readFileSync(file);
    if (buf.length > 1024 * 1024) return null;
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}
