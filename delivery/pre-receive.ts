import { readFileSync } from 'node:fs';
import { changed, resolveTarget, sha } from './catalog';
import { git } from './git';

export function checkPush(input: string, target: string, read = git): void {
    const { route, held } = resolveTarget(target);
    const [old, next, ref, ...extra] = input.trim().split(/\s+/);
    if (!route || held || !sha.test(old) || !sha.test(next) || extra.length || ref !== 'refs/heads/main') throw Error();
    const path = `delivery/pins/${target}.json`;
    if (read('rev-list', '-1', '--parents', next) !== `${next} ${old}` ||
        read('diff-tree', '--no-commit-id', '-r', '--name-status', old, next) !== `M\t${path}` ||
        !read('ls-tree', next, path).startsWith('100644 blob ')) throw Error();
    const previous = JSON.parse(read('show', `${old}:${path}`));
    const text = read('show', `${next}:${path}`);
    const pins = JSON.parse(text);
    if (!changed(route, previous, pins)) throw Error();
    const images = Object.fromEntries(Object.keys(route.artifacts).map(key => [key, pins.images[key]]));
    if (JSON.stringify({ revision: pins.revision, ref: pins.ref, images }, null, 2) !== text) throw Error();
}

if (process.argv[1]?.endsWith('/pre-receive.ts')) {
    try { checkPush(readFileSync(0, 'utf8'), process.env.DELIVERY_TARGET!); }
    catch { console.error('Rejected pin update'); process.exitCode = 1; }
}
