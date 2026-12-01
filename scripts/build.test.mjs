import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const buildScript = fileURLToPath(new URL('./build.mjs', import.meta.url));
async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'journal-build-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    for (const name of ['content', 'notes', 'knowledge']) await mkdir(join(directory, name));
    for (const name of ['index.html', 'style.css', 'app.js']) await copyFile(new URL(`../${name}`, import.meta.url), join(directory, name));
    await writeFile(join(directory, 'content/day.md'), '---\ntitle: Example day\ndate: 2026-11-20\ncategory: Research\n---\n#### Paper\n[Example paper](https://example.com/paper)\n\n#### Takeaways\n- Connect a [concept](knowledge/concept).\n\n#### Outputs\n[A note](notes/detail)');
    await writeFile(join(directory, 'notes/detail.md'), '---\ntitle: Detailed note\n---\n## Idea\n[Concept](knowledge/concept)');
    await writeFile(join(directory, 'knowledge/concept.md'), '---\ntitle: Concept\n---\n## Definition\nAn explanation.');
    return directory;
}
function build(directory, env = process.env) {
    execFileSync(process.execPath, [buildScript], { cwd: directory, env, stdio: 'pipe' });
}
async function assets(directory) {
    const files = await readdir(join(directory, 'dist'));
    return Object.fromEntries(['style', 'app', 'entries', 'library'].map(name => [name, files.find(file => new RegExp(`^${name}\\.[a-f0-9]{12}\\.`).test(file))]));
}

test('published notes render inline and display math without changing literal dollars', async t => {
    const directory = await fixture(t);
    await writeFile(join(directory, 'knowledge/concept.md'), [
        '---', 'title: Equations', '---', '',
        'The mask is $M$. Prices are $5 and $10. Code uses `$M$`.', '',
        String.raw`$$p_i=\frac{a_i}{b_i}$$`, '',
        '$$', String.raw`\sqrt{x}`, '$$', '',
        '```text', '$M$', '```'
    ].join('\n'));
    build(directory);

    const html = await readFile(join(directory, 'dist/knowledge/concept.html'), 'utf8');
    assert.match(html, /<math [^>]+><semantics><mrow><mi>M<\/mi>/);
    assert.equal((html.match(/display="block"/g) || []).length, 2);
    assert.match(html, /<mfrac>/);
    assert.match(html, /<msqrt>/);
    assert.match(html, /Prices are \$5 and \$10\. Code uses <code>\$M\$<\/code>/);
    assert.match(html, /<code class="language-text">\$M\$\n<\/code>/);
});

test('note and knowledge images are copied beside their rendered pages', async t => {
    const directory = await fixture(t);
    const image = Buffer.from('89504e470d0a1a0a', 'hex');
    await mkdir(join(directory, 'notes/figures/nested'), { recursive: true });
    await mkdir(join(directory, 'knowledge/images'));
    await writeFile(join(directory, 'notes/figures/nested/Diagram 1.png'), image);
    await writeFile(join(directory, 'notes/figures/nested/draft.md'), 'Unpublished draft');
    await writeFile(join(directory, 'knowledge/images/diagram.png'), image);
    await writeFile(join(directory, 'notes/detail.md'), '---\ntitle: Note\n---\n![Diagram](figures/nested/Diagram%201.png)');
    await writeFile(join(directory, 'knowledge/concept.md'), '---\ntitle: Concept\n---\n![Diagram](images/diagram.png)');
    build(directory);

    const dist = join(directory, 'dist');
    assert.match(await readFile(join(dist, 'notes/detail.html'), 'utf8'), /src="figures\/nested\/Diagram%201\.png"/);
    assert.match(await readFile(join(dist, 'knowledge/concept.html'), 'utf8'), /src="images\/diagram\.png"/);
    assert.deepEqual(await readFile(join(dist, 'notes/figures/nested/Diagram 1.png')), image);
    assert.deepEqual(await readFile(join(dist, 'knowledge/images/diagram.png')), image);
    assert.deepEqual(await readdir(join(dist, 'notes/figures/nested')), ['Diagram 1.png']);
});

test('daily entries can contain only a date or use free-form Markdown', async t => {
    const directory = await fixture(t);
    await writeFile(join(directory, 'content/empty.md'), '---\ndate: 2026-11-21\n---');
    await writeFile(join(directory, 'content/reflection.md'), [
        '---', 'date: 2026-11-22', '---', '',
        'Today I revisited a [concept](knowledge/concept).', '',
        '## Takeaways', '', '**One new idea.**', '',
        '```text', '#### Paper', '```', '', '#### Paper', ''
    ].join('\n'));
    build(directory);

    const [reflection, empty, research] = JSON.parse(await readFile(join(directory, 'dist/entries.json'), 'utf8'));
    assert.equal(reflection.title, '');
    assert.deepEqual(reflection.categories, []);
    assert.deepEqual(reflection.papers, []);
    assert.equal(reflection.outputs, '');
    assert.match(reflection.reflections, /href="\.\/knowledge\/concept\.html"/);
    assert.match(reflection.reflections, /<h2>Takeaways<\/h2>/);
    assert.match(reflection.reflections, /<strong>One new idea\.<\/strong>/);
    assert.match(reflection.reflections, /<code class="language-text">#### Paper\n<\/code>/);
    assert.doesNotMatch(reflection.reflections, /<h4>Paper<\/h4>/);
    assert.equal(empty.date, '2026-11-21');
    assert.equal(empty.reflections, '');
    assert.equal(research.papers[0].title, 'Example paper');
    assert.match(research.outputs, /notes\/detail\.html/);
});

test('root and nested pages share content-addressed CSS, JS and data', async t => {
    const directory = await fixture(t);
    build(directory);
    const versions = await assets(directory);
    for (const [name, filename] of Object.entries(versions)) {
        assert(filename, `Missing versioned ${name}`);
        const content = await readFile(join(directory, 'dist', filename));
        assert(filename.includes(createHash('sha256').update(content).digest('hex').slice(0, 12)));
    }
    for (const filename of ['index.html', 'notes/detail.html', 'knowledge/concept.html']) {
        const html = await readFile(join(directory, 'dist', filename), 'utf8');
        const prefix = filename.includes('/') ? '../' : './';
        assert(html.includes(`href="${prefix}${versions.style}"`));
        assert(html.includes(`src="${prefix}${versions.app}"`));
        assert(!html.includes('href="./style.css"') && !html.includes('src="../app.js"'));
        assert.equal(resolve(directory, 'dist', filename, '..', prefix, versions.style), resolve(directory, 'dist', versions.style));
    }
    const app = await readFile(join(directory, 'dist', versions.app), 'utf8');
    assert(app.includes(`'${versions.entries}'`) && app.includes(`'${versions.library}'`));
    assert(!app.includes("'entries.json'") && !app.includes("'library.json'"));
    build(directory);
    assert.deepEqual(await assets(directory), versions, 'Identical content must keep identical URLs');
});

test('data-only and CSS-only changes invalidate the right URLs and remove obsolete assets', async t => {
    const directory = await fixture(t);
    build(directory);
    const before = await assets(directory);
    await writeFile(join(directory, 'dist', 'unrelated.txt'), 'Keep this file.');
    await writeFile(join(directory, 'knowledge/concept.md'), '---\ntitle: Concept\n---\n## Definition\nA revised explanation.');
    build(directory);
    const afterData = await assets(directory);
    assert.notEqual(afterData.library, before.library);
    assert.notEqual(afterData.app, before.app, 'JS must reference the updated JSON filename');
    assert.equal(afterData.style, before.style);
    assert.equal(afterData.entries, before.entries);
    let files = await readdir(join(directory, 'dist'));
    assert(!files.includes(before.library) && !files.includes(before.app));
    assert(files.includes('unrelated.txt'));
    await writeFile(join(directory, 'style.css'), 'body { color: #333; background: pink; }');
    build(directory);
    const afterStyle = await assets(directory);
    assert.notEqual(afterStyle.style, afterData.style);
    assert.equal(afterStyle.app, afterData.app);
    files = await readdir(join(directory, 'dist'));
    assert(!files.includes(afterData.style));
    for (const page of ['index.html', 'notes/detail.html', 'knowledge/concept.html']) {
        assert((await readFile(join(directory, 'dist', page), 'utf8')).includes(afterStyle.style));
    }
});


test('editor links use configured service and the current source path', async t => {
    const directory = await fixture(t);
    build(directory, { ...process.env, EDITOR_URL: 'https://editor.example.com' });
    const index = await readFile(join(directory, 'dist/index.html'), 'utf8');
    const note = await readFile(join(directory, 'dist/notes/detail.html'), 'utf8');
    assert(index.includes('href="https://editor.example.com/?path="'));
    assert(note.includes('href="https://editor.example.com/?path=notes%2Fdetail.md"'));
    build(directory, { ...process.env, EDITOR_URL: '' });
    assert((await readFile(join(directory, 'dist/index.html'), 'utf8')).includes('class="edit-link" disabled'));
});
