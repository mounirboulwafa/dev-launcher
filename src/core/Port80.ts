/**
 * Optional "use port 80" for the proxy, via a pf redirect 127.0.0.1:80 -> 127.0.0.1:<proxyPort>.
 *
 * Least invasive approach: the stock /etc/pf.conf already contains `rdr-anchor "com.apple/*"`, so rules can be
 * loaded into the sub-anchor `com.apple/dev-launcher` without editing any system file. The rule lives only in
 * memory: it disappears on reboot and is removed by `pfctl -a com.apple/dev-launcher -F all`.
 * Both directions need admin rights; the host app runs these with the macOS admin prompt after confirmation.
 */
export const PF_ANCHOR = 'com.apple/dev-launcher';

export function pfRule(proxyPort: number): string {
  if (!Number.isInteger(proxyPort) || proxyPort < 1024 || proxyPort > 65535) throw new Error('Invalid proxy port');
  return `rdr pass on lo0 inet proto tcp from any to 127.0.0.1 port 80 -> 127.0.0.1 port ${proxyPort}`;
}

/** Shell script run as root to enable the redirect. `pfctl -E` enables pf (reference-counted, harmless if already on). */
export function enableScript(proxyPort: number): string {
  return `echo '${pfRule(proxyPort)}' | /sbin/pfctl -a ${PF_ANCHOR} -f - 2>&1 && /sbin/pfctl -E 2>&1 | tail -1`;
}

export function disableScript(): string {
  return `/sbin/pfctl -a ${PF_ANCHOR} -F all 2>&1 | tail -1`;
}

/** Wrap a root shell script for `osascript -e`. Only our own fixed scripts go through here. */
export function osascriptAdmin(script: string, prompt: string): string {
  const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `do shell script "${q(script)}" with prompt "${q(prompt)}" with administrator privileges`;
}
