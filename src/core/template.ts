import type { AppConfig } from './types';

/** Replace `{port}` placeholders. Other braces are left alone. */
export function expandTemplate(template: string, vars: { port: number }): string {
  return template.replace(/\{port\}/g, String(vars.port));
}

export function healthUrlFor(app: Pick<AppConfig, 'healthUrl'>, port: number): string {
  return expandTemplate(app.healthUrl || 'http://127.0.0.1:{port}', { port });
}

export function openUrlFor(app: Pick<AppConfig, 'url'>, port: number): string {
  return expandTemplate(app.url || 'http://localhost:{port}', { port });
}

/** Env vars from the launcher's own environment that must not leak into managed apps. */
const STRIP_ENV = /^(ELECTRON_|NODE_OPTIONS$|NODE_ENV$|VITE_|npm_|INIT_CWD$|CHROME_)/;

export function buildChildEnv(
  base: NodeJS.ProcessEnv,
  app: Pick<AppConfig, 'env'>,
  port: number,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && !STRIP_ENV.test(k)) env[k] = v;
  }
  Object.assign(env, app.env, extra);
  env.PORT = String(port);
  return env;
}

/** Parse a dotenv-style file body into key/values (no expansion). */
export function parseEnvFile(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    out[m[1]] = value;
  }
  return out;
}
