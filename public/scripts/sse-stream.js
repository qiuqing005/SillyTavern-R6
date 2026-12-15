import { power_user } from './power-user.js';

// Symbol for not primary swipe error
const NOT_PRIMARY = Symbol('not_primary_swipe');

/**
 * A stream which handles Server-Sent Events from a binary ReadableStream like you get from the fetch API.
 */
class EventSourceStream {
    /** @param {(event: MessageEvent | null) => void} [onArrival] Notify the smoother before it consumes an event. */
    constructor(onArrival) {
        const decoder = new TextDecoderStream('utf-8');

        let lastEventId = '';
        let pending = '';
        const separator = /\r\n\r\n|\r\r|\n\n/g;

        function dispatch(controller, eventType, eventData) {
            const event = new MessageEvent(eventType || 'message', { data: eventData, lastEventId });
            onArrival?.(event);
            controller.enqueue(event);
        }

        function processChunk(chunk, controller) {
            // A separator can span reads. Do not rescan the entire partial event.
            separator.lastIndex = Math.max(0, pending.length - 3);
            const buffer = pending + chunk;
            let start = 0;
            let match;
            while ((match = separator.exec(buffer)) !== null) {
                const eventChunk = buffer.slice(start, match.index);
                start = separator.lastIndex;
                if (eventChunk.startsWith('data:') && !/[\n\r\u2028\u2029]/.test(eventChunk)) {
                    dispatch(controller, 'message', eventChunk.slice(eventChunk[5] === ' ' ? 6 : 5));
                    continue;
                }
                let eventType = '';
                // Split up by single newlines.
                const lines = eventChunk.split(/\n|\r|\r\n/g);
                let eventData = '';
                for (const line of lines) {
                    const lineMatch = /([^:]+)(?:: ?(.*))?/.exec(line);
                    if (lineMatch) {
                        const field = lineMatch[1];
                        const value = lineMatch[2] || '';

                        switch (field) {
                            case 'event':
                                eventType = value;
                                break;
                            case 'data':
                                eventData += value;
                                eventData += '\n';
                                break;
                            case 'id':
                                // The ID field cannot contain null, per the spec
                                if (!value.includes('\0')) lastEventId = value;
                                break;
                            // We do nothing for the `delay` type, and other types are explicitly ignored
                        }
                    }
                }


                // https://html.spec.whatwg.org/multipage/server-sent-events.html#dispatchMessage
                // Skip the event if the data buffer is the empty string.
                if (eventData === '') continue;

                if (eventData[eventData.length - 1] === '\n') {
                    eventData = eventData.slice(0, -1);
                }

                dispatch(controller, eventType, eventData);
            }
            pending = buffer.slice(start);
        }

        const sseStream = new TransformStream({
            transform: processChunk,
            flush() {
                onArrival?.(null);
            },
        }, undefined, { highWaterMark: onArrival ? 1 : 0 });

        decoder.readable.pipeThrough(sseStream);

        this.readable = sseStream.readable;
        this.writable = decoder.writable;
    }
}

/**
 * Gets a delay based on the character.
 * @param {string} s The character.
 * @returns {number} The delay in milliseconds.
 */
function getDelay(s) {
    if (!s) {
        return 0;
    }

    const speedFactor = Math.max(100 - power_user.smooth_streaming_speed, 1);
    const defaultDelayMs = speedFactor * 0.4;
    const punctuationDelayMs = defaultDelayMs * 25;

    if ([',', '\n'].includes(s)) {
        return punctuationDelayMs / 2;
    }

    if (['.', '!', '?'].includes(s)) {
        return punctuationDelayMs;
    }

    return defaultDelayMs;
}

/**
 * Split only while the current event is fresh. The unplayed suffix stays in one piece.
 * @param {string} text Text from one provider field
 * @param {() => boolean} catchUp Whether to deliver the rest now
 * @returns {Generator<[string, boolean]>} Text fragment and whether it completes the field
 */
function* splitText(text, catchUp) {
    let offset = 0;
    for (const character of text) {
        if (catchUp()) {
            yield [text.slice(offset), true];
            return;
        }
        offset += character.length;
        yield [character, offset === text.length];
    }
}

/**
 * Parses the stream data and returns the parsed data and the chunk to be sent.
 * @param {object} json The JSON data.
 * @param {() => boolean} catchUp Whether to deliver the rest now
 * @returns {Generator<{data: object, chunk: string, reasoning?: boolean}>} The parsed data and the chunk to be sent.
 */
function* parseStreamData(json, catchUp) {
    if (typeof json.delta === 'object' && typeof json.delta.message === 'object' && ['tool-plan-delta', 'content-delta'].includes(json.type)) {
        // Cohere
        const text = json?.delta?.message?.content?.text ?? '';
        for (const [str] of splitText(text, catchUp)) {
            yield {
                data: { ...json, delta: { message: { content: { text: str } } } },
                chunk: str,
            };
        }
        return;
    } else if (typeof json.delta === 'object' && typeof json.delta.text === 'string') {
        // Claude
        if (json.delta.text.length > 0) {
            for (const [str] of splitText(json.delta.text, catchUp)) {
                yield {
                    data: { ...json, delta: { text: str } },
                    chunk: str,
                };
            }
        }
        return;
    } else if (typeof json.delta === 'object' && typeof json.delta.thinking === 'string') {
        // Claude (reasoning content)
        if (json.delta.thinking.length > 0) {
            for (const [str] of splitText(json.delta.thinking, catchUp)) {
                yield {
                    data: { ...json, delta: { thinking: str } },
                    chunk: str,
                    reasoning: true,
                };
            }
        }
        return;
    } else if (Array.isArray(json.candidates)) {
        // Google VertexAI / AI Studio
        for (let i = 0; i < json.candidates.length; i++) {
            const isNotPrimary = json.candidates?.[0]?.index > 0;
            const hasToolCalls = json?.candidates?.[0]?.content?.parts?.some(p => p?.functionCall);
            const hasInlineData = json?.candidates?.[0]?.content?.parts?.some(p => p?.inlineData);
            if (isNotPrimary || json.candidates.length === 0) {
                return null;
            }
            if (hasToolCalls || hasInlineData) {
                yield { data: json, chunk: '' };
                return;
            }
            if (typeof json.candidates[0].content === 'object' && Array.isArray(json.candidates[i].content.parts)) {
                for (let j = 0; j < json.candidates[i].content.parts.length; j++) {
                    if (typeof json.candidates[i].content.parts[j].text === 'string') {
                        for (const [part, isLastSymbol] of splitText(json.candidates[i].content.parts[j].text, catchUp)) {
                            const moreThanOnePart = json.candidates[i].content.parts.length > 1;
                            const isNotLastPart = j !== json.candidates[i].content.parts.length - 1;
                            const addNewline = moreThanOnePart && isNotLastPart && isLastSymbol;
                            const str = part + (addNewline ? '\n\n' : '');
                            const candidateClone = structuredClone(json.candidates[0]);
                            candidateClone.content.parts[j].text = str;
                            candidateClone.content.parts = [candidateClone.content.parts[j]];
                            const candidates = [candidateClone];
                            const reasoning = json.candidates[i].content.parts[j].thought ?? false;
                            yield {
                                data: { ...json, candidates },
                                chunk: str,
                                reasoning,
                            };
                        }
                    }
                }
            }
        }
        return;
    } else if (typeof json.token === 'string' && json.token.length > 0) {
        // NovelAI / KoboldCpp Classic
        for (const [str] of splitText(json.token, catchUp)) {
            yield {
                data: { ...json, token: str },
                chunk: str,
            };
        }
        return;
    } else if (typeof json.content === 'string' && json.content.length > 0 && json.object !== 'chat.completion.chunk') {
        // llama.cpp?
        const isNotPrimary = json?.index > 0;
        if (isNotPrimary) {
            throw new Error('Not a primary swipe', { cause: NOT_PRIMARY });
        }
        for (const [str] of splitText(json.content, catchUp)) {
            yield {
                data: { ...json, content: str },
                chunk: str,
            };
        }
        return;
    } else if (Array.isArray(json.choices)) {
        // OpenAI-likes and friends
        const isNotPrimary = json?.choices?.[0]?.index > 0;
        if (isNotPrimary || json.choices.length === 0) {
            throw new Error('Not a primary swipe', { cause: NOT_PRIMARY });
        }

        if (typeof json.choices[0].text === 'string' && json.choices[0].text.length > 0) {
            for (const [str] of splitText(json.choices[0].text, catchUp)) {
                const choiceClone = structuredClone(json.choices[0]);
                choiceClone.text = str;
                const choices = [choiceClone];
                yield {
                    data: { ...json, choices },
                    chunk: str,
                };
            }
            return;
        } else if (typeof json.choices[0].thinking === 'string' && json.choices[0].thinking.length > 0) {
            for (const [str] of splitText(json.choices[0].thinking, catchUp)) {
                const choiceClone = structuredClone(json.choices[0]);
                choiceClone.thinking = str;
                const choices = [choiceClone];
                yield {
                    data: { ...json, choices },
                    chunk: str,
                    reasoning: true,
                };
            }
            return;
        } else if (typeof json.choices[0].delta === 'object') {
            if (typeof json.choices[0].delta.text === 'string' && json.choices[0].delta.text.length > 0) {
                for (const [str] of splitText(json.choices[0].delta.text, catchUp)) {
                    const choiceClone = structuredClone(json.choices[0]);
                    choiceClone.delta.text = str;
                    const choices = [choiceClone];
                    yield {
                        data: { ...json, choices },
                        chunk: str,
                    };
                }
                return;
            } else if (typeof json.choices[0].delta.reasoning_content === 'string' && json.choices[0].delta.reasoning_content.length > 0) {
                for (const [str, isLastSymbol] of splitText(json.choices[0].delta.reasoning_content, catchUp)) {
                    const choiceClone = structuredClone(json.choices[0]);
                    choiceClone.delta.reasoning_content = str;
                    choiceClone.delta.content = isLastSymbol ? choiceClone.delta.content : '';
                    const choices = [choiceClone];
                    yield {
                        data: { ...json, choices },
                        chunk: str,
                        reasoning: true,
                    };
                }
                return;
            } else if (typeof json.choices[0].delta.reasoning === 'string' && json.choices[0].delta.reasoning.length > 0) {
                for (const [str, isLastSymbol] of splitText(json.choices[0].delta.reasoning, catchUp)) {
                    const choiceClone = structuredClone(json.choices[0]);
                    choiceClone.delta.reasoning = str;
                    choiceClone.delta.content = isLastSymbol ? choiceClone.delta.content : '';
                    const choices = [choiceClone];
                    yield {
                        data: { ...json, choices },
                        chunk: str,
                        reasoning: true,
                    };
                }
                return;
            } else if (typeof json.choices[0].delta.content === 'string' && json.choices[0].delta.content.length > 0) {
                for (const [str] of splitText(json.choices[0].delta.content, catchUp)) {
                    const choiceClone = structuredClone(json.choices[0]);
                    choiceClone.delta.content = str;
                    const choices = [choiceClone];
                    yield {
                        data: { ...json, choices },
                        chunk: str,
                    };
                }
                return;
            } else if (Array.isArray(json.choices[0].delta.content) && json.choices[0].delta.content.length > 0) {
                if (Array.isArray(json.choices[0].delta.content[0].thinking) && json.choices[0].delta.content[0].thinking.length > 0) {
                    if (typeof json.choices[0].delta.content[0].thinking[0].text === 'string' && json.choices[0].delta.content[0].thinking[0].text.length > 0) {
                        for (const [str] of splitText(json.choices[0].delta.content[0].thinking[0].text, catchUp)) {
                            const choiceClone = structuredClone(json.choices[0]);
                            choiceClone.delta.content[0].thinking[0].text = str;
                            const choices = [choiceClone];
                            yield {
                                data: { ...json, choices },
                                chunk: str,
                                reasoning: true,
                            };
                        }
                        return;
                    }
                }
            }
        } else if (typeof json.choices[0].message === 'object') {
            if (typeof json.choices[0].message.content === 'string' && json.choices[0].message.content.length > 0) {
                for (const [str] of splitText(json.choices[0].message.content, catchUp)) {
                    const choiceClone = structuredClone(json.choices[0]);
                    choiceClone.message.content = str;
                    const choices = [choiceClone];
                    yield {
                        data: { ...json, choices },
                        chunk: str,
                    };
                }
                return;
            }
        }
    }

    throw new Error('Unknown event data format');
}

/**
 * Pace the newest event only. One event of read-ahead wakes playback on new data or EOF.
 */
export class SmoothEventSourceStream extends EventSourceStream {
    constructor() {
        let latest;
        let resume;
        let deadline;
        super(event => {
            latest = event;
            deadline = performance.now() + 120;
            resume?.();
        });
        let lastStr = '';
        const transformStream = new TransformStream({
            async transform(event, controller) {
                const data = event.data;
                try {
                    if (data === '[DONE]') {
                        lastStr = '';
                        return controller.enqueue(event);
                    }

                    const json = JSON.parse(data);

                    const hasFocus = document.hasFocus();
                    const catchUp = () => event !== latest || !hasFocus || !power_user.smooth_streaming || performance.now() >= deadline;
                    // Multipart Gemini events still need to be unpacked for the consumer.
                    if (!json || json.choices?.[0]?.delta?.tool_calls || (catchUp() && !Array.isArray(json.candidates))) {
                        lastStr = '';
                        return controller.enqueue(event);
                    }

                    for (const parsed of parseStreamData(json, catchUp)) {
                        const wait = Math.min(getDelay(lastStr), deadline - performance.now());
                        if (wait > 0 && !catchUp() && !(power_user.smooth_streaming_no_think && parsed.reasoning)) {
                            await new Promise(resolve => {
                                const timer = setTimeout(resolve, wait);
                                resume = () => {
                                    clearTimeout(timer);
                                    resolve();
                                };
                            });
                            resume = undefined;
                        }
                        controller.enqueue(new MessageEvent(event.type, { data: JSON.stringify(parsed.data), lastEventId: event.lastEventId }));
                        lastStr = parsed.chunk.at(-1);
                    }
                } catch (error) {
                    if (error instanceof Error && error.cause !== NOT_PRIMARY) {
                        console.debug('Smooth Streaming parsing error', error);
                    }
                    controller.enqueue(event);
                }
            },
        });

        this.readable = this.readable.pipeThrough(transformStream);
    }
}

export function getEventSourceStream() {
    if (power_user.smooth_streaming) {
        return new SmoothEventSourceStream();
    }

    return new EventSourceStream();
}

export default EventSourceStream;
