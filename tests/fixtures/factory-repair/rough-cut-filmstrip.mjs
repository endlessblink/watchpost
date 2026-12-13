/** Trusted application-level reproduction. Never sourced from the candidate tree. */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = process.env.WATCHPOST_REPAIR_SOURCE || process.argv[2] || process.cwd();
const module = path.join(repo, 'apps/desktop/src/main/clip-visuals.mjs');
const { buildFilmstripArgs } = await import(pathToFileURL(module));
const tmp = mkdtempSync(path.join(tmpdir(), 'rough-cut-filmstrip-test-'));
try {
    const fixtures = [
        { name: 'normal', seconds: 7 },
        { name: 'short', seconds: 0.2 },
    ];
    for (const { name, seconds } of fixtures) {
        const source = path.join(tmp, name + '.mp4');
        const out = path.join(tmp, name + '.png');
        execFileSync('/usr/bin/ffmpeg', ['-v','error','-f','lavfi','-i','color=c=red:s=96x54:r=25',
            '-t', String(seconds), '-c:v','libx264','-pix_fmt','yuv420p','-g','25',source], { timeout: 8_000 });
        const result = spawnSync('/usr/bin/ffmpeg', ['-v','error',...buildFilmstripArgs(source,out,seconds,6)], { timeout: 8_000 });
        if (result.error || result.status !== 0 || !existsSync(out)) {
            console.log(name === 'short' ? 'FAIL short-filmstrip-missing' : 'ERROR normal-filmstrip-missing');
            process.exitCode = name === 'short' ? 7 : 2;
            break;
        }
        const geometry = execFileSync('/usr/bin/ffprobe', ['-v','error','-select_streams','v:0',
            '-show_entries','stream=width,height','-of','csv=p=0:s=x',out], { timeout: 8_000, encoding: 'utf8' }).trim();
        const rgb = execFileSync('/usr/bin/ffmpeg', ['-v','error','-i',out,
            '-vf','crop=86:48:0:0,scale=1:1,format=rgb24','-frames:v','1','-f','rawvideo','pipe:1'],{ timeout: 8_000 });
        if (geometry !== '516x48' || rgb.length !== 3 || rgb[0] < 180 || rgb[1] > 70 || rgb[2] > 70) {
            console.log('ERROR invalid ' + name + ' strip geometry or first tile');
            process.exitCode = 2;
            break;
        }
        console.log('PASS ' + name + ' filmstrip ' + geometry);
    }
} finally {
    rmSync(tmp, { force: true, recursive: true });
}
