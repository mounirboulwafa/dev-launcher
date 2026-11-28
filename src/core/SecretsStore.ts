import { execFile, spawn } from 'node:child_process';

/**
 * macOS Keychain via the `security` CLI. Service = `dev-launcher.<appId>`, account = env var name.
 * Values are written through `security -i` on stdin so they never appear in a process's argv (visible in `ps`).
 * Values only ever flow Keychain -> child env. They are never logged or sent to the UI.
 */
export const SECURITY = '/usr/bin/security';

export function serviceFor(appId: string): string {
  return `dev-launcher.${appId}`;
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateSecretKey(key: string): string | null {
  return KEY_RE.test(key) ? null : 'Use letters, digits and _ (env var name)';
}

/** Quote a value for `security -i` command parsing. */
export function quoteForSecurity(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export interface SecretBackend {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, value: string): Promise<void>;
  remove(service: string, account: string): Promise<void>;
}

export const keychainBackend: SecretBackend = {
  get(service, account) {
    return new Promise((resolve) => {
      execFile(SECURITY, ['find-generic-password', '-s', service, '-a', account, '-w'], (err, stdout) => {
        resolve(err ? null : stdout.replace(/\n$/, ''));
      });
    });
  },
  set(service, account, value) {
    if (/[\r\n]/.test(value)) return Promise.reject(new Error('Secret values cannot contain line breaks'));
    return new Promise((resolve, reject) => {
      const p = spawn(SECURITY, ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => (err += d));
      p.on('error', reject);
      p.on('exit', (code) => (code === 0 && !err.trim() ? resolve() : reject(new Error(`Keychain write failed${err ? `: ${err.trim()}` : ''}`))));
      p.stdin.end(
        `add-generic-password -U -s ${quoteForSecurity(service)} -a ${quoteForSecurity(account)} -l ${quoteForSecurity(`Dev Launcher: ${account}`)} -w ${quoteForSecurity(value)}\n`,
      );
    });
  },
  remove(service, account) {
    return new Promise((resolve) => {
      execFile(SECURITY, ['delete-generic-password', '-s', service, '-a', account], () => resolve());
    });
  },
};

export class SecretsStore {
  constructor(private readonly backend: SecretBackend = keychainBackend) {}

  async status(appId: string, keys: string[]): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    await Promise.all(keys.map(async (k) => (out[k] = (await this.backend.get(serviceFor(appId), k)) !== null)));
    return out;
  }

  /** Values for spawning. Missing keys are simply left out. */
  async env(appId: string, keys: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    await Promise.all(
      keys.map(async (k) => {
        const v = await this.backend.get(serviceFor(appId), k);
        if (v !== null) out[k] = v;
      }),
    );
    return out;
  }

  async set(appId: string, key: string, value: string): Promise<void> {
    const err = validateSecretKey(key);
    if (err) throw new Error(err);
    if (!value) throw new Error('Empty value');
    await this.backend.set(serviceFor(appId), key, value);
  }

  async remove(appId: string, key: string): Promise<void> {
    await this.backend.remove(serviceFor(appId), key);
  }
}
