import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { changed, sha, type Pins, type Route } from './catalog';

export const origin = 'https://git.holdenitdown.net/rfhold/';

export function git(...args: string[]): string {
    try {
        return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 90_000 }).trim();
    } catch { throw Error(`Git ${args[0]} failed`); }
}

export function remote(repo: string): Map<string, string> {
    const refs = new Map<string, string>();
    for (const line of git('ls-remote', `${origin}${repo}.git`, 'refs/heads/main', 'refs/tags/v*').split('\n')) {
        const [revision, ref] = line.split('\t');
        if (!sha.test(revision) || !ref) throw Error('Invalid remote response');
        refs.set(ref.replace(/\^\{\}$/, ''), revision);
    }
    return refs;
}

export function checkBeamSpeakMain(revision: string, execute = git): void {
    if (!sha.test(revision) || execute('ls-remote', '--refs', `${origin}beamspeak.git`, 'refs/heads/main') !== `${revision}\trefs/heads/main`) throw Error('BeamSpeak main changed');
}

export function head(): string {
    const revision = remote('homelab').get('refs/heads/main');
    if (!revision) throw Error('Missing Homelab main');
    return revision;
}

export function checkPinsOnly(base: string, path: string, execute = git): void {
    execute('fetch', 'origin', 'main');
    execute('merge-base', '--is-ancestor', base, 'FETCH_HEAD');
    const paths = execute('diff', '--name-only', base, 'FETCH_HEAD');
    if (paths && paths.split('\n').some(file => file === path || !/^delivery\/pins\/[a-z0-9-]+\/(prod|preview|pantheon)\.json$/.test(file))) throw Error('Homelab code or target changed');
}

export function syncPinsOnly(base: string, path: string, execute = git): void {
    checkPinsOnly(base, path, execute);
    execute('checkout', '--detach', 'FETCH_HEAD');
}

export function publishPins(route: Route, pins: Pins, fresh: () => void): string {
    const path = `delivery/pins/${route.target}.json`;
    const base = git('rev-parse', 'HEAD');
    for (let attempt = 0; attempt < 3; attempt++) {
        syncPinsOnly(base, path);
        fresh();
        const current = JSON.parse(readFileSync(path, 'utf8'));
        if (!changed(route, current, pins)) return git('rev-parse', 'HEAD');
        writeFileSync(path, JSON.stringify(pins, null, 2) + '\n');
        git('add', '--', path);
        if (git('diff', '--cached', '--name-only') !== path) throw Error('Unexpected files staged');
        git('-c', 'user.name=Homelab delivery', '-c', 'user.email=delivery@holdenitdown.net', 'commit',
            '-m', `chore(${route.repo}): pin ${route.target} at ${pins.revision}`, '-m', 'Jira: None');
        const commit = git('rev-parse', 'HEAD');
        try {
            const helper = process.env.DELIVERY_PREFIX ? `printf 'username=rfhold\\npassword='; cat /writer/token; printf '\\n'` : 'cat /writer/credential';
            git('-c', 'credential.helper=', '-c', `credential.https://git.holdenitdown.net/rfhold/homelab.git.helper=!f() { if [ "$1" = get ]; then ${helper}; fi; }; f`,
                '-c', 'credential.useHttpPath=true', 'push', 'origin', 'HEAD:refs/heads/main');
            return commit;
        } catch {
            if (head() === git('rev-parse', 'HEAD^')) throw Error('Pin update rejected');
        }
    }
    throw Error('Concurrent pin updates');
}
