/**
 * The HTML conversion, outside Obsidian.
 *
 * An HTML file goes in and markdown comes out. Fetching an attachment and
 * deciding where it lands is the importer's, passed in as a callback, so the
 * resolver here reads the ones sitting next to the fixture and skips anything
 * remote - the recordings are then the same with or without a network.
 *
 * The vault paths in the recordings come from the resolver below rather than
 * from a real vault, but they follow the same rule the vault does: a name
 * already taken gets a number.
 */
import '../shims/dom';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import * as nodeUrl from 'node:url';
import Defuddle from 'defuddle';

import { convertHtmlDocument, prepareHtmlDocument, ResolvedAttachment } from '../../src/formats/html/convert';
import { expectedFor, expectFile, fixtures } from '../helpers';

const FIXTURES = __dirname;

/** What the importer falls back to when the source has no usable extension. */
const FALLBACK_EXTENSION: Record<string, string> = { IMG: 'png', AUDIO: 'mp3', VIDEO: 'mp4' };

/**
 * Stands in for the importer's downloadAttachment: reads what is on disk,
 * refuses to leave the fixture directory, and names the file the way the vault
 * would.
 */
function resolver(baseDirUrl: string, folder: string) {
	const taken = new Set<string>();

	return async (url: URL, el: HTMLElement): Promise<ResolvedAttachment | null> => {
		// Nothing remote, so a recording does not depend on a network.
		if (url.protocol !== 'file:') return null;
		if (!url.href.startsWith(baseDirUrl)) throw new Error('File path is outside the allowed directory');

		const filepath = nodeUrl.fileURLToPath(url.href);
		// Reading it is the point: a reference to a file that is not there
		// should fail rather than be recorded as an embed.
		nodeFs.readFileSync(filepath);

		const name = nodePath.basename(filepath);
		const ext = nodePath.extname(name).slice(1);
		const basename = ext ? nodePath.basename(name, `.${ext}`) : name;
		const extension = ext || FALLBACK_EXTENSION[el.tagName];
		if (!extension) return null;

		let candidate = `${basename}.${extension}`;
		for (let i = 1; taken.has(candidate); i++) candidate = `${basename} ${i}.${extension}`;
		taken.add(candidate);

		return { path: `${folder}/${candidate}`, name: candidate };
	};
}

const documents = fixtures(FIXTURES, '.html');

test('there are documents to convert', () => {
	assert.ok(documents.length > 0, 'expected at least one .html in tests/html');
});

for (const document of documents) {
	test(`converts ${document.name}`, async () => {
		const baseUrl = nodeUrl.pathToFileURL(document.path);
		const baseDirUrl = new URL('./', baseUrl.href).href;

		const skipped: string[] = [];
		const { markdown } = await convertHtmlDocument(nodeFs.readFileSync(document.path, 'utf8'), {
			baseUrl,
			resolveAttachment: resolver(baseDirUrl, 'Attachments'),
			onSkipped: src => skipped.push(src),
			onFailed: (src, e) => assert.fail(`${src}: ${e}`),
		});

		expectFile(markdown, expectedFor(document, `${nodePath.basename(document.name, '.html')}.md`), document.name);

		// Everything skipped should be remote: a local attachment failing to
		// resolve would otherwise disappear from the recording unremarked.
		for (const src of skipped) {
			assert.ok(/^(https?:)?\/\//.test(src), `unexpectedly skipped ${src}`);
		}
	});
}

test('resolves an attachment referred to twice only once', async () => {
	let calls = 0;
	const { markdown, attachments } = await convertHtmlDocument(
		'<p><img src="a.png"><img src="a.png"></p>',
		{
			baseUrl: new URL('file:///doc/index.html'),
			resolveAttachment: async () => {
				calls++;
				return { path: 'Attachments/a.png', name: 'a.png' };
			},
		});

	assert.equal(calls, 1);
	assert.equal(attachments.size, 1);
	assert.equal(markdown.match(/Attachments\/a\.png/g)?.length, 2);
});

test('leaves an inline data image alone', async () => {
	const { attachments } = await convertHtmlDocument(
		'<p><img src="data:image/png;base64,iVBORw0KGgo="></p>',
		{ resolveAttachment: async () => assert.fail('should not resolve a data: url') });

	assert.equal(attachments.size, 0);
});

test('reports a source it could not resolve rather than throwing', async () => {
	const failed: string[] = [];
	await convertHtmlDocument('<p><img src="a.png"></p>', {
		baseUrl: new URL('file:///doc/index.html'),
		resolveAttachment: async () => {
			throw new Error('no');
		},
		onFailed: src => failed.push(src),
	});

	assert.deepEqual(failed, ['a.png']);
});

test('carries audio and video through as embeds', async () => {
	const { markdown } = await convertHtmlDocument(
		'<p><audio src="a.mp3"></audio><video src="b.mp4"></video></p>',
		{
			baseUrl: new URL('file:///doc/index.html'),
			resolveAttachment: async url => {
				const name = nodePath.basename(url.pathname);
				return { path: `Attachments/${name}`, name };
			},
		});

	assert.match(markdown, /!\[\]\(Attachments\/a\.mp3\)/);
	assert.match(markdown, /!\[\]\(Attachments\/b\.mp4\)/);
});

test('rewrites heading IDs to the heading anchors Obsidian resolves', async () => {
	const { markdown } = await convertHtmlDocument(`
		<html><head><title>A book</title></head><body><main>
			<a href="#lexical-analysis">Lexical analysis</a>
			<h2 id="lexical-analysis">1.1 - Lexical Analysis</h2>
		</main></body></html>
	`, { resolveAttachment: async () => null });

	assert.match(markdown, /\[Lexical analysis\]\(#1\.1%20-%20Lexical%20Analysis\)/);
});

test('main-content extraction can be disabled', async () => {
	const html = `
		<html><head><title>Article</title></head><body>
			<nav><img src="https://example.com/logo.png">Navigation noise</nav>
			<main><article><h1>Article</h1>
				<p>This is the primary article body with enough words to be recognized as useful content.</p>
				<p>Another paragraph gives the extractor enough context to select this article.</p>
				<img src="https://example.com/article.png" alt="Article image">
			</article></main>
			<aside><table><tr><td>Sidebar noise</td></tr></table></aside>
			<footer>Footer noise</footer>
		</body></html>
	`;
	const options = { resolveAttachment: async () => null };

	const extracted = await convertHtmlDocument(html, options);
	const complete = await convertHtmlDocument(html, { ...options, extractMainContent: false });

	assert.doesNotMatch(extracted.markdown, /Navigation noise|Sidebar noise|Footer noise|logo\.png/);
	assert.match(extracted.markdown, /article\.png/);
	assert.match(complete.markdown, /Navigation noise/);
	assert.match(complete.markdown, /Sidebar noise/);
	assert.match(complete.markdown, /Footer noise/);
});

test('standardizes Bootstrap alerts without dropping their content', async () => {
	const { markdown } = await convertHtmlDocument(`
		<html><head><title>Bootstrap alerts</title></head><body><article>
			<p>Content before the alerts.</p>
			<div class="alert alert-info">
				<p class="alert-heading">Important</p>
				<p>This is an informational alert.</p>
			</div>
			<div class="alert alert-warning"><p>This is a warning.</p></div>
			<div class="alert alert-danger"><p>Something went wrong.</p></div>
			<div class="alert alert-success"><p>Operation completed successfully.</p></div>
			<p>Content after the alerts.</p>
		</article></body></html>
	`, { resolveAttachment: async () => null });

	assert.match(markdown, /This is an informational alert/);
});

test('uses the original page URL for format-specific extraction', async () => {
	const { markdown } = await convertHtmlDocument(`
		<html><head>
			<title>Improve the importer by test-owner · Pull Request #42</title>
			<meta name="expected-hostname" content="github.com">
			<meta property="og:url" content="https://github.com/test-owner/test-repo/pull/42">
		</head><body>
			<div class="pull-discussion-timeline">
				<div id="pullrequest-42" class="timeline-comment">
					<a class="author">original-author</a>
					<relative-time datetime="2026-08-01T00:00:00Z"></relative-time>
					<div class="comment-body markdown-body"><p>The pull request description survives extraction.</p></div>
				</div>
				<div class="review-comment">
					<a class="author">reviewer</a>
					<relative-time datetime="2026-08-02T00:00:00Z"></relative-time>
					<div class="comment-body markdown-body"><p>The review comment must survive too.</p></div>
				</div>
			</div>
		</body></html>
	`, {
		baseUrl: new URL('file:///export/pull-42.html'),
		resolveAttachment: async () => null,
	});

	assert.match(markdown, /The pull request description survives extraction/);
	assert.match(markdown, /The review comment must survive too/);
});

test('extracts React streaming content whose generated IDs need CSS escaping', async () => {
	const { markdown } = await convertHtmlDocument(`
		<html><head><title>How Many Airports Are There?</title></head><body>
			<header><nav>Home Guides About Contact</nav></header>
			<template id="B:0"></template>
			<div hidden id="S:a">
				<h1>How Many Airports Are There?</h1>
				<p>Counting airports sounds simple, but the number depends on what counts as an airport.</p>
				<p>Strict definitions include only certified facilities with scheduled passenger service.</p>
				<p>A broader count adds general aviation fields for private pilots and flight schools.</p>
				<p>Broader registries also include grass strips, heliports, and seaplane bases.</p>
				<p>Two sources can therefore be correct while reporting very different totals.</p>
				<p>The practical lesson is to check the definition before comparing the numbers.</p>
			</div>
			<template id="P:8"></template>
			<footer>Copyright Example Travel. Privacy Policy and Terms of Service.</footer>
		</body></html>
	`, { resolveAttachment: async () => null });

	assert.match(markdown, /Counting airports sounds simple/);
	assert.match(markdown, /check the definition before comparing the numbers/);
	assert.doesNotMatch(markdown, /Home Guides About Contact|Privacy Policy/);
});

test('falls back to the original document when extraction alters a protected reference', t => {
	t.mock.method(Defuddle.prototype, 'parse', () => ({
		title: 'Extracted',
		content: '<main><a href="https://obsidian-importer.invalid/reference/0/changed">Changed</a></main>',
	}) as never);

	const prepared = prepareHtmlDocument('<main><a href="kept.html">Kept</a></main>');

	assert.match(prepared.content, /href="kept\.html"/u);
	assert.doesNotMatch(prepared.content, /obsidian-importer\.invalid/u);
});

test('keeps footnote anchors as block ids Obsidian can resolve', async () => {
	const { markdown } = await convertHtmlDocument(`
		<html><head><title>Notes</title></head><body>
			<p>See the note<a class="sdfootnoteanc" name="sdfootnote2anc" href="#sdfootnote2sym"><sup>2</sup></a>.</p>
			<div id="sdfootnote2">
				<p><a class="sdfootnotesym" name="sdfootnote2sym" href="#sdfootnote2anc">2</a> The footnote text.</p>
			</div>
		</body></html>
	`, { resolveAttachment: async () => null });

	assert.match(markdown, /\[2\]\(#\^sdfootnote2sym\)/);
	assert.match(markdown, /\[2\]\(#\^sdfootnote2anc\)/);
	assert.match(markdown, / \^sdfootnote2anc(?:\s|$)/);
	assert.match(markdown, / \^sdfootnote2sym(?:\s|$)/);
	assert.match(markdown, /The footnote text/);
});

test('a named anchor on a heading becomes a heading link', async () => {
	const { markdown } = await convertHtmlDocument(`
		<html><body>
			<p><a href="#chapter">Chapter</a></p>
			<h2><a name="chapter"></a>Chapter Title</h2>
		</body></html>
	`, { resolveAttachment: async () => null });

	assert.match(markdown, /\[Chapter\]\(#Chapter%20Title\)/);
	assert.match(markdown, /## Chapter Title/);
	assert.doesNotMatch(markdown, /\^chapter/);
});

test('an empty anchor immediately before a heading names that heading', async () => {
	const { markdown } = await convertHtmlDocument(`
		<html><body>
			<p><a href="#chapter">Chapter</a></p>
			<a name="chapter"></a>
			<h2>Chapter Title</h2>
		</body></html>
	`, { resolveAttachment: async () => null });

	assert.match(markdown, /\[Chapter\]\(#Chapter%20Title\)/);
	assert.doesNotMatch(markdown, /\^chapter/);
});

test('a linked paragraph id is written as a block id', async () => {
	const { markdown } = await convertHtmlDocument(`
		<body>
			<p><a href="#plain">to plain</a></p>
			<p id="plain">Plain target.</p>
		</body>
	`, { resolveAttachment: async () => null });

	assert.match(markdown, /\[to plain\]\(#\^plain\)/);
	assert.match(markdown, /Plain target\. \^plain/);
});

test('an id Obsidian cannot use as a block id is rewritten on both sides', async () => {
	const { markdown } = await convertHtmlDocument(`
		<body>
			<p><a href="#note_1">odd</a></p>
			<p id="note_1">Odd id.</p>
		</body>
	`, { resolveAttachment: async () => null });

	assert.match(markdown, /\[odd\]\(#\^note-1\)/);
	assert.match(markdown, /Odd id\. \^note-1/);
});

test('several anchors in one paragraph share the one block id it can carry', async () => {
	const { markdown } = await convertHtmlDocument(`
		<body>
			<p>Text<a name="sdfootnote1anc" href="#one">1</a> and <a name="sdfootnote2anc" href="#two">2</a>.</p>
			<p><a href="#sdfootnote1anc">back one</a></p>
			<p><a href="#sdfootnote2anc">back two</a></p>
			<p id="one">First.</p>
			<p id="two">Second.</p>
		</body>
	`, { resolveAttachment: async () => null });

	assert.match(markdown, /\[1\]\(#\^one\)/);
	assert.match(markdown, /\[2\]\(#\^two\)/);
	assert.match(markdown, /\[back one\]\(#\^sdfootnote1anc\)/);
	assert.match(markdown, /\[back two\]\(#\^sdfootnote1anc\)/);
	assert.match(markdown, / \^sdfootnote1anc/);
	assert.doesNotMatch(markdown, /\^sdfootnote2anc/);
});

test('an id nothing links to is left out of the note', async () => {
	const { markdown } = await convertHtmlDocument(
		'<p id="unused">Just a paragraph.</p>',
		{ resolveAttachment: async () => null });

	assert.equal(markdown, 'Just a paragraph.');
	assert.doesNotMatch(markdown, /\^unused/);
});

test('keeps a linked anchor when extraction drops its marker', async t => {
	t.mock.method(Defuddle.prototype, 'parse', () => ({
		title: 'Extracted',
		content: '<main><p>Only the intro.</p></main>',
	}) as never);

	const { markdown } = await convertHtmlDocument(
		'<body><p><a href="#note">jump</a></p><p id="note">Target.</p></body>',
		{ resolveAttachment: async () => null });

	assert.match(markdown, /\[jump\]\(#\^note\)/);
	assert.match(markdown, /Target\. \^note/);
});

test('a list item and a table keep anchors outside the syntax that would swallow them', async () => {
	const { markdown } = await convertHtmlDocument(`
		<body>
			<ul><li id="item">Item</li></ul>
			<p><a href="#item">item</a></p>
			<table><tr><td id="cell">Cell</td></tr></table>
			<p><a href="#cell">cell</a></p>
		</body>
	`, { resolveAttachment: async () => null });

	assert.match(markdown, /^- Item \^item$/m);
	assert.match(markdown, /\[item\]\(#\^item\)/);
	assert.match(markdown, /\[cell\]\(#\^cell\)/);
	assert.match(markdown, /^\^cell$/m);
});

test('exposes Defuddle metadata and custom extractor variables to note templates', async t => {
	t.mock.method(Defuddle.prototype, 'parse', () => ({
		title: 'A recorded talk',
		author: 'Ada',
		content: '<main><p>Talk notes</p></main>',
		description: 'An example',
		domain: 'example.com',
		favicon: 'https://example.com/favicon.ico',
		image: 'https://example.com/image.png',
		language: 'en',
		published: '2026-08-20',
		site: 'Example',
		wordCount: 2,
		variables: { transcript: 'Speaker: hello' },
	}) as never);

	const { markdown, variables } = await convertHtmlDocument('<title>Fallback</title>', {
		baseUrl: new URL('https://example.com/talk'),
		resolveAttachment: async () => null,
	});

	assert.equal(variables.title, 'A recorded talk');
	assert.equal(variables.author, 'Ada');
	assert.equal(variables.transcript, 'Speaker: hello');
	assert.equal(variables.url, 'https://example.com/talk');
	assert.equal(variables.content, markdown);
});
