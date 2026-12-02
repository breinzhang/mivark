import { readFileSync } from 'node:fs';
import { argv, stdout } from 'node:process';

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    n: sorted.length,
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(0.95 * sorted.length) - 1],
    min: sorted[0],
    max: sorted.at(-1),
  };
}

const [file] = argv.slice(2);
if (!file) throw new Error('Usage: node summarize.mjs SAMPLE_FILE.ndjson');
const records = readFileSync(file, 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));

const timingFields = ['elapsedMs', 'openToToolbarMs', 'modeMs', 'rejectionMs', 'sourceSwitchMs'];
const fields = [
  ...timingFields,
  'appRssMiB',
  'appFootprintMiB',
  'webContentRssMiB',
  'webContentFootprintMiB',
];
const scenarios = {};
const MiB = 1024 ** 2;
for (const record of records) {
  if (record.error || !record.scenario) {
    throw new Error('Incomplete sample: ' + JSON.stringify(record));
  }
  const samples = (scenarios[record.scenario] ??= {});
  for (const field of timingFields) {
    if (field in record) (samples[field] ??= []).push(record[field]);
  }
  if (record.memory) {
    const webContent = record.memory.newWebKitProcesses.find(({ process }) =>
      process.startsWith('com.apple.WebKit.WebContent'),
    );
    (samples.appRssMiB ??= []).push(record.memory.app.rssBytes / MiB);
    (samples.appFootprintMiB ??= []).push(record.memory.app.physicalFootprintBytes / MiB);
    if (webContent) {
      (samples.webContentRssMiB ??= []).push(webContent.rssBytes / MiB);
      (samples.webContentFootprintMiB ??= []).push(webContent.physicalFootprintBytes / MiB);
    }
  }
}
function summarizeScenario(samples) {
  const summary = {};
  for (const field of fields) {
    if (samples[field]) summary[field] = stats(samples[field]);
  }
  return summary;
}

const summaries = Object.fromEntries(
  Object.entries(scenarios).map(([scenario, samples]) => [scenario, summarizeScenario(samples)]),
);

const closed = scenarios['repeat-closed'];
if (closed) {
  summaries.closedFirstFive = summarizeScenario(
    Object.fromEntries(
      Object.entries(closed).map(([field, values]) => [field, values.slice(0, 5)]),
    ),
  );
  summaries.closedLastFive = summarizeScenario(
    Object.fromEntries(Object.entries(closed).map(([field, values]) => [field, values.slice(-5)])),
  );
}
stdout.write(JSON.stringify(summaries, null, 2) + '\n');
