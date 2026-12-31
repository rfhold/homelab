export type Policy = 'dual' | 'amd64' | 'arm64' | 'deb';
type Artifact = [string, Policy];
export interface Route {
    repo: string;
    event: 'main' | 'tag';
    target: string;
    pipeline: string;
    artifacts: Record<string, Artifact>;
}

const main = 'refs/heads/main';
const version = /^refs\/tags\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const registry = 'cr.holdenitdown.net/rfhold/';
export const sha = /^[0-9a-f]{40}$/;

function single(repo: string, extra: Record<string, Artifact> = {}): Record<string, Artifact> {
    return { image: [repo, 'dual'], ...extra };
}

function pair(repo: string, artifacts: Record<string, Artifact>): Route[] {
    return [
        { repo, event: 'main', target: `${repo}/preview`, pipeline: `${repo}-preview`, artifacts },
        { repo, event: 'tag', target: `${repo}/prod`, pipeline: `${repo}-release`, artifacts },
    ];
}

export const routes: Route[] = [
    ...['artifacts', 'claude-proxy', 'codex-proxy', 'ftp-to-immich', 'recall', 'silverfish'].map((repo): Route => ({
        repo, event: 'main', target: `${repo}/prod`, pipeline: repo === 'ftp-to-immich' ? `${repo}-prod` : repo,
        artifacts: repo === 'artifacts' ? single(repo, {
            workerImage: ['artifacts-worker', 'dual'], postgresImage: ['artifacts-postgres', 'dual'],
        }) : single(repo),
    })),
    ...pair('faktory', single('faktory', { visualRendererImage: ['faktory-visual-renderer', 'amd64'] })),
    ...pair('homelab-mcp', single('homelab-mcp')),
    ...pair('smarthome-mcp', single('smarthome-mcp')),
    ...pair('re-search', single('re-search', { workerImage: ['re-search-worker', 'dual'] })),
    ...pair('waltr', single('waltr', { workerImage: ['waltr-worker', 'dual'] })),
    { repo: 'screenroom', event: 'main', target: 'screenroom/preview', pipeline: 'screenroom-preview', artifacts: {
        catalogImage: ['screenroom-catalog', 'dual'], userImage: ['screenroom-user', 'dual'],
        workerImage: ['screenroom-worker', 'dual'], playbackGatewayImage: ['screenroom-playback-gateway', 'dual'],
        indexOperatorImage: ['screenroom-index-operator', 'dual'], webImage: ['screenroom-web', 'dual'],
    } },
    { repo: 'beamspeak', event: 'main', target: 'beamspeak-server/pantheon', pipeline: 'beamspeak-server', artifacts: single('beamspeak-server') },
    { repo: 'beamspeak', event: 'tag', target: 'beamspeak/prod', pipeline: 'beamspeak-release', artifacts: single('beamspeak-server') },
];

const targets = new Set([
    ...routes.map(r => r.target), 'whispers/prod', 'kyutai-stt/prod', 'kyutai-tts/prod', 'media-server/prod',
    'openbao-secrets-canary/canary', 'nebula-lighthouse/hetzner', 'hetzner-server/vpn', 'reverse-proxy/home-assistant',
    'llama-cpp/gemma-4-e2b', 'llama-cpp/gpt-oss-120b', 'llama-cpp/qwen3.6-35b-a3b', 'llama-cpp/qwen3.8-27b',
    'vllm/gemma-4-e2b', 'vllm/qwen3-embedding', 'vllm/qwen3.8-27b',
    ...'authentik bitwarden dav forgejo kiwix meilisearch rss searxng sourcebot tplink-omada trmnl'.split(' ').map(p => `${p}/romulus`),
    ...'backup cloudnative-pg dns ingress monitoring nebula-peer object-storage reloader storage'.split(' ').flatMap(p => [`${p}/romulus`, `${p}/pantheon`]),
    ...'agent-gateway akvorado beamspeak-backup buildkit container-registry firecrawl grafana-alerts grafana-dashboards grafana-recording-rules grafana immich nats nvidia-runtime nvr openbao package-mirrors strimzi tekton'.split(' ').map(p => `${p}/pantheon`),
    'backup/jupiter', 'monitoring/jupiter', 'native-ci/pantheon', 'openbao/romulus',
]);

export function resolveTarget(target: string) {
    if (!targets.has(target)) throw Error('Unregistered target');
    const [project, stack] = target.split('/');
    const directory = `programs/${project}`;
    const route = routes.find(r => r.target === target);
    const held = stack === 'jupiter' || ['tekton/pantheon', 'native-ci/pantheon', 'openbao/romulus', 'sourcebot/romulus', 'hetzner-server/vpn'].includes(target);
    return { project, stack, directory, route, held };
}

export function routeFor(repo: string, ref: string): Route | undefined {
    const event = ref === main ? 'main' : version.test(ref) ? 'tag' : undefined;
    if (!routes.some(r => r.repo === repo)) throw Error('Unknown repository');
    return routes.find(r => r.repo === repo && r.event === event);
}

export interface Pins { revision: string; ref: string; images: Record<string, string> }

export function validateImages(route: Route, images: Pins['images']): void {
    if (!images || Object.keys(images).length !== Object.keys(route.artifacts).length) throw Error('Incomplete artifact set');
    for (const [key, [name]] of Object.entries(route.artifacts)) {
        const prefix = `${registry}${name}@sha256:`;
        const image = images[key];
        if (typeof image !== 'string' || !image.startsWith(prefix) || !/^[0-9a-f]{64}$/.test(image.slice(prefix.length))) throw Error(`Invalid ${key}`);
    }
}

export function validatePins(route: Route, pins: Pins): void {
    if (typeof pins.revision !== 'string' || !sha.test(pins.revision) || typeof pins.ref !== 'string' || routeFor(route.repo, pins.ref)?.target !== route.target) throw Error('Wrong source');
    validateImages(route, pins.images);
}

export function compareTags(left: string, right: string): number {
    const a = version.exec(left), b = version.exec(right);
    if (!a || !b) throw Error('Invalid release');
    for (let i = 1; i <= 3; i++) {
        if (a[i] !== b[i]) return BigInt(a[i]) > BigInt(b[i]) ? 1 : -1;
    }
    return 0;
}

export function publicBaseline(route: Route, pins: Pins): boolean {
    return route.target === 'beamspeak/prod' && pins.ref === main &&
        pins.revision === '8010b7fa56a78dfa0e8ed89966254470dd0a7b54' &&
        pins.images?.image === `${registry}beamspeak-server@sha256:2e4fe7f4d754a613ec9b518792eb564ae0dc4a8ba2341164bfa62b7fa7bb208d`;
}

export function changed(route: Route, current: Pins, next: Pins): boolean {
    validatePins(route, next);
    if (publicBaseline(route, current)) {
        validatePins(resolveTarget('beamspeak-server/pantheon').route!, current);
        return true;
    }
    validatePins(route, current);
    if (route.event === 'tag' && compareTags(next.ref, current.ref) < 0) throw Error('Stale version');
    if (current.ref !== next.ref) return true;
    if (current.revision !== next.revision) {
        if (route.event === 'tag') throw Error('Moved tag');
        return true;
    }
    if (Object.keys(current.images).some(k => current.images[k] !== next.images[k])) throw Error('Conflicting digests');
    return false;
}
