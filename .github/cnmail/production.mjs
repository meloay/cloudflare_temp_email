import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';

const upstream = 'dreamhunter2333/cloudflare_temp_email';
const account = '128a9ef8b2ba16d6bce55b39c5446fba';
const db = '5645e2a4-fe70-4e22-93a7-ee8de8d96517';
const backend = 'domailapi';
const frontend = 'domail-sky-489b';
const apiUrl = 'https://api.cnmail.uk';
const frontendUrl = 'https://mail.cnmail.uk';
// Advance these only after reviewing and applying the release's D1 migrations.
const approvedDbTree = '18f416cc054450e1e1bc91b07fdf22746567291b';
const requiredDbVersion = 'v0.0.12';
const migrationObjects = [
  'raw_mail_chunks', 'idx_raw_mails_cleanup_unknown',
  'idx_raw_mails_source_domain_created_at', 'idx_address_expires_at',
  'idx_raw_mails_raw_chunk_key',
];

function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

function need(key) {
  if (!process.env[key]) throw new Error(`Missing required configuration: ${key}`);
  return process.env[key];
}

async function cf(path, token, options = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
    ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60000),
  });
  const payload = await res.json();
  if (!res.ok || !payload.success) {
    throw new Error(`Cloudflare ${options.method || 'GET'} ${path}: HTTP ${res.status}, codes ${(payload.errors || []).map(e => e.code).join(',')}`);
  }
  return payload.result;
}

function validateTree(tree) {
  if (tree !== approvedDbTree) {
    throw new Error('Deployment paused: upstream db/ differs from the reviewed baseline. Review and apply any required D1 migration before advancing the baseline.');
  }
}

function validateSchema(rows) {
  const state = rows[0]?.results?.[0];
  if (!rows[0]?.success || state?.version !== requiredDbVersion || state?.objects !== migrationObjects.length ||
      state?.expires !== 1 || state?.chunks !== 1) {
    throw new Error('Deployment paused: production D1 version or schema is missing required migrations.');
  }
}

async function publicVersion() {
  const res = await fetch(`${apiUrl}/open_api/settings?deployment_check=${Date.now()}`, {
    signal: AbortSignal.timeout(15000), cache: 'no-store',
  });
  if (!res.ok) throw new Error(`Production API returned HTTP ${res.status}`);
  return (await res.json()).version;
}

function compareVersion(a, b) {
  const parse = v => {
    if (!/^v\d+\.\d+\.\d+$/.test(v)) throw new Error('Unexpected release version format');
    return v.slice(1).split('.').map(Number);
  };
  const lhs = parse(a);
  const rhs = parse(b);
  const differing = lhs.findIndex((part, index) => part !== rhs[index]);
  return differing === -1 ? 0 : Math.sign(lhs[differing] - rhs[differing]);
}

async function check() {
  const release = JSON.parse(gh('api', `repos/${upstream}/releases/latest`));
  const tag = release.tag_name;
  if (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('Expected an upstream stable release');
  const { sha: commit, commit: data } = JSON.parse(gh('api', `repos/${upstream}/commits/${tag}`));
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Missing immutable release commit');
  const { tree } = JSON.parse(gh('api', `repos/${upstream}/git/trees/${data.tree.sha}`));
  validateTree(tree.find(entry => entry.path === 'db')?.sha);
  const sql = `SELECT (SELECT value FROM settings WHERE key='db_version') AS version,
    (SELECT COUNT(*) FROM sqlite_schema WHERE name IN (${migrationObjects.map(name => `'${name}'`).join(',')})) AS objects,
    (SELECT COUNT(*) FROM pragma_table_info('address') WHERE name='expires_at') AS expires,
    (SELECT COUNT(*) FROM pragma_table_info('raw_mails') WHERE name='raw_chunk_key') AS chunks;`;
  validateSchema(await cf(`/d1/database/${db}/query`, need('CF_D1_READ_TOKEN'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sql }),
  }));
  const online = await publicVersion();
  const difference = compareVersion(tag, online);
  if (difference < 0) throw new Error('Deployment paused: existing production version is newer than the release.');
  console.log(`D1 gate passed for ${tag}, production currently reports ${online}.`);
  let update = difference > 0;
  if (!update && process.env.GITHUB_OUTPUT) {
    const dir = mkdtempSync(join(tmpdir(), 'cnmail-index-'));
    gh('release', 'download', tag, '-R', upstream, '-p', 'frontend.zip', '-D', dir);
    const html = execFileSync('unzip', ['-p', join(dir, 'frontend.zip'), 'index.html'], { encoding: 'utf8' });
    const page = await fetch(`${frontendUrl}/?deployment_check=${Date.now()}`, { signal: AbortSignal.timeout(15000) });
    if (!page.ok) throw new Error(`Production frontend returned HTTP ${page.status}`);
    update = !(await page.text()).includes(frontendEntry(html));
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `tag=${tag}\ncommit=${commit}\nupdate=${update}\n`);
}

function frontendEntry(html) {
  const entry = html.match(/src="(\/assets\/index-[^"]+\.js)"/)?.[1];
  if (!entry) throw new Error('Missing frontend entry asset');
  return entry;
}

async function prepareFrontend(directory, token) {
  const script = `/workers/scripts/${frontend}`;
  const types = {
    '.css': 'text/css', '.html': 'text/html', '.ico': 'image/x-icon',
    '.js': 'application/javascript', '.png': 'image/png',
    '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json',
  };
  const manifest = {};
  const files = new Map();
  for (const file of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (file.isDirectory()) continue;
    const absolute = join(file.parentPath, file.name);
    const extension = extname(file.name);
    const type = types[extension];
    if (!file.isFile() || !type) throw new Error(`Unsupported frontend asset: ${file.name}`);
    const content = readFileSync(absolute);
    const base64 = content.toString('base64');
    const hash = createHash('sha256').update(base64 + extension.slice(1)).digest('hex').slice(0, 32);
    manifest[absolute.slice(directory.length)] = { hash, size: content.length };
    files.set(hash, { base64, type });
  }
  const session = await cf(`${script}/assets-upload-session`, token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ manifest }),
  });
  if (!session.jwt || !Array.isArray(session.buckets)) throw new Error('Invalid frontend upload session');
  let completion = session.buckets.length ? undefined : session.jwt;
  for (const bucket of session.buckets) {
    const form = new FormData();
    for (const hash of bucket) {
      const asset = files.get(hash);
      if (!asset) throw new Error('Cloudflare requested an unknown frontend asset');
      form.set(hash, new Blob([asset.base64], { type: asset.type }), hash);
    }
    const result = await cf('/workers/assets/upload?base64=true', session.jwt, { method: 'POST', body: form });
    completion = result?.jwt ?? completion;
  }
  if (!completion) throw new Error('Frontend asset upload did not complete');
  const settings = await cf(`${script}/settings`, token);
  if (settings.bindings.length) throw new Error('Unexpected bindings on the static frontend Worker');
  const form = new FormData();
  form.set('metadata', new Blob([JSON.stringify({
    compatibility_date: settings.compatibility_date,
    compatibility_flags: settings.compatibility_flags,
    assets: { jwt: completion, config: { not_found_handling: 'single-page-application' } },
  })], { type: 'application/json' }));
  return { script, form };
}

async function deploy() {
  const token = need('CLOUDFLARE_API_TOKEN');
  const tag = need('RELEASE_TAG');
  if (gh('api', `repos/${upstream}/commits/${tag}`, '--jq', '.sha').trim() !== need('RELEASE_COMMIT')) {
    throw new Error('The release tag changed after the migration check.');
  }
  const dir = mkdtempSync(join(tmpdir(), 'cnmail-release-'));
  gh('release', 'download', tag, '-R', upstream, '-p', 'worker.js', '-p', 'frontend.zip', '-D', dir);
  const assets = join(dir, 'frontend');
  execFileSync('unzip', ['-q', join(dir, 'frontend.zip'), '-d', assets]);
  const index = join(assets, 'index.html');
  const html = readFileSync(index, 'utf8');
  const config = '<script id="app-config" type="application/json">{}</script>';
  if (!html.includes(config)) throw new Error('Unexpected frontend release configuration format');
  const entry = frontendEntry(html);
  writeFileSync(index, html.replace(config, config.replace('{}', JSON.stringify({ API_BASE: apiUrl, DEFAULT_LANG: 'zh' }))));
  const frontendUpload = await prepareFrontend(assets, token);
  const script = `/workers/scripts/${backend}`;
  const metadata = await cf(`${script}/settings`, token);
  const { bindings, compatibility_date, compatibility_flags, observability, logpush, tail_consumers, placement } = metadata;
  if (!bindings.some(b => b.type === 'd1' && b.name === 'DB' && (b.database_id ?? b.id) === db)) {
    throw new Error('Production Worker is not bound to the checked D1 database.');
  }
  const form = new FormData();
  form.set('metadata', new Blob([JSON.stringify({
    main_module: 'worker.js', bindings: bindings.filter(b => !b.type.startsWith('secret_')),
    keep_bindings: ['secret_text', 'secret_key'], compatibility_date, compatibility_flags,
    observability, logpush, tail_consumers, placement, annotations: { 'workers/message': `Deploy ${tag}` },
  })], { type: 'application/json' }));
  form.set('worker.js', new Blob([readFileSync(join(dir, 'worker.js'))], { type: 'application/javascript+module' }), 'worker.js');
  await cf(script, token, { method: 'PUT', body: form });
  console.log(`Published ${backend}.`);
  await cf(frontendUpload.script, token, { method: 'PUT', body: frontendUpload.form });
  console.log(`Published ${frontend}.`);
  for (let attempt = 0; attempt < 6; attempt++) {
    const page = await fetch(`${frontendUrl}/?deployment_check=${Date.now()}`, { signal: AbortSignal.timeout(15000) });
    if (await publicVersion() === tag && page.ok && (await page.text()).includes(entry)) {
      console.log(`Verified both production Workers at ${tag}.`);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw new Error('Deployment completed but production verification did not converge.');
}

try {
  if (process.argv[2] === 'check') await check();
  else if (process.argv[2] === 'deploy') await deploy();
  else if (process.argv[2] === 'self-test') {
    const assert = (await import('node:assert/strict')).default;
    assert.throws(() => validateTree('unreviewed'), /paused/);
    assert.throws(() => validateSchema([{ success: true, results: [{ version: 'v0.0.9', objects: 2 }] }]), /paused/);
    assert.throws(() => validateSchema([{ success: true, results: [{ version: requiredDbVersion, objects: 4, expires: 1, chunks: 1 }] }]), /paused/);
    validateTree(approvedDbTree);
    validateSchema([{ success: true, results: [{ version: requiredDbVersion, objects: 5, expires: 1, chunks: 1 }] }]);
    assert.equal(compareVersion('v1.15.0', 'v1.15.0'), 0);
    assert.equal(compareVersion('v1.15.0', 'v1.9.0'), 1);
    assert.equal(compareVersion('v1.15.0', 'v1.16.0'), -1);
    console.log('Migration and version checks passed.');
  } else throw new Error('Expected check, deploy, or self-test');
} catch (error) {
  // Avoid printing request objects or binding contents into public Actions logs.
  console.error(error.message);
  process.exitCode = 1;
}
