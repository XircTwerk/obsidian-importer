import Defuddle from 'defuddle';
import { htmlToMarkdown } from 'obsidian';
import { parseHTML } from '../../util';

export interface ResolvedAttachment {
	path: string;
	name: string;
}

export interface HtmlConversionOptions {
	resolveAttachment: (url: URL, el: HTMLElement, source: string) => Promise<ResolvedAttachment | null>;
	baseUrl?: URL;
	onAttachment?: (attachment: ResolvedAttachment) => void;
	onSkipped?: (src: string) => void;
	onFailed?: (src: string, error: unknown) => void;
	isCancelled?: () => boolean;
}

export interface HtmlPreparationOptions {
	baseUrl?: URL;
	extractMainContent?: boolean;
	resolveFragment?: (href: string) => string | null;
	/**
	 * Fragment ids other notes link to. This note has to keep those anchors
	 * even when nothing on the page itself points at them.
	 */
	referencedFragments?: Iterable<string>;
}

export interface HtmlDocumentConversionOptions extends HtmlConversionOptions, HtmlPreparationOptions {}

export interface ConvertedHtml {
	markdown: string;
	attachments: Map<string, ResolvedAttachment>;
	variables: Record<string, unknown>;
}

export interface PreparedHtml {
	content: string;
	title: string;
	variables: Record<string, unknown>;
}

export interface HtmlDocumentMetadata {
	title: string;
	/** Fragment id → heading text. Obsidian links to the text, not the id. */
	headings: Map<string, string>;
	/**
	 * Fragment id → block id, for targets that are not headings.
	 * One block can only carry one id, so several fragments on the same
	 * paragraph share whichever id was assigned first.
	 */
	blocks: Map<string, string>;
	/** hrefs that include a `#`, as written, so other pages can point at them. */
	fragmentHrefs: string[];
}

function fixDocumentUrls(el: Element) {
	fixElementRef(el, 'src');
	fixElementRef(el, 'href');
}

function fixElementRef(element: Element, attribute: string) {
	for (let el of Array.from(element.querySelectorAll(`[${attribute}]`))) {
		let value = el.getAttribute(attribute);
		if (value?.startsWith('file:///') === false && value?.contains('\\')) {
			el.setAttribute(attribute, value.replace(/\\/g, '/'));
		}
	}
}

export function inspectHtmlDocument(htmlContent: string, baseUrl?: URL): HtmlDocumentMetadata {
	const dom = parseHTML(htmlContent);
	fixDocumentUrls(dom);
	const originalTitle = dom.ownerDocument?.querySelector('title')?.textContent?.trim() ?? '';
	const fragments = indexFragments(dom);
	const hrefs = fragmentHrefs(dom);
	const fallbackUrl = baseUrl ?? new URL('https://localhost/');
	const url = extractionUrl(dom, fallbackUrl);
	let title = originalTitle;
	try {
		protectUnsafeIds(dom);
		title = extractWithDefuddle(dom, url).title.trim() || originalTitle;
	}
	catch {
		title = originalTitle;
	}

	return {
		title,
		headings: fragments.headings,
		blocks: fragments.blocks,
		fragmentHrefs: hrefs,
	};
}

export function prepareHtmlDocument(htmlContent: string, {
	baseUrl,
	extractMainContent = true,
	resolveFragment,
	referencedFragments,
}: HtmlPreparationOptions = {}): PreparedHtml {
	const dom = parseHTML(htmlContent);
	fixDocumentUrls(dom);

	const url = baseUrl ?? new URL('https://localhost/');
	const sourceUrl = extractionUrl(dom, url);
	const originalTitle = dom.ownerDocument?.querySelector('title')?.textContent?.trim() ?? '';
	const fragments = indexFragments(dom);
	const wanted = linkedFragments(dom, url);
	if (referencedFragments) {
		for (const fragment of referencedFragments) wanted.add(fragment);
	}
	// Snapshot before the markers, so a template's full HTML is the source.
	const fullHtml = dom.outerHTML;
	const requiredBlocks = materializeFragmentMarkers(dom, fragments, wanted);
	// Extraction drops id and name, so the fallback has to carry the markers too.
	const marked = dom.outerHTML;
	const tables = dom.findAll('table').map(table => table.cloneNode(true) as Element);
	const figures = dom.findAll('figure').map(figure => figure.cloneNode(true) as Element);
	const references = protectReferences(dom);
	const ids = protectUnsafeIds(dom);
	try {
		const result = extractWithDefuddle(dom, sourceUrl);
		const extracted = extractMainContent
			? restoreContent(result.content, references, ids, url, fragments, requiredBlocks, resolveFragment, tables, figures)
			: null;
		const content = extracted?.usable
			? extracted.content
			: restoreContent(marked, new Map(), new Map(), url, fragments, requiredBlocks, resolveFragment)!.content;

		return {
			content,
			title: result.title.trim() || originalTitle,
			variables: {
				title: result.title.trim() || originalTitle,
				author: result.author,
				contentHtml: content,
				description: result.description,
				domain: result.domain,
				favicon: result.favicon,
				fullHtml,
				image: result.image,
				language: result.language,
				published: result.published,
				site: result.site,
				url: sourceUrl.href,
				words: result.wordCount,
				...result.variables,
			},
		};
	}
	catch {
		const restored = restoreContent(marked, new Map(), new Map(), url, fragments, requiredBlocks, resolveFragment);
		const content = restored?.content ?? fullHtml;
		return {
			content,
			title: originalTitle,
			variables: { title: originalTitle, contentHtml: content, fullHtml, url: sourceUrl.href },
		};
	}
}

function extractWithDefuddle(dom: Element, url: URL) {
	return new Defuddle(dom.ownerDocument, {
		url: url.href,
		useAsync: false,
		removeSmallImages: false,
		standardize: true,
	}).parse();
}

function extractionUrl(dom: Element, fallback: URL): URL {
	const candidates = [
		dom.querySelector('link[rel="canonical"]')?.getAttribute('href'),
		dom.querySelector('meta[property="og:url"]')?.getAttribute('content'),
		dom.querySelector('meta[name="twitter:url"]')?.getAttribute('content'),
	];

	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			const url = new URL(candidate, fallback);
			if (url.protocol === 'http:' || url.protocol === 'https:') return url;
		}
		catch {
			continue;
		}
	}

	return fallback;
}

export async function convertHtmlDocument(
	htmlContent: string,
	options: HtmlDocumentConversionOptions,
): Promise<ConvertedHtml> {
	return await convertPreparedHtml(
		prepareHtmlDocument(htmlContent, options), options);
}

export async function convertPreparedHtml(prepared: PreparedHtml, options: HtmlConversionOptions): Promise<ConvertedHtml> {
	const { resolveAttachment, baseUrl, onAttachment, onSkipped, onFailed, isCancelled } = options;

	const dom = parseHTML(prepared.content);
	fixDocumentUrls(dom);

	const seen = new Map<string, ResolvedAttachment | null>();
	const attachments = new Map<string, ResolvedAttachment>();

	for (let el of dom.findAll('img, audio, video')) {
		if (isCancelled?.()) break;

		let src = el.getAttribute('src');
		if (!src) continue;

		try {
			const url = new URL(src.startsWith('//') ? `https:${src}` : src, baseUrl);

			if (url.protocol === 'data:') continue;

			const key = url.href;
			let attachment = seen.get(key);

			if (!seen.has(key)) {
				attachment = await resolveAttachment(url, el, src);
				seen.set(key, attachment);

				if (attachment) {
					attachments.set(attachment.path, attachment);
					onAttachment?.(attachment);
				}
				else onSkipped?.(src);
			}

			if (!attachment) continue;

			el.setAttribute('src', attachment.path.replace(/ /g, '%20'));

			// Tag names work in both Obsidian's DOM and the headless test DOM.
			if (el.tagName !== 'IMG') {
				el.replaceWith(createEl('img', {
					attr: {
						src: attachment.path.replace(/ /g, '%20'),
						alt: el.getAttr('alt'),
					},
				}));
			}
		}
		catch (e) {
			onFailed?.(src, e);
		}
	}

	const markdown = htmlToMarkdown(dom.querySelector('body') ?? dom);
	return {
		markdown,
		attachments,
		variables: { ...prepared.variables, content: markdown },
	};
}

const REFERENCE_PREFIX = 'https://obsidian-importer.invalid/reference/';
const ID_PREFIX = 'obsidian-importer-id-';

function protectReferences(dom: Element): Map<string, string> {
	const references = new Map<string, string>();
	let index = 0;
	for (const attribute of ['href', 'src']) {
		for (const el of dom.findAll(`[${attribute}]`)) {
			const value = el.getAttribute(attribute);
			if (value === null) continue;

			const token = `${REFERENCE_PREFIX}${index++}`;
			references.set(token, value);
			el.setAttribute(attribute, token);
		}
	}
	return references;
}

function protectUnsafeIds(dom: Element): Map<string, string> {
	const ids = new Map<string, string>();
	const elements = dom.findAll('[id]');
	const used = new Set(elements.map(el => el.getAttribute('id')));
	let index = 0;

	for (const el of elements) {
		const id = el.getAttribute('id');
		if (!id || /^[A-Za-z_][A-Za-z\d_-]*$/u.test(id)) continue;

		let token: string;
		do token = `${ID_PREFIX}${index++}`;
		while (used.has(token));

		used.add(token);
		ids.set(token, id);
		el.setAttribute('id', token);
	}

	return ids;
}

function restoreContent(
	content: string,
	references: Map<string, string>,
	ids: Map<string, string>,
	page: URL,
	fragments: FragmentIndex,
	requiredBlocks: Set<string>,
	resolveFragment?: (href: string) => string | null,
	originalTables: Element[] = [],
	originalFigures: Element[] = [],
): { content: string, usable: boolean } | null {
	const dom = parseHTML(content);
	restoreSelectedTables(dom, originalTables);
	restoreSelectedFigures(dom, originalFigures);
	for (const attribute of ['href', 'src']) {
		for (const el of dom.findAll(`[${attribute}]`)) {
			const value = el.getAttribute(attribute);
			const original = value === null ? undefined : references.get(value);
			if (original !== undefined) el.setAttribute(attribute, original);
			else if (references.size > 0 && value?.startsWith(REFERENCE_PREFIX)) return null;
		}
	}
	for (const el of dom.findAll('[id]')) {
		const value = el.getAttribute('id');
		const original = value === null ? undefined : ids.get(value);
		if (original !== undefined) el.setAttribute('id', original);
		else if (ids.size > 0 && value?.startsWith(ID_PREFIX)) return null;
	}
	if (!keepsLinkedHeadings(dom, page, fragments.headings)) return null;
	if (!keepsBlockMarkers(dom, requiredBlocks)) return null;
	replaceBlockMarkers(dom);

	for (const link of dom.findAll('a[href]')) {
		const href = link.getAttribute('href');
		if (!href) continue;

		const replacement = localFragment(href, page, fragments) ?? resolveFragment?.(href);
		if (replacement) link.setAttribute('href', replacement);
	}

	const body = dom.querySelector('body') ?? dom;
	return {
		content: dom.outerHTML,
		usable: !!body.textContent?.trim()
			|| !!body.querySelector('img, audio, video, iframe, table, pre, hr'),
	};
}

function restoreSelectedFigures(dom: Element, originals: Element[]): void {
	restoreSelectedElements(dom.findAll('figure'), originals, figureKey);
}

function restoreSelectedTables(dom: Element, originals: Element[]): void {
	restoreSelectedElements(dom.findAll('table'), originals, tableKey);
}

function restoreSelectedElements(
	selected: Element[],
	originals: Element[],
	keyFor: (element: Element) => string,
): void {
	const byKey = new Map<string, Element[]>();
	for (const original of originals) {
		const key = keyFor(original);
		if (!key) continue;

		const matches = byKey.get(key) ?? [];
		matches.push(original);
		byKey.set(key, matches);
	}

	for (const element of selected) {
		const key = keyFor(element);
		const original = byKey.get(key)?.shift();
		if (original) element.replaceWith(original);
	}
}

function tableKey(table: Element): string {
	return normalizedText(table.querySelector('th, td')?.textContent ?? '');
}

function figureKey(figure: Element): string {
	return normalizedText(figure.querySelector('figcaption')?.textContent ?? '')
		|| normalizedText(figure.textContent ?? '')
		|| normalizedText(figure.querySelector('img, audio, video')?.getAttribute('alt') ?? '');
}

function normalizedText(text: string): string {
	return text.replace(/\s+/gu, ' ').trim();
}

function keepsLinkedHeadings(dom: Element, page: URL, headings: Map<string, string>): boolean {
	const extracted = new Set(dom.findAll('h1, h2, h3, h4, h5, h6')
		.map(heading => normalizedText(heading.textContent ?? '')));

	for (const link of dom.findAll('a[href]')) {
		const href = link.getAttribute('href');
		const heading = href ? localHeadingText(href, page, headings) : null;
		if (heading && !extracted.has(normalizedText(heading))) return false;
	}

	return true;
}

function localHeadingText(href: string, page: URL, headings: Map<string, string>): string | null {
	try {
		const target = new URL(href, page);
		if (target.origin !== page.origin || target.pathname !== page.pathname || target.search !== page.search
			|| !target.hash) return null;

		return headings.get(safeDecode(target.hash.slice(1))) ?? null;
	}
	catch {
		return null;
	}
}

/**
 * Where a same-page fragment goes once the note is Markdown.
 *
 * A heading keeps its text, which is what Obsidian links to. Anything else
 * becomes a block id (`#^id`). A fragment this page never declared stays a
 * hash, so a link to a missing target is not dropped.
 */
function localFragment(href: string, page: URL, fragments: FragmentIndex): string | null {
	try {
		const target = new URL(href, page);
		if (target.origin !== page.origin || target.pathname !== page.pathname || target.search !== page.search
			|| !target.hash) return null;

		const id = safeDecode(target.hash.slice(1));
		if (!id) return target.hash;

		const heading = fragments.headings.get(id);
		if (heading) return `#${encodeURIComponent(heading)}`;

		const blockId = fragments.blocks.get(id);
		if (blockId) return `#^${blockId}`;

		return target.hash;
	}
	catch {
		return null;
	}
}

interface FragmentIndex {
	headings: Map<string, string>;
	blocks: Map<string, string>;
}

/**
 * Obsidian resolves `[[#Heading]]` and `[[#^block-id]]`, not an HTML id.
 * `id` and `<a name>` are both fragment targets. An id wins when both exist,
 * which is how a browser chooses the target.
 */
function indexFragments(dom: Element): FragmentIndex {
	const headings = new Map<string, string>();
	const blocks = new Map<string, string>();
	const seen = new Set<string>();
	const usedBlockIds = new Set<string>();
	const hostBlockIds = new Map<Element, string>();
	const elements = dom.findAll('[id], a[name]');

	const consider = (el: HTMLElement, fragment: string) => {
		if (seen.has(fragment)) return;
		seen.add(fragment);

		const heading = headingForFragment(el);
		if (heading) {
			const text = heading.textContent?.trim().replace(/\s+/g, ' ');
			if (text) headings.set(fragment, text);
			return;
		}

		const host = blockHost(el);
		const existing = hostBlockIds.get(host);
		if (existing) {
			blocks.set(fragment, existing);
			return;
		}

		const blockId = allocateBlockId(fragment, usedBlockIds);
		hostBlockIds.set(host, blockId);
		blocks.set(fragment, blockId);
	};

	for (const el of elements) {
		const id = el.getAttribute('id');
		if (id) consider(el, id);
	}
	for (const el of elements) {
		if (el.tagName !== 'A') continue;
		const name = el.getAttribute('name');
		if (name) consider(el, name);
	}

	return { headings, blocks };
}

function fragmentHrefs(dom: Element): string[] {
	const hrefs: string[] = [];
	for (const link of dom.findAll('a[href]')) {
		const href = link.getAttribute('href');
		if (href?.includes('#')) hrefs.push(href);
	}
	return hrefs;
}

function linkedFragments(dom: Element, page: URL): Set<string> {
	const linked = new Set<string>();
	for (const link of dom.findAll('a[href]')) {
		const id = samePageFragment(link.getAttribute('href'), page);
		if (id) linked.add(id);
	}
	return linked;
}

function samePageFragment(href: string | null, page: URL): string | null {
	if (!href) return null;
	try {
		const target = new URL(href, page);
		if (target.origin !== page.origin || target.pathname !== page.pathname || target.search !== page.search
			|| !target.hash) return null;
		return safeDecode(target.hash.slice(1)) || null;
	}
	catch {
		return null;
	}
}

/** Block ids are ASCII letters, digits, and dashes, and they are case-insensitive. */
const BLOCK_ID_PATTERN = /^[A-Za-z0-9-]+$/u;

function allocateBlockId(fragment: string, used: Set<string>): string {
	const base = BLOCK_ID_PATTERN.test(fragment) ? fragment : sanitizeBlockId(fragment);
	let candidate = base;
	let n = 2;
	while (used.has(candidate.toLowerCase())) candidate = `${base}-${n++}`;
	used.add(candidate.toLowerCase());
	return candidate;
}

function sanitizeBlockId(fragment: string): string {
	const cleaned = fragment
		.normalize('NFKD')
		.replace(/[^A-Za-z0-9-]+/gu, '-')
		.replace(/^-+|-+$/gu, '');
	return cleaned || 'anchor';
}

function headingForFragment(el: Element): Element | null {
	if (isHeading(el)) return el;
	const enclosing = el.closest('h1, h2, h3, h4, h5, h6');
	if (enclosing) return enclosing;
	// `<a name="chapter"></a>` immediately before a heading names that heading.
	if (el.tagName !== 'A' || !isEmptyAnchor(el)) return null;
	const next = nextHeading(el);
	if (next) return next;

	const parent = el.parentElement;
	if (!parent || parent.tagName === 'BODY' || parent.tagName === 'HTML') return null;
	if (parent.textContent?.trim()) return null;
	return nextHeading(parent);
}

function isHeading(el: Element): boolean {
	return /^H[1-6]$/u.test(el.tagName);
}

function isEmptyAnchor(el: Element): boolean {
	if (el.textContent?.trim()) return false;
	return !el.querySelector('img, audio, video, svg, picture, canvas, iframe, object');
}

function nextHeading(el: Element): Element | null {
	let sibling: Node | null = el.nextSibling;
	while (sibling) {
		if (sibling.nodeType === Node.ELEMENT_NODE) {
			const element = sibling as Element;
			if (isHeading(element)) return element;
			if (!(element.tagName === 'A' && isEmptyAnchor(element))) return null;
		}
		else if (sibling.nodeType === Node.TEXT_NODE && sibling.textContent?.trim()) return null;
		sibling = sibling.nextSibling;
	}
	return null;
}

/**
 * The block the fragment scrolls to. A table, quote, or code block takes the
 * whole block, because Obsidian will not link to a piece of one.
 */
function blockHost(el: Element): Element {
	return el.closest('table')
		?? el.closest('blockquote')
		?? el.closest('pre')
		?? el.closest('p, li, dt, dd, figcaption')
		?? el;
}

/**
 * Private-use sentinels. Main-content extraction removes id and name, so the
 * anchor has to travel inside the text and be written back afterwards.
 */
const MARKER_PREFIX = '\uE000';
const MARKER_SUFFIX = '\uE001';

function markerPattern(): RegExp {
	// A fresh expression: a shared /g pattern keeps lastIndex between calls.
	return new RegExp(`${MARKER_PREFIX}([A-Za-z0-9-]+)${MARKER_SUFFIX}`, 'gu');
}

/** Paragraphs and list items carry a block id at the end of the line. */
const MARKER_INSIDE = new Set(['P', 'LI', 'DT', 'DD', 'FIGCAPTION']);

/** Inserts one marker per block id and returns the ids a kept extraction must still contain. */
function materializeFragmentMarkers(dom: Element, fragments: FragmentIndex, wanted: Set<string>): Set<string> {
	const required = new Set<string>();
	const placed = new Set<string>();

	for (const [fragment, blockId] of fragments.blocks) {
		if (!wanted.has(fragment)) continue;
		if (!placed.has(blockId)) {
			const el = findFragmentElement(dom, fragment);
			if (!el) continue;
			insertBlockMarker(blockHost(el), blockId);
			placed.add(blockId);
		}
		required.add(blockId);
	}

	return required;
}

function findFragmentElement(dom: Element, fragment: string): HTMLElement | null {
	for (const el of dom.findAll('[id]')) {
		if (el.getAttribute('id') === fragment) return el;
	}
	for (const el of dom.findAll('a[name]')) {
		if (el.getAttribute('name') === fragment) return el;
	}
	return null;
}

function insertBlockMarker(host: Element, blockId: string): void {
	const marker = `${MARKER_PREFIX}${blockId}${MARKER_SUFFIX}`;
	if (MARKER_INSIDE.has(host.tagName)) {
		host.appendText(marker);
		return;
	}

	// A marker after <body> would sit outside the content htmlToMarkdown reads.
	if (!host.parentElement || host.tagName === 'BODY' || host.tagName === 'HTML') {
		host.appendText(marker);
		return;
	}

	host.insertAdjacentElement('afterend', createEl('p', { text: marker }));
}

function keepsBlockMarkers(dom: Element, required: Set<string>): boolean {
	if (required.size === 0) return true;
	const found = blockMarkers(dom);
	for (const blockId of required) {
		if (!found.has(blockId)) return false;
	}
	return true;
}

function blockMarkers(dom: Element): Set<string> {
	const found = new Set<string>();
	visitText(dom, node => {
		const text = node.textContent ?? '';
		for (const match of text.matchAll(markerPattern())) {
			if (match[1]) found.add(match[1]);
		}
	});
	return found;
}

function replaceBlockMarkers(dom: Element): void {
	visitText(dom, node => {
		const text = node.textContent ?? '';
		if (!text.includes(MARKER_PREFIX)) return;
		node.textContent = text.replace(markerPattern(), (match, blockId: string, offset: number) => {
			const before = text.slice(0, offset);
			const after = text.slice(offset + match.length);
			// A marker that is its own paragraph is already on its own line.
			// One appended after other text needs the space that makes `^id` a block id.
			const alone = before.trim() === '' && after.trim() === '' && !hasPreviousContent(node);
			return alone ? `^${blockId}` : ` ^${blockId}`;
		});
	});
}

function hasPreviousContent(node: Text): boolean {
	let sibling: Node | null = node.previousSibling;
	while (sibling) {
		if (sibling.textContent?.trim()) return true;
		sibling = sibling.previousSibling;
	}
	return false;
}

function visitText(node: Node, visit: (text: Text) => void): void {
	if (node.nodeType === Node.TEXT_NODE) {
		visit(node as Text);
		return;
	}
	for (const child of Array.from(node.childNodes)) visitText(child, visit);
}

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	}
	catch {
		return value;
	}
}
