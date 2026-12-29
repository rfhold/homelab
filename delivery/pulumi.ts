import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';

type Target = {
    directory: string;
    project: string;
    stack: string;
    operation: 'preview' | 'up' | 'release';
    images: Record<string, string>;
    packageHash?: string;
    approval?: string;
    commit?: string;
};
type Fields = Record<string, unknown>;
const exec = promisify(execFile);
const imagePattern = /^[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/;

class GateError extends Error {}

function requireSafe(condition: unknown, reason = 'Unexpected Pulumi preview change'): asserts condition {
    if (!condition) throw new GateError(reason);
}

function fields(value: unknown): Fields {
    requireSafe(value && typeof value === 'object' && !Array.isArray(value));
    return value as Fields;
}

function validate(target: Target): void {
    const { directory, project, stack, operation, images } = target;
    requireSafe(/^programs\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(directory)
        && [project, stack].every(name => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(name))
        && ['preview', 'up', 'release'].includes(operation), 'Invalid Pulumi target');
    for (const [key, image] of Object.entries(images)) {
        const local = key.startsWith(`${project}:`) ? key.slice(project.length + 1) : key;
        requireSafe(/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(local) && imagePattern.test(image), 'Invalid image config');
    }
    requireSafe(operation !== 'release' || Object.keys(images).length > 0 || project === 'beamspeak', 'Missing image pins');
}

function pin(target: Target, key: string): string | undefined {
    return target.images[key] ?? target.images[`${target.project}:${key}`];
}

function digestChange(old: unknown, next: unknown): void {
    requireSafe(typeof old === 'string' && typeof next === 'string' && imagePattern.test(old)
        && old.split('@')[0] === next.split('@')[0], 'Unexpected image repository');
}

function checkRollout(target: Target, step: Fields, seen: Set<string>): void {
    const current = fields(step.newState);
    const updated = step.op === 'update';
    const previous = updated ? fields(step.oldState) : current;
    const allowed = new Set<string>();
    if (updated) {
        for (const key of ['urn', 'type', 'provider', 'parent', 'protect', 'retainOnDelete', 'deletedWith', 'replaceWith']) {
            requireSafe(isDeepStrictEqual(previous[key], current[key]));
        }
        requireSafe(current.urn === step.urn && !current.delete && !current.pendingReplacement);
    }
    const deployment = current.type === 'kubernetes:apps/v1:Deployment';
    const postgres = target.project === 'artifacts' && current.type === 'kubernetes:postgresql.cnpg.io/v1:ImageCatalog'
        && String(step.urn).endsWith('::artifacts-postgres-images');
    const telemetry = target.project === 'screenroom' && current.type === 'kubernetes:core/v1:ConfigMap'
        && String(step.urn).endsWith('::screenroom-web-config');
    if (!deployment && !postgres && !telemetry) {
        requireSafe(!updated, 'Unexpected infrastructure update');
        return;
    }
    const before = structuredClone(fields(previous.inputs));
    const after = fields(current.inputs);
    if (telemetry && updated) {
        const key = 'screenroom-config.js';
        const js = fields(before.data)[key];
        const version = pin(target, 'webImage')?.split('@')[1];
        requireSafe(typeof js === 'string' && version);
        fields(before.data)[key] = js.replace(/"version":"sha256:[0-9a-f]{64}"/, `"version":"${version}"`);
        allowed.add('data["screenroom-config.js"]');
    } else if (deployment || postgres) {
        const pod = (inputs: Fields): Fields => postgres ? fields(inputs.spec) : fields(fields(fields(inputs.spec).template).spec);
        for (const group of postgres ? ['images'] : ['containers', 'initContainers']) {
            const old = pod(before)[group];
            const next = pod(after)[group];
            if (next === undefined && old === undefined) continue;
            requireSafe(Array.isArray(old) && Array.isArray(next) && old.length === next.length);
            next.forEach((item, i) => {
                const image = fields(item).image;
                if (typeof image !== 'string' || !Object.values(target.images).includes(image)) return;
                if (postgres) requireSafe(image === pin(target, 'postgresImage'));
                seen.add(image);
                const container = fields(old[i]);
                if (container.image === image) return;
                digestChange(container.image, image);
                const prefix = `${postgres ? 'spec' : 'spec.template.spec'}.${group}[${i}]`;
                allowed.add(`${prefix}.image`);
                if (target.project === 'screenroom' && Array.isArray(container.env)) {
                    container.env.forEach((entry, j) => {
                        const variable = fields(entry);
                        if (variable.name !== 'OTEL_RESOURCE_ATTRIBUTES' || typeof variable.value !== 'string') return;
                        variable.value = variable.value.replace(`,service.version=${String(container.image).split('@')[1]}`,
                            `,service.version=${image.split('@')[1]}`);
                        allowed.add(`${prefix}.env[${j}].value`);
                    });
                }
                container.image = image;
            });
        }
    }
    if (!updated) return;
    requireSafe(allowed.size && !isDeepStrictEqual(previous.inputs, after) && isDeepStrictEqual(before, after));
    for (const [path, diff] of Object.entries(fields(step.detailedDiff ?? {}))) {
        requireSafe(allowed.has(path) && fields(diff).kind === 'update');
    }
}

function checkPackage(step: Fields, hash: string, updates: Set<string>): void {
    requireSafe(/^[a-f0-9]{64}$/.test(hash));
    const old = fields(step.oldState), next = fields(step.newState);
    for (const key of ['urn', 'type', 'provider', 'parent', 'protect', 'retainOnDelete', 'deletedWith', 'replaceWith']) {
        requireSafe(isDeepStrictEqual(old[key], next[key]));
    }
    const copy = next.type === 'command:remote:CopyToRemote';
    requireSafe(copy || next.type === 'command:remote:Command');
    const name = String(step.urn).split('::').pop()!;
    requireSafe((copy ? /^package(-[23])?$/ : /^install(-[23])?$/).test(name));
    requireSafe(next.urn === step.urn && !next.delete && !next.pendingReplacement);
    const before = structuredClone(fields(old.inputs)), after = fields(next.inputs);
    const asset = (inputs: Fields): Fields => copy ? fields(inputs.source) : fields((inputs.triggers as unknown[])[1]);
    const oldAsset = asset(before), newAsset = asset(after);
    requireSafe(newAsset.hash === hash && oldAsset.hash !== hash && typeof oldAsset.hash === 'string');
    oldAsset.hash = hash;
    oldAsset.path = newAsset.path;
    requireSafe(isDeepStrictEqual(before, after));
    updates.add(name);
}

export function checkPreview(target: Target, value: unknown): { create: number; update: number } {
    validate(target);
    const preview = fields(value);
    const summary = fields(preview.changeSummary);
    const counts = { create: 0, update: 0 };
    const seen = new Set<string>();
    const prefix = `urn:pulumi:${target.stack}::${target.project}::`;
    requireSafe(!preview.maybeCorrupt && Array.isArray(preview.steps) && preview.steps.length, 'Incomplete preview');
    for (const [op, count] of Object.entries(summary)) {
        requireSafe(['same', 'read', 'create', 'update'].includes(op) && Number.isSafeInteger(count) && Number(count) >= 0,
            'Unsafe preview operation');
    }
    for (const entry of preview.steps) {
        const step = fields(entry);
        requireSafe(typeof step.urn === 'string' && step.urn.startsWith(prefix), 'Preview target mismatch');
        requireSafe(!step.replaceReasons || (Array.isArray(step.replaceReasons) && !step.replaceReasons.length));
        if (step.op === 'read') continue;
        if (step.op === 'create' || step.op === 'update') counts[step.op]++;
        else requireSafe(step.op === 'same', 'Unsafe preview operation');
        if (target.project === 'beamspeak' && target.operation !== 'preview' && step.op === 'update') {
            requireSafe(target.operation === 'release' && target.packageHash, 'Public BeamSpeak changes require separate approval');
            checkPackage(step, target.packageHash, seen);
        }
        if (target.operation === 'release' && target.project !== 'beamspeak') {
            requireSafe(step.op !== 'create', 'Unexpected resource creation');
            checkRollout(target, step, seen);
        }
    }
    requireSafe(counts.create === (summary.create ?? 0) && counts.update === (summary.update ?? 0), 'Incomplete preview');
    if (target.operation === 'release') {
        requireSafe(Object.values(target.images).every(image => seen.has(image)), 'Missing expected image in preview');
    }
    if (target.project === 'beamspeak' && target.operation !== 'preview') {
        requireSafe(!counts.create && counts.update === seen.size, 'Public BeamSpeak changes require separate approval');
        for (const name of seen) requireSafe(seen.has(name.startsWith('install') ? name.replace('install', 'package') : name.replace('package', 'install')));
    }
    return counts;
}

export function reviewPreview(value: unknown, profile: unknown): { approval: string; changes: object[] } {
    const steps = fields(value).steps as Fields[];
    const updates = steps.filter(s => s.op === 'create' || s.op === 'update').sort((a, b) => String(a.urn).localeCompare(String(b.urn)));
    const changes = updates.map(s => ({ operation: s.op, resource: String(s.urn).replace(/[^a-zA-Z0-9_.:/-]/g, '_').slice(0, 300),
        fields: Object.keys(fields(s.detailedDiff ?? {})).map(k => k.split(/[.[]/)[0].replace(/[^a-zA-Z0-9_-]/g, '_')).sort() }));
    const normalized = JSON.stringify([profile, updates.map(s => [s.op, s.urn, s.oldState && fields(s.oldState).inputs, fields(s.newState).inputs, s.detailedDiff])],
        (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
    return { approval: createHash('sha256').update(normalized).digest('hex'), changes };
}

function yaml(path: string): Fields {
    const { Bun } = globalThis as typeof globalThis & { Bun: { YAML: { parse(text: string): unknown } } };
    return fields(Bun.YAML.parse(readFileSync(path, 'utf8')));
}

export function readSessionFile(path: string, limit: number): string {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const stat = fstatSync(fd);
        requireSafe(stat.isFile() && (stat.mode & 0o777) === 0o400 && stat.size > 0 && stat.size <= limit);
        return readFileSync(fd, 'utf8');
    } finally {
        closeSync(fd);
        rmSync(path, { force: true });
    }
}

export function checkCluster(kube: Fields, primary: string, server: string, additional: Fields = {}, context?: unknown): void {
    requireSafe(context === undefined || context === primary, 'Stack overrides the cluster profile');
    const expected = new Map(Object.entries(additional));
    requireSafe(!expected.has(primary));
    expected.set(primary, server);
    const { contexts, clusters } = kube;
    requireSafe(Array.isArray(contexts) && contexts.length === expected.size && Array.isArray(clusters)
        && clusters.length === expected.size && kube['current-context'] === primary, 'Cluster profile mismatch');
    const used = new Set<string>();
    for (const item of contexts) {
        const { name, context } = fields(item);
        const id = fields(context).cluster;
        requireSafe(typeof name === 'string' && typeof id === 'string' && !used.has(id));
        const endpoint = expected.get(name);
        const cluster = fields(fields(clusters.find(entry => fields(entry).name === id)).cluster);
        requireSafe(typeof endpoint === 'string' && endpoint.startsWith('https://') && cluster.server === endpoint
            && !cluster['insecure-skip-tls-verify'] && !cluster['proxy-url'], 'Cluster profile mismatch');
        used.add(id);
        expected.delete(name);
    }
}

export function releaseTargets({ operation, project, stack }: Target): string[] {
    if (operation !== 'release') return [];
    const workloads: Record<string, string[]> = {
        'homelab-mcp': ['homelab-mcp'],
        're-search': ['re-search', 're-search-worker'],
        artifacts: ['artifacts', 'artifacts-builder'],
        screenroom: ['catalog', 'user', 'worker', 'playback-gateway', 'index-operator', 'web'],
    };
    const resources = (workloads[project] ?? []).map(name => `kubernetes:apps/v1:Deployment::${name}`);
    if (project === 'artifacts') resources.push('kubernetes:postgresql.cnpg.io/v1:ImageCatalog::artifacts-postgres-images');
    if (project === 'screenroom') resources.push('kubernetes:core/v1:ConfigMap::screenroom-web-config');
    return resources.flatMap(resource => ['--target', `urn:pulumi:${stack}::${project}::${resource}`]);
}

function environment(target: Target, config: Fields, home: string): NodeJS.ProcessEnv {
    const e = process.env;
    const shared = Boolean(e.DELIVERY_PREFIX);
    requireSafe(e.DELIVERY_TARGET === `${target.project}/${target.stack}` && e.PULUMI_BACKEND_URL && e.DELIVERY_CLUSTER &&
        (shared ? e.PULUMI_BACKEND_URL.startsWith('s3://') && e.DELIVERY_CLUSTER === 'pantheon' : e.PULUMI_BACKEND_URL === e.DELIVERY_BACKEND_URL), 'Missing or mismatched Pulumi profile');
    const env: NodeJS.ProcessEnv = { PATH: e.PATH, HOME: home, PULUMI_HOME: `${home}/.pulumi`,
        PULUMI_SKIP_UPDATE_CHECK: 'true', PULUMI_EXPERIMENTAL: 'true', KUBECONFIG: '/dev/null' };
    for (const name of ['PULUMI_BACKEND_URL', 'PULUMI_CONFIG_PASSPHRASE', 'PULUMI_ACCESS_TOKEN', 'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_ENDPOINT_URL',
        'AWS_ENDPOINT_URL_S3', 'AUTHENTIK_URL', 'AUTHENTIK_TOKEN', 'GRAFANA_URL', 'GRAFANA_AUTH', 'CLOUDFLARE_API_TOKEN',
        'CLOUDFLARE_ZONE_ACCOUNT_TOKEN', 'HCLOUD_TOKEN', 'SSH_AUTH_SOCK', 'HF_TOKEN']) {
        if (e[name]) env[name] = e[name];
    }
    if (e.GRAFANA_TOKEN) env.GRAFANA_AUTH = e.GRAFANA_TOKEN;
    if (target.project === 'screenroom' && target.operation === 'release') env.PULUMI_K8S_ENABLE_CONFIGMAP_MUTABLE = 'true';
    const settings = fields(config.config ?? {});
    requireSafe(!['kubernetes:kubeconfig', 'kubernetes:cluster'].some(key => key in settings),
        'Stack overrides the cluster profile');
    if (e.DELIVERY_CLUSTER !== 'none') {
        env.KUBECONFIG = '/profile/kubeconfig';
        const additional = fields(JSON.parse(e.DELIVERY_ADDITIONAL_CONTEXTS ?? '{}'));
        requireSafe(!Object.keys(additional).length || ['homelab-mcp', 'tekton'].includes(target.project));
        if (shared) requireSafe(settings['kubernetes:context'] === e.DELIVERY_CLUSTER, 'Missing shared cluster context');
        else checkCluster(yaml(env.KUBECONFIG), e.DELIVERY_CLUSTER, e.DELIVERY_CLUSTER_SERVER ?? '', additional, settings['kubernetes:context']);
    } else requireSafe(!Object.keys(target.images).length && !('kubernetes:context' in settings), 'Missing cluster profile');
    if (target.project === 'beamspeak') {
        requireSafe(e.DELIVERY_CLUSTER === 'none' && e.BEAMSPEAK_PACKAGE_FILE, 'Missing public package profile');
        env.BEAMSPEAK_PACKAGE_FILE = e.BEAMSPEAK_PACKAGE_FILE;
    }
    if (['artifacts', 're-search'].includes(target.project)) {
        const credentials = readSessionFile(`/session/${target.project}-${target.stack}.creds`, 16384);
        requireSafe(credentials.includes('-----BEGIN NATS USER JWT-----') && credentials.includes('-----BEGIN USER NKEY SEED-----'));
        env.PULUMI_NATS_CREDENTIALS = credentials;
    }
    if (target.project === 'homelab-mcp' && target.stack === 'preview') {
        requireSafe(e.SERVICE_ACCOUNT === 'openbao-pulumi-admin-v1', 'OpenBao administrator identity required');
        const token = readSessionFile('/var/run/secrets/openbao-ci/session/token', 4097).trim();
        requireSafe(token.length <= 4096 && /^\S+$/.test(token));
        env.BAO_TOKEN = env.VAULT_TOKEN = token;
    }
    return env;
}

export function previewResult(stdout: string, failed: boolean): unknown {
    const result = JSON.parse(stdout);
    for (const diagnostic of result.diagnostics ?? []) console.error(diagnostic.message);
    requireSafe(!failed, 'Pulumi preview failed');
    return result;
}

export async function runPulumi(input: Target, beforeApply?: () => Promise<void>): Promise<void> {
    validate(input);
    const { directory, stack, project, images, operation } = input;
    const home = mkdtempSync('/session/run-');
    let stage = 'profile validation';
    try {
        const cwd = realpathSync(directory);
        const manifest = yaml(`${cwd}/Pulumi.yaml`);
        requireSafe(cwd === resolve(directory) && manifest.name === project && !manifest.backend, 'Pulumi project mismatch');
        const filename = `Pulumi.${stack}.yaml`;
        const profile = `/profile/${filename}`;
        const config = `${home}/${filename}`;
        const source = existsSync(profile) ? profile : `${cwd}/${filename}`;
        requireSafe(existsSync(source), 'Missing stack config');
        copyFileSync(source, config, constants.COPYFILE_EXCL);
        const env = environment(input, yaml(config), home);
        const options = { cwd, env, maxBuffer: 128 * 1024 * 1024 };
        stage = 'version check';
        requireSafe((await exec('pulumi', ['version'], options)).stdout.trim() === 'v3.253.0', 'Pulumi version mismatch');
        const args = ['--stack', stack, '--config-file', config, '--non-interactive', '--refresh=false', ...releaseTargets(input)];
        const plan = `${home}/plan.json`;
        const pins = Object.entries(images).flatMap(([key, image]) => ['--config', `${key}=${image}`]);
        stage = 'preview';
        const preview = exec('pulumi', ['preview', ...args, ...pins, '--save-plan', plan, '--json', '--show-sames', '--show-reads'], options);
        preview.child.stderr?.pipe(process.stderr, { end: false });
        const result = await preview.then(({ stdout }) => previewResult(stdout, false), error => previewResult(error.stdout, true));
        for (const step of fields(result).steps as Fields[]) {
            if (step.op !== 'same' && step.op !== 'read') console.log(step.op, step.urn);
        }
        const counts = checkPreview(input, result);
        if (operation !== 'release') {
            const review = reviewPreview(result, [project, stack, input.commit, images, input.packageHash, yaml(config),
                env.PULUMI_BACKEND_URL, process.env.DELIVERY_CLUSTER, process.env.DELIVERY_CLUSTER_SERVER,
                process.env.DELIVERY_ADDITIONAL_CONTEXTS, process.env.SERVICE_ACCOUNT, process.env.DELIVERY_PROFILE_ID]);
            console.log(JSON.stringify(review));
            requireSafe(operation === 'preview' || input.approval === review.approval, 'Preview approval mismatch');
        }
        console.log(JSON.stringify({ project, stack, operation, ...counts }));
        if (operation !== 'preview') {
            stage = 'saved plan apply';
            requireSafe(existsSync(plan), 'Missing Pulumi plan');
            await beforeApply?.();
            const apply = spawnSync('pulumi', ['up', ...args, ...pins, '--plan', plan, '--yes', '--skip-preview', '--suppress-outputs'], { cwd, env, stdio: 'inherit' });
            requireSafe(apply.status === 0, apply.error?.message ?? `Pulumi exited with ${apply.signal ?? apply.status}`);
        }
    } catch (error) {
        console.error(`${project}/${stack}: ${stage}`);
        if (error instanceof GateError) throw error;
        throw new Error(`Pulumi ${stage} failed`);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}
