// Dev Launcher supervisor: runs as a user LaunchAgent (Electron binary with ELECTRON_RUN_AS_NODE=1, or plain node).
// Owns the apps, proxy and control socket so servers survive the UI quitting or crashing.
import fs from 'node:fs';
import path from 'node:path';
import { Launcher } from '../core/Launcher';
import { ControlServer } from '../core/ControlServer';
import { osNotify } from '../core/HostActions';

declare const __DL_VERSION__: string;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const dataDir = arg('--data-dir');
if (!dataDir || !fs.existsSync(dataDir)) {
  console.error(`[supervisor] --data-dir missing or not found: ${dataDir}`);
  process.exit(2); // non-zero: launchd will retry (ThrottleInterval)
}

const log = (...a: unknown[]) => console.log(new Date().toISOString(), '[supervisor]', ...a);

async function main(): Promise<void> {
  const launcher = new Launcher({ dataDir: dataDir!, mode: 'supervisor', version: typeof __DL_VERSION__ === 'string' ? __DL_VERSION__ : 'dev' });
  const control = new ControlServer(path.join(dataDir!, 'dl.sock'), {
    dispatch: (cmd, ctx) => launcher.handle(cmd, ctx),
    onLog: (fn) => {
      launcher.on('log', fn);
      return () => launcher.off('log', fn);
    },
    onDisconnect: (ctx) => launcher.setSamplingVote(`conn:${ctx.connId}`, false),
  });

  launcher.on('state', (apps, groups) => control.broadcast({ event: 'state', apps, groups }));
  launcher.on('log', (appId, line) => control.broadcast({ event: 'log', appId, line }));
  launcher.on('stats', (stats) => control.broadcast({ event: 'stats', stats }));
  launcher.on('notify', (kind: string, title: string, body: string, appId: string) => {
    if (control.subscriberCount > 0) control.broadcast({ event: 'notify', kind, title, body, appId });
    else if (launcher.settings.get().notifications[kind as 'crash']) void osNotify(title, body); // no UI connected
  });

  await control.start(); // throws if another instance is already serving the socket
  await launcher.init();
  log(`started pid ${process.pid}, data ${dataDir}, ${launcher.registry.apps().length} apps`);

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log(`${sig}: stopping apps it started`);
    control.stop();
    launcher.dispose();
    await Promise.race([launcher.stopSpawned(), new Promise((r) => setTimeout(r, 10_000))]);
    process.exit(0); // clean exit: launchd won't restart (KeepAlive SuccessfulExit=false)
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('uncaughtException', (e) => log('uncaught', e)); // keep supervising; log for diagnosis
  process.on('unhandledRejection', (e) => log('unhandled rejection', e));
}

main().catch((e) => {
  console.error('[supervisor] failed to start:', e);
  process.exit(1);
});
