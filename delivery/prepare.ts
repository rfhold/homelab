import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolveTarget, sha } from './catalog';
import { git, origin } from './git';

function prepare(): void {
    const job = JSON.parse(process.env.JOB!);
    const { directory, project, held } = resolveTarget(process.env.TARGET!);
    if (held || job.target !== process.env.TARGET || !sha.test(job.revision) || git('rev-parse', 'HEAD') !== job.revision) throw Error();
    if (project === 'media-server') {
        git('-c', `submodule.programs/media-server.url=${origin}media-server.git`, 'submodule', 'update', '--init', '--', directory);
        if (git('-C', directory, 'rev-parse', 'HEAD') !== git('rev-parse', `HEAD:${directory}`)) throw Error();
    }
    const cwd = existsSync(`${directory}/package.json`) ? directory : '.';
    if (!existsSync(`${cwd}/bun.lock`)) throw Error();
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    execFileSync('bun', ['install', '--frozen-lockfile', '--ignore-scripts'], { cwd, env, stdio: 'inherit', timeout: 300000 });
    const sdk = `${cwd}/node_modules/@pulumi/authentik`;
    if (existsSync(`${sdk}/scripts/postinstall.js`) && !existsSync(`${sdk}/bin/index.js`)) {
        execFileSync('node', ['scripts/postinstall.js'], { cwd: sdk, stdio: 'inherit', timeout: 120000,
            env: { ...env, PATH: `${process.cwd()}/${cwd}/node_modules/.bin:${env.PATH}` } });
    }
}

try { prepare(); } catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
