import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import {
  compareApk, compareDeb, compareVersions, findGlobalNpm, findOutdated, findVulnerabilities, indexByProduct, parseApkIndex, parseDebPackages, readBaseImages,
  readEntries, readGoModules, readIgnore, readLockfile, summarize,
} from './image-check.mjs';

const assertAscending = (compare, versions) => {
  for (let i = 1; i < versions.length; i++) {
    assert.ok(compare(versions[i - 1], versions[i]) < 0, `${versions[i - 1]} < ${versions[i]}`);
    assert.ok(compare(versions[i], versions[i - 1]) > 0, `${versions[i]} > ${versions[i - 1]}`);
    assert.equal(compare(versions[i], versions[i]), 0);
  }
};

const cve = (match, extra = {}) => ({
  id: 'CVE-2026-0001',
  metrics: { cvssMetricV31: [{ cvssData: { baseScore: 7.5 } }] },
  configurations: [{ nodes: [{ cpeMatch: [{ vulnerable: true, ...match }] }] }],
  ...extra,
});

const image = (artifact) => indexByProduct([{ image: 'example', artifacts: [{ locations: [], ...artifact }] }]);

const undici = image({ type: 'npm', name: 'undici', version: '8.13.1', cpes: [{ cpe: 'cpe:2.3:a:nodejs:undici:8.13.1:*:*:*:*:node.js:*:*' }] });

test('orders upstream versions', () => {
  assertAscending(compareVersions, ['1.0-rc1', '1.0', '1.0.1', '1.1.1', '1.1.1a', '1.1.1w', '1.2', '1.10', 'v2.0.0']);
  assert.equal(compareVersions('1.2', '1.2.0'), 0);
  assert.equal(compareVersions('v1.2.3+build.5', '1.2.3'), 0);
});

test('orders Alpine versions', () => {
  assertAscending(compareApk, ['1.2_alpha1-r0', '1.2_rc1-r5', '1.2-r0', '1.2-r1', '1.2_p1-r0', '1.2.1-r0', '1.2.1a-r0', '1.10-r0']);
  assertAscending(compareApk, ['3.0.13-r0', '3.0.15-r0']);
});

test('orders Debian versions', () => {
  assertAscending(compareDeb, ['1.0~rc1-1', '1.0-1', '1.0-1+deb13u1', '1.0-1+deb13u2', '1.0-10', '1.0a-1', '1.0+dfsg-1', '1.1-1', '1:0.5-1']);
});

test('reads the package indexes of the distributions', () => {
  assert.deepEqual([...parseApkIndex('C:Q1x=\nP:curl\nV:8.24.0-r0\nA:x86_64\n\nC:Q1y=\nP:busybox\nV:1.38.0-r13\n')], [['curl', '8.24.0-r0'], ['busybox', '1.38.0-r13']]);
  const packages = parseDebPackages('Package: curl\nVersion: 8.14.1-2\n\nPackage: curl\nVersion: 8.14.1-2+deb13u1\n');
  assert.equal(packages.get('curl'), '8.14.1-2+deb13u1');
});

test('finds packages that are behind, and none that the index does not know', () => {
  const artifacts = [{ name: 'curl', version: '8.23.0-r0' }, { name: 'busybox', version: '1.38.0-r13' }, { name: '.build-deps', version: '1' }];
  const index = new Map([['curl', '8.24.0-r0'], ['busybox', '1.38.0-r13']]);
  assert.deepEqual(findOutdated(artifacts, index, compareApk), [{ name: 'curl', version: '8.23.0-r0', latest: '8.24.0-r0' }]);
});

test('looks at globally installed npm packages, not at npm itself or what lies below them', () => {
  const artifact = (name, path) => ({ type: 'npm', name, locations: [{ path }] });
  const found = findGlobalNpm([
    artifact('wrangler', '/usr/local/lib/node_modules/wrangler/package.json'),
    artifact('@scope/tool', '/usr/lib/node_modules/@scope/tool/package.json'),
    artifact('undici', '/usr/local/lib/node_modules/wrangler/node_modules/undici/package.json'),
    artifact('npm', '/usr/local/lib/node_modules/npm/package.json'),
  ]);
  assert.deepEqual(found.map(({ name }) => name), ['wrangler', '@scope/tool']);
});

test('reads what a repository pins', () => {
  assert.deepEqual(readLockfile({ packages: { '': { dependencies: { a: '^1' }, devDependencies: { b: '^2' } }, 'node_modules/a': { version: '1.2.0' }, 'node_modules/b': { version: '2.0.0' } } }),
                   [{ name: 'a', version: '1.2.0' }, { name: 'b', version: '2.0.0' }]);
  assert.deepEqual(readGoModules('module example.com/app\n\ngo 1.27.5\n\nrequire (\n\tgolang.org/x/net v0.64.0\n\tgolang.org/x/text v0.30.0 // indirect\n)\n'),
                   [{ name: 'golang.org/x/net', version: 'v0.64.0' }]);
  assert.deepEqual(readBaseImages('FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine AS build\nFROM alpine:3.25\nFROM python:3.14-alpine\nFROM scratch\n'),
                   [{ name: 'golang', version: '1.27.5', suffix: '-alpine' }]);
});

test('reports a version inside the range, with the version that fixes it', () => {
  const match = { criteria: 'cpe:2.3:a:nodejs:undici:*:*:*:*:*:node.js:*:*', versionStartIncluding: '8.0.0', versionEndExcluding: '8.14.1' };
  const [found, ...more] = findVulnerabilities(cve(match), undici);
  assert.deepEqual([found.id, found.name, found.version, found.latest, found.score, more.length], ['CVE-2026-0001', 'undici', '8.13.1', '8.14.1', 7.5, 0]);
  assert.equal(findVulnerabilities(cve({ ...match, versionEndExcluding: '8.13.1' }), undici).length, 0);
  assert.equal(findVulnerabilities(cve({ ...match, versionStartIncluding: '8.14.0' }), undici).length, 0);
});

test('leaves out what nobody can act on', () => {
  const criteria = 'cpe:2.3:a:nodejs:undici:*:*:*:*:*:node.js:*:*';
  assert.equal(findVulnerabilities(cve({ criteria, versionEndIncluding: '9.0.0' }), undici).length, 0);
  assert.equal(findVulnerabilities(cve({ criteria, versionEndExcluding: '9.0.0' }, { vulnStatus: 'Rejected' }), undici).length, 0);
  assert.equal(findVulnerabilities(cve({ criteria, versionEndExcluding: '9.0.0', vulnerable: false }), undici).length, 0);
});

test('does not mix up products of the same name on another platform', () => {
  const jmespath = image({ type: 'python', name: 'jmespath', version: '1.1.0', cpes: [{ cpe: 'cpe:2.3:a:jmespath:jmespath:1.1.0:*:*:*:*:*:*:*' }] });
  assert.equal(findVulnerabilities(cve({ criteria: 'cpe:2.3:a:jmespath:jmespath:*:*:*:*:*:php:*:*', versionEndExcluding: '2.9.1' }), jmespath).length, 0);
  assert.equal(findVulnerabilities(cve({ criteria: 'cpe:2.3:a:jmespath:jmespath:*:*:*:*:*:*:*:*', versionEndExcluding: '2.9.1' }), jmespath).length, 1);
});

test('compares Alpine packages without the package revision and leaves Debian packages out', () => {
  const curl = (type, version) => image({ type, name: 'curl', version, cpes: [{ cpe: 'cpe:2.3:a:haxx:curl:8:*:*:*:*:*:*:*' }] });
  const fixed = cve({ criteria: 'cpe:2.3:a:haxx:curl:*:*:*:*:*:*:*:*', versionEndExcluding: '8.24.0' });
  assert.equal(findVulnerabilities(fixed, curl('apk', '8.24.0-r0')).length, 0);
  assert.equal(findVulnerabilities(fixed, curl('apk', '8.23.0-r4')).length, 1);
  assert.equal(findVulnerabilities(fixed, curl('deb', '8.14.1-2+deb13u1')).length, 0);
});

test('cuts the entries out of the stream, wherever a chunk ends', async () => {
  const feed = `{"resultsPerPage":3,"vulnerabilities":[${['CVE-1', 'CVE-2', 'CVE-3'].map((id) => JSON.stringify({ cve: { id, configurations: [{ nodes: [] }] } })).join(',')}]}`;
  for (const size of [1, 7, 40, feed.length]) {
    const ids = [];
    for await (const { id } of readEntries(Readable.from(feed.match(new RegExp(`.{1,${size}}`, 'g'))))) {
      ids.push(id);
    }
    assert.deepEqual(ids, ['CVE-1', 'CVE-2', 'CVE-3'], `chunks of ${size}`);
  }
});

test('an ignored finding needs a reason and an end', () => {
  const read = (entry) => readIgnore(JSON.stringify({ ignore: [entry] }), '2026-12-25');
  assert.ok(read({ id: 'CVE-2026-0001', reason: 'not reachable', until: '2027-03-01' }).has('CVE-2026-0001'));
  assert.equal(read({ id: 'CVE-2026-0001', reason: 'not reachable', until: '2026-12-24' }).size, 0);
  assert.throws(() => read({ id: 'CVE-2026-0001', until: '2027-03-01' }), /needs id, reason and until/);
});

test('the findings of a package stand in one line, the worst first', () => {
  const find = (id, score, latest) => ({ name: 'chromium', version: '159.0.1', id, score, latest });
  assert.deepEqual(summarize([find('CVE-1', 7.5, '159.0.2'), find('CVE-2', 9.6, '159.0.10'), find('CVE-2', 9.6, '159.0.10')]), [
    'chromium 159.0.1, fixed in 159.0.10: CVE-2 (9.6), CVE-1 (7.5)',
  ]);
  assert.match(summarize([1, 2, 3, 4, 5, 6, 7].map((number) => find(`CVE-${number}`, 8, '159.0.2')))[0], /CVE-5 \(8\) and 2 more$/);
});
