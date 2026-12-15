import { morphdom } from '../../lib.js';

/**
 * Check if the current browser supports native segmentation function.
 * @returns {boolean} True if the Segmenter is supported by the current browser.
 */
export function isSegmenterSupported() {
    return typeof Intl.Segmenter === 'function';
}

/**
 * Segment text in the given HTML content using Intl.Segmenter.
 * @param {HTMLElement} htmlElement Target HTML element
 * @param {string} htmlContent HTML content to segment
 * @param {'word'|'grapheme'|'sentence'} [granularity='word'] Text split granularity
 */
export function segmentTextInElement(htmlElement, htmlContent, granularity = 'word') {
    htmlElement.innerHTML = htmlContent;

    if (!isSegmenterSupported()) {
        return;
    }

    // TODO: Support more locales, make granularity configurable.
    const segmenter = new Intl.Segmenter('en-US', { granularity });
    const textNodes = [];
    const walker = document.createTreeWalker(htmlElement, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
        const textNode = /** @type {Text} */ (walker.currentNode);

        // Skip ancestors of code/pre
        if (textNode.parentElement && textNode.parentElement.closest('pre, code')) {
            continue;
        }

        // Skip text nodes that are empty or only whitespace
        if (/^\s*$/.test(textNode.data)) {
            continue;
        }

        textNodes.push(textNode);
    }

    // Split every text node into segments using spans
    for (const textNode of textNodes) {
        const fragment = document.createDocumentFragment();
        const segments = segmenter.segment(textNode.data);
        for (const segment of segments) {
            // TODO: Apply a different class for different segment length/content?
            // For now, just use a single class for all segments.
            const span = document.createElement('span');
            span.innerText = segment.segment;
            span.className = 'text_segment';
            fragment.appendChild(span);
        }
        textNode.replaceWith(fragment);
    }
}

/**
 * Apply stream fade-in effect to the given message text element by morphing its content.
 * @param {HTMLElement} messageTextElement Message text element
 * @param {string} htmlContent New HTML content to apply
 */
export function applyStreamFadeIn(messageTextElement, htmlContent) {
    const targetElement = /** @type {HTMLElement} */ (messageTextElement.cloneNode());
    segmentTextInElement(targetElement, htmlContent);
    morphdom(messageTextElement, targetElement);
}

// Only reuse inert prose. Keep the normal rendering path for authored HTML,
// controls, images and other elements with attributes or lifecycle callbacks.
const richMarkup = /<(?!\/?(?:p|br|em|i|b|strong|q|s|del|u|code|pre|blockquote|ol|ul|li)\s*\/?>)/i;
const graphemes = isSegmenterSupported() ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

// Words arriving in one paint have the same 300 ms animation. Keep earlier
// boundaries for morphdom and give only the newly arrived run a fresh span.
function segmentStreamRuns(parent, previous) {
    for (const node of Array.from(parent.childNodes)) {
        if (node.nodeType === Node.TEXT_NODE && node.data.trim()) {
            const fragment = document.createDocumentFragment();
            const append = text => {
                const span = document.createElement('span');
                span.className = 'text_segment';
                span.textContent = text;
                fragment.append(span);
            };
            let offset = 0;
            let boundaries;
            while (previous?.classList?.contains('text_segment')) {
                const text = previous.textContent;
                if (!text || !node.data.startsWith(text, offset)) break;
                // Combining marks and joined emoji may complete the previous run.
                const end = offset + text.length;
                if (end < node.data.length) {
                    boundaries ??= graphemes.segment(node.data);
                    if (boundaries.containing(end).index !== end) break;
                }
                append(text);
                offset = end;
                previous = previous.nextSibling;
            }
            if (offset < node.data.length) append(node.data.slice(offset));
            node.replaceWith(fragment);
            continue;
        }
        if (node.childNodes.length && !node.matches('pre, code')) {
            segmentStreamRuns(node, previous?.nodeName === node.nodeName ? previous.firstChild : null);
        }
        previous = previous?.nextSibling;
    }
}

/** Reconcile already sanitized output, never partial input to Markdown or extension hooks. */
export class StreamRenderer {
    #previous = [];
    #fade = false;

    /**
     * @param {HTMLElement} element
     * @param {string} html Complete sanitized HTML
     * @param {boolean} fade
     * @param {boolean} final
     */
    render(element, html, fade, final) {
        if (!html || richMarkup.test(html) || (final && !fade)) {
            this.#previous = [];
            if (fade) applyStreamFadeIn(element, html);
            else if (html || element.firstChild) element.innerHTML = html;
            return;
        }
        if (final) {
            this.#previous = [];
            const target = element.cloneNode();
            target.innerHTML = html;
            if (isSegmenterSupported()) segmentStreamRuns(target, element.firstChild);
            morphdom(element, target);
            return;
        }

        let index = 0;
        let live = element.firstChild;
        let offset = 0;
        // Reuse only complete, byte-identical paragraphs from the sanitized
        // snapshot. A plugin may decorate, move or replace the live nodes.
        if (fade === this.#fade && html.length >= 2048) {
            while (live && html.startsWith('<p>', offset)) {
                const prior = this.#previous[index];
                if (prior?.live !== live || prior.source.nodeName !== 'P') break;
                const paragraph = prior.markup ??= prior.source.outerHTML;
                if (!html.startsWith(paragraph, offset)) break;
                offset += paragraph.length;
                index++;
                live = live.nextSibling;
                // Never split a text node at the boundary of the parsed suffix.
                const gap = this.#previous[index];
                if (live && gap?.live === live && gap.source.nodeType === Node.TEXT_NODE
                    && gap.source.data === '\n' && html.startsWith('\n<p>', offset)) {
                    offset++;
                    index++;
                    live = live.nextSibling;
                }
            }
        }

        const template = document.createElement('template');
        template.innerHTML = html.slice(offset);
        let source = template.content.firstChild;
        while (fade === this.#fade && live && source) {
            const prior = this.#previous[index];
            if (prior?.live !== live || !prior.source.isEqualNode(source)) break;
            index++;
            live = live.nextSibling;
            source = source.nextSibling;
        }
        this.#previous.length = index;
        this.#fade = fade;
        if (!live && !source) return;

        // Only segment the changed tail. Morph its first paragraph to preserve
        // already running word animations within an unfinished paragraph.
        const tail = document.createDocumentFragment();
        // Detach snapshots so a single retained paragraph cannot pin an entire
        // earlier message (including every prefix from earlier frames).
        const sources = [];
        for (let node = source; node; node = node.nextSibling) {
            if (fade && node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
                // Segmenting a bare text node would break the 1:1 snapshot mapping.
                this.#previous = [];
                applyStreamFadeIn(element, html);
                return;
            }
            tail.append(node.cloneNode(true));
            sources.push(node);
        }
        for (const node of sources) node.remove();
        if (fade && isSegmenterSupported()) segmentStreamRuns(tail, live);
        let cursor = 0;
        if (live?.nodeName === 'P' && tail.firstChild?.nodeName === 'P') {
            const paragraph = tail.firstChild;
            paragraph.remove();
            morphdom(live, paragraph);
            this.#previous.push({ source: sources[cursor++], live });
            live = live.nextSibling;
        }
        while (live) {
            const sibling = live.nextSibling;
            live.remove();
            live = sibling;
        }
        for (const node of tail.childNodes) {
            this.#previous.push({ source: sources[cursor++], live: node });
        }
        element.append(tail);
    }
}
