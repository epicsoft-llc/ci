#!/usr/bin/env node
// Checks published images without starting them: which packages have an update, which carry a known vulnerability.
//   image-check.mjs updates|vulnerabilities <image>...
// Exit codes: 0 nothing open, 3 something open, 1 the check itself failed. Usage and rules: README.md.
import { execFile, execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createGunzip, gunzipSync } from 'node:zlib';

const FEED = process.env.IMAGE_CHECK_FEED ?? 'https://nvd.epicsoft.one';
const MIN_SCORE = Number(process.env.IMAGE_CHECK_MIN_SCORE ?? 7);
const IGNORE_FILE = '.image-check.json';
const SBOM_LIMIT = 512 * 1024 * 1024;
const UNPACKED_LIMIT = 256 * 1024 * 1024;
const PARALLEL = 6;
const OPEN = 3;
const MAX_LISTED = 5;
const run = promisify(execFile);
const ENTRY_START = '{"cve":{"id":"';
const PRE_RELEASE = /^(alpha|beta|canary|cr|dev|m|milestone|next|pre|preview|rc|snapshot)$/;
const APK_SUFFIXES = { alpha: -4, beta: -3, pre: -2, rc: -1, cvs: 1, svn: 2, git: 3, hg: 4, p: 5 };
const UBUNTU_COMPONENTS = ['main', 'universe'];

// A CVE names the platform of a product: jmespath for PHP is not jmespath for Python.
const PLATFORMS = {
  npm: ['node.js'],
  python: ['python'],
  'go-module': ['go'],
  'java-archive': ['java', 'maven'],
  gem: ['ruby'],
  'php-composer': ['php'],
  apk: ['linux', 'linux_kernel', 'alpine_linux'],
};

const compare = (a, b) => (a < b ? -1 : Number(a > b));

const compareNumbers = (a, b) => compare(BigInt(a || 0), BigInt(b || 0));

async function fetchOk(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (response.ok) {
        return response;
      }
      throw new Error(`${url} answers ${response.status}`);
    } catch (error) {
      if (attempt === 3) {
        throw error;
      }
    }
  }
}

const fetchJson = async (url) => (await fetchOk(url)).json();

// Debian offers some of its indexes only as .xz, which Node.js cannot read itself.
const unpack = (url, content) => (url.endsWith('.xz') ? execFileSync('xzcat', { input: content, maxBuffer: UNPACKED_LIMIT }) : gunzipSync(content));

const fetchUnpacked = async (url) => unpack(url, Buffer.from(await (await fetchOk(url)).arrayBuffer())).toString('latin1');

async function mapParallel(items, work) {
  const results = [];
  const queue = [...items.entries()];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      results[next[0]] = await work(next[1]);
    }
  }));
  return results;
}

/* ---------- versions ---------- */

// Loose order for upstream versions: numbers by value, "rc" and the like before the release, other letters after it.
export function compareVersions(a, b) {
  const split = (version) => version.toLowerCase().replace(/^v(?=\d)|\+.*$/g, '').match(/\d+|[a-z]+/g) ?? [];
  const rank = (part) => (PRE_RELEASE.test(part) ? -1 : Number(/[a-z]/.test(part)));
  const [left, right] = [split(a), split(b)];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const [x, y] = [left[i] ?? '', right[i] ?? ''];
    const result = compare(rank(x), rank(y)) || (rank(x) ? compare(x, y) : compareNumbers(x, y));
    if (result) {
      return result;
    }
  }
  return 0;
}

// Alpine: 1.2.3a_rc1_p2-r4, see apk-package(5).
export function compareApk(a, b) {
  const split = (version) => {
    const [, numbers, letter, suffixes, revision] = /^([\d.]+)([a-z]?)((?:_[a-z]+\d*)*)(?:~[0-9a-f]+)?(?:-r(\d+))?$/.exec(version) ?? [];
    return { numbers: (numbers ?? '0').split('.'), letter: letter ?? '', suffixes: (suffixes ?? '').split('_').slice(1), revision: revision ?? '0' };
  };
  const [left, right] = [split(a), split(b)];
  for (let i = 0; i < Math.max(left.numbers.length, right.numbers.length); i++) {
    const result = compareNumbers(left.numbers[i], right.numbers[i]);
    if (result) {
      return result;
    }
  }
  if (left.letter !== right.letter) {
    return compare(left.letter, right.letter);
  }
  for (let i = 0; i < Math.max(left.suffixes.length, right.suffixes.length); i++) {
    const [x, y] = [left.suffixes[i], right.suffixes[i]].map((suffix) => /^([a-z]*)(\d*)$/.exec(suffix ?? ''));
    const result = compare(APK_SUFFIXES[x[1]] ?? 0, APK_SUFFIXES[y[1]] ?? 0) || compareNumbers(x[2], y[2]);
    if (result) {
      return result;
    }
  }
  return compareNumbers(left.revision, right.revision);
}

// Debian and Ubuntu: epoch:upstream-revision, see deb-version(7). '~' sorts before everything, even the end.
export function compareDeb(a, b) {
  const split = (version) => {
    const [, epoch, rest] = /^(?:(\d+):)?(.*)$/.exec(version);
    const dash = rest.lastIndexOf('-');
    return [epoch ?? '0', dash < 0 ? rest : rest.slice(0, dash), dash < 0 ? '' : rest.slice(dash + 1)];
  };
  const order = (char) => (char === undefined ? 0 : char === '~' ? -1 : /[a-z]/i.test(char) ? char.charCodeAt(0) : char.charCodeAt(0) + 256);
  const comparePart = (x, y) => {
    const [left, right] = [x.match(/\d+|\D+/g) ?? [], y.match(/\d+|\D+/g) ?? []];
    if (/^\d/.test(left[0] ?? '')) left.unshift('');
    if (/^\d/.test(right[0] ?? '')) right.unshift('');
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const [p, q] = [left[i] ?? '', right[i] ?? ''];
      if (i % 2) {
        const result = compareNumbers(p, q);
        if (result) return result;
      } else {
        for (let c = 0; c < Math.max(p.length, q.length); c++) {
          const result = compare(order(p[c]), order(q[c]));
          if (result) return result;
        }
      }
    }
    return 0;
  };
  const [left, right] = [split(a), split(b)];
  return compareNumbers(left[0], right[0]) || comparePart(left[1], right[1]) || comparePart(left[2], right[2]);
}

/* ---------- what is in an image ---------- */

async function readImage(image) {
  const { stdout } = await run('syft', ['scan', `registry:${image}`, '--output', 'syft-json'], { maxBuffer: SBOM_LIMIT }).catch(({ stderr, message }) => {
    throw new Error(`${image} cannot be read: ${stderr?.trim().split('\n').at(-1) || message}`);
  });
  const { artifacts, distro } = JSON.parse(stdout);
  return { image, artifacts, distro };
}

/* ---------- updates ---------- */

export function parseApkIndex(text, packages = new Map()) {
  for (const [, name, version] of text.matchAll(/^P:(.+)\nV:(.+)$/gm)) {
    packages.set(name, version);
  }
  return packages;
}

export function parseDebPackages(text, packages = new Map()) {
  for (const block of text.split('\n\n')) {
    const name = /^Package: (.+)$/m.exec(block)?.[1];
    const version = /^Version: (.+)$/m.exec(block)?.[1];
    if (name && version && (!packages.has(name) || compareDeb(packages.get(name), version) < 0)) {
      packages.set(name, version);
    }
  }
  return packages;
}

function getIndexUrls({ id, versionID, versionCodename }) {
  if (id === 'alpine') {
    const branch = /^\d+\.\d+\.\d+$/.test(versionID) ? `v${versionID.replace(/\.\d+$/, '')}` : 'edge';
    return ['main', 'community'].map((repository) => `https://dl-cdn.alpinelinux.org/alpine/${branch}/${repository}/x86_64/APKINDEX.tar.gz`);
  }
  if (id === 'debian') {
    return [
      ...['', '-updates'].map((suite) => `https://deb.debian.org/debian/dists/${versionCodename}${suite}/main/binary-amd64/Packages.xz`),
      `https://security.debian.org/debian-security/dists/${versionCodename}-security/main/binary-amd64/Packages.xz`,
    ];
  }
  if (id === 'ubuntu') {
    return ['', '-updates', '-security'].flatMap((suite) => UBUNTU_COMPONENTS.map(
      (component) => `https://archive.ubuntu.com/ubuntu/dists/${versionCodename}${suite}/${component}/binary-amd64/Packages.xz`,
    ));
  }
  return [];
}

const indexes = new Map();

function getIndex(distro) {
  const urls = getIndexUrls(distro);
  const key = urls.join(' ');
  if (!indexes.has(key)) {
    const parse = distro.id === 'alpine' ? parseApkIndex : parseDebPackages;
    indexes.set(key, Promise.all(urls.map(fetchUnpacked)).then((texts) => texts.reduce((packages, text) => parse(text, packages), new Map())));
  }
  return indexes.get(key);
}

export function findOutdated(artifacts, index, compareWith) {
  return artifacts
    .filter(({ name, version }) => index.has(name) && compareWith(version, index.get(name)) < 0)
    .map(({ name, version }) => ({ name, version, latest: index.get(name) }));
}

// npm belongs to Node.js and moves with it; everything else that is installed globally was chosen for the image.
export function findGlobalNpm(artifacts) {
  return artifacts.filter(({ type, name, locations }) => type === 'npm' && !['npm', 'corepack'].includes(name)
    && locations.some(({ path }) => new RegExp(`^/usr/(local/)?lib/node_modules/${name}/package\\.json$`).test(path)));
}

async function findNpmUpdates(packages) {
  const latest = await mapParallel(packages, async ({ name }) => (await fetchJson(`https://registry.npmjs.org/${name.replace('/', '%2F')}/latest`)).version);
  return packages.map(({ name, version }, i) => ({ name, version, latest: latest[i] })).filter(({ version, latest: newest }) => compareVersions(version, newest) < 0);
}

async function findImageUpdates({ artifacts, distro }) {
  const index = await getIndex(distro);
  const [type, compareWith] = distro.id === 'alpine' ? ['apk', compareApk] : ['deb', compareDeb];
  return [...findOutdated(artifacts.filter((artifact) => artifact.type === type), index, compareWith), ...await findNpmUpdates(findGlobalNpm(artifacts))];
}

export function readLockfile({ packages }) {
  const { dependencies = {}, devDependencies = {} } = packages[''];
  return Object.keys({ ...dependencies, ...devDependencies }).map((name) => ({ name, version: packages[`node_modules/${name}`].version }));
}

export function readGoModules(text) {
  return [...text.matchAll(/^(?:require )?\s*([\w.-]+\.[\w.-]+\/\S+) (v\S+)$/gm)].map(([, name, version]) => ({ name, version }));
}

// Only tags with all three numbers stand still, "3.25" and "alpine" move with every build.
export function readBaseImages(dockerfile) {
  return [...dockerfile.matchAll(/^FROM (?:--platform=\S+ )?([a-z\d/._-]+):(\d+\.\d+\.\d+)(-\S+)?/gm)].map(([, name, version, suffix = '']) => ({ name, version, suffix }));
}

async function findBaseImageUpdate({ name, version, suffix }) {
  const major = version.split('.')[0];
  const repository = name.includes('/') ? name : `library/${name}`;
  const { results } = await fetchJson(`https://hub.docker.com/v2/repositories/${repository}/tags?page_size=100&name=${major}.`);
  const latest = results.map((tag) => tag.name)
    .filter((tag) => tag.endsWith(suffix) && /^\d+\.\d+\.\d+$/.test(tag.slice(0, tag.length - suffix.length)) && tag.startsWith(`${major}.`))
    .map((tag) => tag.slice(0, tag.length - suffix.length)).sort(compareVersions).at(-1);
  return latest && compareVersions(version, latest) < 0 ? [{ name, version: version + suffix, latest: latest + suffix }] : [];
}

async function findRepositoryUpdates() {
  const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined);
  const lockfile = read('package-lock.json');
  const goModules = readGoModules((read('go.mod') ?? '').replace(/^.*\/\/ indirect$/gm, ''));
  const dockerfiles = readdirSync('.').filter((file) => /^(Dockerfile.*|.*\.Dockerfile)$/.test(file));
  const [npm, go, bases] = await Promise.all([
    lockfile ? findNpmUpdates(readLockfile(JSON.parse(lockfile))) : [],
    mapParallel(goModules, async ({ name, version }) => {
      const { Version: latest } = await fetchJson(`https://proxy.golang.org/${name.replace(/[A-Z]/g, (char) => `!${char.toLowerCase()}`)}/@latest`);
      return compareVersions(version, latest) < 0 ? [{ name, version, latest }] : [];
    }),
    mapParallel(dockerfiles.flatMap((file) => readBaseImages(readFileSync(file, 'utf8'))), findBaseImageUpdate),
  ]);
  return [...npm, ...go.flat(), ...bases.flat()];
}

/* ---------- vulnerabilities ---------- */

const splitCpe = (cpe) => cpe.split(/(?<!\\):/);

// vendor:product -> packages. Debian and Ubuntu fix old versions in place, for them only 'updates' tells the truth.
export function indexByProduct(images) {
  const products = new Map();
  for (const { image, artifacts } of images) {
    for (const { type, name, version, cpes } of artifacts.filter((artifact) => artifact.type in PLATFORMS)) {
      const upstream = type === 'apk' ? version.replace(/-r\d+$/, '') : version.replace(/^go(?=\d)/, '');
      for (const product of new Set(cpes.map(({ cpe }) => splitCpe(cpe).slice(3, 5).join(':')))) {
        products.set(product, [...products.get(product) ?? [], { image, type, name, version: upstream }]);
      }
    }
  }
  return products;
}

function isAffected({ type, version }, match) {
  const platform = splitCpe(match.criteria)[10];
  const { versionStartIncluding: from, versionStartExcluding: after, versionEndExcluding: fixed } = match;
  return (['*', '-'].includes(platform) || PLATFORMS[type].includes(platform)) && compareVersions(version, fixed) < 0
    && (!from || compareVersions(version, from) >= 0) && (!after || compareVersions(version, after) > 0);
}

function getScore({ cvssMetricV40, cvssMetricV31, cvssMetricV30, cvssMetricV2 } = {}) {
  return (cvssMetricV40 ?? cvssMetricV31 ?? cvssMetricV30 ?? cvssMetricV2)?.[0].cvssData.baseScore ?? 0;
}

// Only what somebody can act on: a range with a fixed version. Without one there is nothing to install.
export function findVulnerabilities({ id, vulnStatus, metrics, configurations = [] }, products) {
  if (vulnStatus === 'Rejected') {
    return [];
  }
  const matches = configurations.flatMap(({ nodes }) => nodes).flatMap(({ cpeMatch }) => cpeMatch).filter(({ vulnerable, versionEndExcluding }) => vulnerable && versionEndExcluding);
  return matches.flatMap((match) => (products.get(splitCpe(match.criteria).slice(3, 5).join(':')) ?? [])
    .filter((item) => isAffected(item, match))
    .map((item) => ({ ...item, id, score: getScore(metrics), latest: match.versionEndExcluding })));
}

// A year has several hundred megabytes in one line, so the entries are cut out of the stream one by one.
export async function* readEntries(stream) {
  let rest = '';
  let header = true;
  for await (const chunk of stream) {
    const parts = (rest + chunk).split(ENTRY_START);
    rest = parts.pop();
    for (const part of parts) {
      if (!header) {
        yield parseEntry(part);
      }
      header = false;
    }
  }
  if (!header) {
    yield parseEntry(rest);
  }
}

const parseEntry = (text) => JSON.parse(`${ENTRY_START}${text.replace(/(,|\]\})\s*$/, '')}`).cve;

async function readFeed(products) {
  const properties = await (await fetchOk(`${FEED}/cache.properties`)).text();
  const years = [...properties.matchAll(/^lastModifiedDate\.(\d{4})=/gm)].map(([, year]) => year);
  if (!years.length) {
    throw new Error(`${FEED} lists no years`);
  }
  // curl to a file first: read straight from the network, parsing holds up the download and it takes five times as long.
  const directory = mkdtempSync(join(tmpdir(), 'image-check-'));
  try {
    const files = years.map((year) => `nvdcve-${year}.json.gz`);
    await mapParallel(files, (file) => run('curl', ['-fsS', '--retry', '3', '-o', join(directory, file), `${FEED}/${file}`]));
    const vulnerabilities = [];
    for (const file of files) {
      for await (const cve of readEntries(createReadStream(join(directory, file)).pipe(createGunzip()).setEncoding('utf8'))) {
        vulnerabilities.push(...findVulnerabilities(cve, products));
      }
    }
    return vulnerabilities;
  } finally {
    rmSync(directory, { recursive: true });
  }
}

/* ---------- report ---------- */

export function readIgnore(text, today) {
  const { ignore } = JSON.parse(text);
  const broken = ignore.find(({ id, reason, until }) => !id || !reason || !/^\d{4}-\d\d-\d\d$/.test(until));
  if (broken) {
    throw new Error(`${IGNORE_FILE}: an entry needs id, reason and until (YYYY-MM-DD): ${JSON.stringify(broken)}`);
  }
  return new Set(ignore.filter(({ until }) => until >= today).map(({ id }) => id));
}

// One line per package: a browser alone brings more than fifty at a time.
export function summarize(vulnerabilities) {
  return [...Map.groupBy(vulnerabilities, ({ name, version }) => `${name} ${version}`)].map(([title, items]) => {
    const latest = items.map((item) => item.latest).sort(compareVersions).at(-1);
    const scores = new Map(items.toSorted((left, right) => right.score - left.score || left.id.localeCompare(right.id)).map(({ id, score }) => [id, score]));
    const listed = [...scores].slice(0, MAX_LISTED).map(([id, score]) => `${id} (${score})`).join(', ');
    return `${title}, fixed in ${latest}: ${listed}${scores.size > MAX_LISTED ? ` and ${scores.size - MAX_LISTED} more` : ''}`;
  });
}

function print(title, lines) {
  console.log(`\n${title}`);
  for (const line of lines.length ? [...new Set(lines)].sort() : ['nothing open']) {
    console.log(`  ${line}`);
  }
}

async function checkUpdates(images, ignored) {
  const isOpen = ({ name }) => !ignored.has(name);
  const describe = ({ name, version, latest }) => `${name} ${version} -> ${latest}`;
  const [repository, ...perImage] = await Promise.all([findRepositoryUpdates(), ...images.map(findImageUpdates)]);
  print('This repository', repository.filter(isOpen).map(describe));
  images.forEach(({ image }, i) => print(image, perImage[i].filter(isOpen).map(describe)));
  return [repository, ...perImage].flat().filter(isOpen).length;
}

async function checkVulnerabilities(images, ignored) {
  const open = (await readFeed(indexByProduct(images))).filter(({ id, name, score }) => score >= MIN_SCORE && !ignored.has(id) && !ignored.has(name));
  for (const { image, artifacts } of images) {
    print(image, summarize(open.filter((item) => item.image === image)));
    if (artifacts.some(({ type }) => type === 'deb')) {
      console.log('  (Debian and Ubuntu packages: see the check for updates, their fixes keep the old version number)');
    }
  }
  return new Set(open.map(({ image, name, version, id }) => [image, name, version, id].join(' '))).size;
}

async function main([mode, ...names]) {
  const checks = { updates: checkUpdates, vulnerabilities: checkVulnerabilities };
  if (!(mode in checks) || !names.length) {
    throw new Error('Usage: image-check.mjs updates|vulnerabilities <image>...');
  }
  const ignored = existsSync(IGNORE_FILE) ? readIgnore(readFileSync(IGNORE_FILE, 'utf8'), new Date().toISOString().slice(0, 10)) : new Set();
  const count = await checks[mode](await mapParallel(names, readImage), ignored);
  console.log(count ? `\nOpen ${mode}: ${count}` : `\nNo open ${mode}`);
  return count ? OPEN : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2)).catch((error) => {
    console.error(`The check failed: ${error.message}`);
    return 1;
  });
}
