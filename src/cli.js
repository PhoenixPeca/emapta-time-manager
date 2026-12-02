// Usage: node src/cli.js [capture|clock-in|clock-out] [--live] [--no-notify]
//        node src/cli.js site    print the site profile in use (wording, hosts) and check data/site.json
//   capture     screenshot only (default)
//   clock-in    dry run: find and check the Clock-In button, press nothing
//   clock-out   dry run: find and check the Clock-Out button, press nothing
//   --live      really press it; also needs ALLOW_CLOCK_ACTIONS=yes in the environment
//   --no-notify skip Pushover (for testing)
const args = process.argv.slice(2);
if (args[0] === 'site') {
  const { site, siteStatus, SITE_FILE } = await import('./site.js');
  const { source, problems } = siteStatus();
  console.log(JSON.stringify(site, null, 2));
  console.log(`\nSource: ${source === 'built-in' ? `built-in (no ${SITE_FILE})` : `${source} + built-in fallbacks`}`);
  console.log(problems.length ? `Problems:\n${problems.map((p) => `  - ${p}`).join('\n')}` : 'No problems.');
  process.exit(problems.length ? 1 : 0);
}
const { startRun, events } = await import('./runner.js');
const notify = !args.includes('--no-notify');
const live = args.includes('--live');
const action = args.find((a) => !a.startsWith('--')) || 'capture';
if (!['capture', 'clock-in', 'clock-out'].includes(action)) {
  console.error(`Unknown action "${action}". Use capture, clock-in or clock-out.`);
  process.exit(2);
}
if (live) {
  if (process.env.ALLOW_CLOCK_ACTIONS !== 'yes') {
    console.error('Refusing: --live needs ALLOW_CLOCK_ACTIONS=yes in the environment. Nothing was started.');
    process.exit(2);
  }
  console.log(`Live ${action}: the button on MyEmapta will be pressed.`);
} else if (action !== 'capture') {
  console.log(`Dry run ${action}: nothing will be pressed.`);
}
const t0 = Date.now();
let last = t0;
let printed = 0;
events.on('run', (run) => {
  for (; printed < run.log.length; printed++) {
    const l = run.log[printed];
    const at = Date.parse(l.at);
    console.log(`${l.at.slice(11, 19)}  +${((at - last) / 1000).toFixed(1).padStart(5)}s  ${l.msg}`);
    last = at;
  }
});

let promise;
try {
  ({ promise } = startRun('cli', { notify, action, live }));
} catch (e) {
  console.error(`Not started: ${e.message}`);
  process.exit(e.code === 'BUSY' ? 3 : 2);
}
const run = await promise;
const total = ((Date.now() - t0) / 1000).toFixed(1);
console.log(
  run.status === 'delivered'
    ? `\nDone in ${total}s (${run.mode}${run.outcome ? ', ' + run.outcome : ''}). Screenshot: data${run.shot}`
    : `\nFailed after ${total}s: ${run.error}${run.mode === 'live' ? (run.clicked ? ' [button WAS pressed]' : ' [nothing pressed]') : ''}`,
);
process.exit(run.status === 'delivered' ? 0 : 1);
